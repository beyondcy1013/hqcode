use std::{
    path::{Component, Path, PathBuf},
    time::{Duration, Instant},
};

use auth_core::{StoredApiPreset, api_preset_model};
use axum::{Json, extract::State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::{
    fs,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
};

use crate::{ApiResult, AppError, AppState, filesystem, llm, runtime_paths};

use super::preset_exec::{
    ApiPresetSelector, ExecPresetSummary, resolve_current_preset_id, resolve_preset,
};
use super::skills::scan_all_skills;

const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MAX_TIMEOUT_SECS: u64 = 1_800;
const MAX_PROMPT_BYTES: usize = 256 * 1024;
const MAX_SYSTEM_PROMPT_BYTES: usize = 64 * 1024;
const MAX_SCHEMA_BYTES: usize = 64 * 1024;
const MAX_SKILL_CONTEXT_BYTES: usize = 16 * 1024;
const DEFAULT_MODEL: &str = "gpt-4o";

#[derive(Debug, Clone, Deserialize)]
pub struct AgentConsultRequest {
    /// 预设选择器：支持 id, name, model, index, unique_contains, current
    pub preset: ApiPresetSelector,
    /// 咨询正文（用户问题、代码段、任务背景）
    pub prompt: String,
    /// 可选：覆盖/指定的模型名称
    #[serde(default)]
    pub model: Option<String>,
    /// 可选：顾问角色/系统提示词
    #[serde(default)]
    pub system_prompt: Option<String>,
    /// 可选：关联技能名称，自动读取其 SKILL.md 作为专家上下文
    #[serde(default)]
    pub skill_name: Option<String>,
    /// 可选：输出格式，支持 "text"（默认）、"markdown"、"json"
    #[serde(default)]
    pub output_format: Option<String>,
    /// 可选：JSON Schema（当 output_format 为 "json" 时使用）
    #[serde(default)]
    pub output_schema: Option<Value>,
    /// 可选：输出模板，可用 {output} 占位符
    #[serde(default)]
    pub template: Option<String>,
    /// 可选：输出文件路径（支持相对路径或安全绝对路径）
    #[serde(default)]
    pub output_file: Option<String>,
    /// 可选：写入模式："overwrite"（默认）或 "append"
    #[serde(default)]
    pub write_mode: Option<String>,
    /// 可选：工作目录，用于解析 output_file 的相对路径
    #[serde(default)]
    pub cwd: Option<String>,
    /// 可选：执行模式："direct"（默认直接通过 LLM 接口调用）或 "exec"（通过 codex exec 子进程执行）
    #[serde(default)]
    pub mode: Option<String>,
    /// 可选：超时秒数（默认 120 秒，最大 1800 秒）
    #[serde(default)]
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct AgentConsultResponse {
    pub ok: bool,
    pub preset: ExecPresetSummary,
    pub model: String,
    pub output: String,
    pub output_format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structured_output: Option<Value>,
    pub file_written: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_written: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_mode: Option<String>,
    pub elapsed_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<llm::LlmTokenUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub async fn agent_consult(
    State(state): State<AppState>,
    Json(payload): Json<AgentConsultRequest>,
) -> ApiResult<Json<AgentConsultResponse>> {
    validate_consult_request(&payload)?;

    let user = runtime_paths::resolve_user_profile(&state.workspace_settings.terminal_user())
        .map_err(|error| AppError::bad_request(format!("终端用户无效: {error}")))?;
    let presets = state.auth_manager.api_presets_snapshot();
    let current_id = if payload.preset.current {
        Some(resolve_current_preset_id(&user, &presets).await?)
    } else {
        None
    };
    let (preset_index, preset) = resolve_preset(&presets, &payload.preset, current_id.as_deref())?;

    let effective_model =
        resolve_effective_model(&preset, payload.model.as_deref(), payload.preset.model.as_deref());
    let timeout_secs = payload.timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS);
    let output_format = payload
        .output_format
        .as_deref()
        .unwrap_or("text")
        .trim()
        .to_lowercase();
    let is_json_requested = output_format == "json" || payload.output_schema.is_some();
    let write_mode = payload
        .write_mode
        .as_deref()
        .unwrap_or("overwrite")
        .trim()
        .to_lowercase();

    let started_at = Instant::now();
    let skill_context = resolve_skill_context(&state, payload.skill_name.as_deref()).await;

    // 咨询执行（优先 direct 模式，支持 exec 模式）
    let mode = payload
        .mode
        .as_deref()
        .unwrap_or("direct")
        .trim()
        .to_lowercase();
    let (raw_output, pre_structured, usage) = if mode == "exec" {
        execute_via_codex_exec(
            &state,
            &preset,
            &payload,
            skill_context.as_deref(),
            timeout_secs,
            &output_format,
            is_json_requested,
        )
        .await?
    } else {
        let (out, u) = execute_via_direct_llm(
            &preset,
            &effective_model,
            &payload,
            skill_context.as_deref(),
            timeout_secs,
            &output_format,
            is_json_requested,
        )
        .await?;
        (out, None, u)
    };

    // 结构化解析（JSON 模式严格校验，禁止静默将非法 JSON 落盘）
    let structured_output = if is_json_requested {
        let parsed = pre_structured.or_else(|| extract_structured_output(&raw_output));
        if parsed.is_none() {
            return Err(AppError::internal(
                "模型返回内容未能解析为有效的 JSON 格式，已中止写文件。",
            ));
        }
        parsed
    } else {
        None
    };

    // 格式化输出与模板渲染
    let formatted_body = if is_json_requested {
        if let Some(ref val) = structured_output {
            serde_json::to_string_pretty(val).unwrap_or_else(|_| raw_output.clone())
        } else {
            raw_output
        }
    } else {
        raw_output
    };
    let final_output = if let Some(template) = payload.template.as_deref() {
        render_template(template, &formatted_body)
    } else {
        formatted_body
    };

    // 写文件（若指定了 output_file）
    let mut file_written = false;
    let mut written_file_path = None;
    let mut bytes_written = None;

    if let Some(output_file) = payload.output_file.as_deref() {
        let trimmed_file = output_file.trim();
        if !trimmed_file.is_empty() {
            let target_path = resolve_output_file_path(
                &state.workspace_root(),
                Some(&user.home),
                payload.cwd.as_deref(),
                trimmed_file,
            )?;

            let bytes = write_output_file(&target_path, &final_output, &write_mode).await?;
            file_written = true;
            written_file_path = Some(target_path.display().to_string());
            bytes_written = Some(bytes);
        }
    }

    let elapsed_ms = started_at.elapsed().as_millis() as u64;

    Ok(Json(AgentConsultResponse {
        ok: true,
        preset: ExecPresetSummary {
            id: preset.id,
            name: preset.name,
            index: preset_index,
            model: Some(effective_model.clone()),
        },
        model: effective_model,
        output: final_output,
        output_format: if is_json_requested {
            "json".to_string()
        } else {
            output_format
        },
        structured_output,
        file_written,
        file_path: written_file_path,
        bytes_written,
        write_mode: if file_written { Some(write_mode) } else { None },
        elapsed_ms,
        usage,
        error: None,
    }))
}

async fn resolve_skill_context(state: &AppState, skill_name: Option<&str>) -> Option<String> {
    let target_name = skill_name?.trim();
    if target_name.is_empty() {
        return None;
    }
    let skills = scan_all_skills(state).await.ok()?;
    let matched = skills.into_iter().find(|item| {
        !item["disabled"].as_bool().unwrap_or(false)
            && item["name"]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(target_name))
    })?;
    let path_str = matched["path"].as_str()?.trim();
    if path_str.is_empty() {
        let desc = matched["description"].as_str().unwrap_or("").trim();
        if desc.is_empty() {
            return None;
        }
        return Some(format!("[关联技能 {target_name}]\n{desc}"));
    }
    let content = fs::read_to_string(path_str).await.ok()?;
    let truncated = if content.len() > MAX_SKILL_CONTEXT_BYTES {
        let mut end = MAX_SKILL_CONTEXT_BYTES;
        while !content.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        format!("{}\n\n[技能文档已截断]", &content[..end])
    } else {
        content
    };
    Some(format!("[关联技能 {target_name} 规范]\n{truncated}"))
}

fn build_system_instructions(
    system_prompt: Option<&str>,
    skill_context: Option<&str>,
    output_format: &str,
    output_schema: Option<&Value>,
    is_json_requested: bool,
) -> Option<String> {
    let mut parts = Vec::new();
    if let Some(sys) = system_prompt.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(sys.to_string());
    }
    if let Some(skill) = skill_context.map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(skill.to_string());
    }
    if is_json_requested {
        let mut json_inst = "You MUST respond with valid JSON only. Do not include markdown formatting or commentary outside the JSON.".to_string();
        if let Some(schema) = output_schema {
            if let Ok(schema_str) = serde_json::to_string(schema) {
                json_inst.push_str(&format!("\nOutput Schema:\n{schema_str}"));
            }
        }
        parts.push(json_inst);
    } else if output_format == "markdown" {
        parts.push(
            "Format your response using clean, well-structured GitHub Flavored Markdown."
                .to_string(),
        );
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("\n\n"))
    }
}

async fn execute_via_direct_llm(
    preset: &StoredApiPreset,
    model: &str,
    payload: &AgentConsultRequest,
    skill_context: Option<&str>,
    timeout_secs: u64,
    output_format: &str,
    is_json_requested: bool,
) -> ApiResult<(String, Option<llm::LlmTokenUsage>)> {
    if preset.base_url.trim().is_empty() {
        return Err(AppError::bad_request("API 预设缺少 base_url。"));
    }

    let target = llm::api_preset_llm_target(preset);
    if target.api_key.trim().is_empty() && preset.access_token.trim().is_empty() {
        return Err(AppError::bad_request(format!(
            "API 预设「{}」缺少有效凭据（api_key / access_token）。",
            preset.name
        )));
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .build()
        .map_err(|e| AppError::internal(format!("构建 HTTP 客户端失败: {e}")))?;

    let mut messages = Vec::new();

    if let Some(system_text) = build_system_instructions(
        payload.system_prompt.as_deref(),
        skill_context,
        output_format,
        payload.output_schema.as_ref(),
        is_json_requested,
    ) {
        messages.push(json!({
            "role": "system",
            "content": system_text
        }));
    }

    messages.push(json!({
        "role": "user",
        "content": payload.prompt
    }));

    let reply = llm::call_conversation(&client, &target, model, messages, Vec::new())
        .await
        .map_err(|error| {
            AppError::internal(format!(
                "调用模型接口失败 [{}] {}: {}",
                error.status.unwrap_or(0),
                error.endpoint,
                error.message
            ))
        })?;

    let content = reply.content.unwrap_or_default();
    Ok((content, reply.usage))
}

async fn execute_via_codex_exec(
    state: &AppState,
    preset: &StoredApiPreset,
    payload: &AgentConsultRequest,
    skill_context: Option<&str>,
    timeout_secs: u64,
    output_format: &str,
    is_json_requested: bool,
) -> ApiResult<(String, Option<Value>, Option<llm::LlmTokenUsage>)> {
    use crate::codex_task::{
        CodexTaskMode, CodexTaskPresetSelector, CodexTaskStatus, CreateCodexTaskRequest,
    };

    let cwd = payload
        .cwd
        .clone()
        .unwrap_or_else(|| state.workspace_root().display().to_string());

    let task_content = if let Some(sys) = build_system_instructions(
        payload.system_prompt.as_deref(),
        skill_context,
        output_format,
        payload.output_schema.as_ref(),
        is_json_requested,
    ) {
        format!("{sys}\n\n{}", payload.prompt)
    } else {
        payload.prompt.clone()
    };

    let request = CreateCodexTaskRequest::new(
        CodexTaskMode::Exec,
        CodexTaskPresetSelector::by_id(&preset.id),
        cwd,
        task_content,
        Some(timeout_secs),
        payload.output_schema.clone(),
    );

    let record = crate::codex_task::submit_task_and_wait(state, request).await?;
    if record.status != CodexTaskStatus::Succeeded {
        return Err(AppError::internal(format!(
            "codex exec 咨询失败: {}",
            record.error.as_deref().unwrap_or("未知错误")
        )));
    }

    let text = if record.result.trim().is_empty() {
        record
            .structured_output
            .as_ref()
            .and_then(|v| serde_json::to_string_pretty(v).ok())
            .unwrap_or_default()
    } else {
        record.result
    };

    Ok((text, record.structured_output, None))
}

fn validate_consult_request(payload: &AgentConsultRequest) -> ApiResult<()> {
    if payload.prompt.trim().is_empty() {
        return Err(AppError::bad_request("prompt 不能为空。"));
    }
    if payload.prompt.len() > MAX_PROMPT_BYTES {
        return Err(AppError::bad_request(format!(
            "prompt 过大，最多允许 {MAX_PROMPT_BYTES} 字节。"
        )));
    }
    if let Some(sys) = payload.system_prompt.as_deref() {
        if sys.len() > MAX_SYSTEM_PROMPT_BYTES {
            return Err(AppError::bad_request(format!(
                "system_prompt 过大，最多允许 {MAX_SYSTEM_PROMPT_BYTES} 字节。"
            )));
        }
    }
    let timeout_secs = payload.timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS);
    if timeout_secs == 0 || timeout_secs > MAX_TIMEOUT_SECS {
        return Err(AppError::bad_request(format!(
            "timeout_secs 必须在 1..={MAX_TIMEOUT_SECS} 之间。"
        )));
    }
    if let Some(schema) = payload.output_schema.as_ref() {
        if !schema.is_object() {
            return Err(AppError::bad_request("output_schema 必须是 JSON 对象。"));
        }
        let encoded = serde_json::to_vec(schema)
            .map_err(|error| AppError::bad_request(format!("output_schema 无效: {error}")))?;
        if encoded.len() > MAX_SCHEMA_BYTES {
            return Err(AppError::bad_request(format!(
                "output_schema 过大，最多允许 {MAX_SCHEMA_BYTES} 字节。"
            )));
        }
    }
    if let Some(fmt) = payload.output_format.as_deref() {
        let fmt = fmt.trim().to_lowercase();
        if fmt != "text" && fmt != "markdown" && fmt != "json" {
            return Err(AppError::bad_request("output_format 仅支持 text、markdown、json 之一。"));
        }
    }
    if let Some(mode) = payload.write_mode.as_deref() {
        let mode = mode.trim().to_lowercase();
        if mode != "overwrite" && mode != "append" {
            return Err(AppError::bad_request("write_mode 仅支持 overwrite 或 append。"));
        }
    }
    if let Some(mode) = payload.mode.as_deref() {
        let mode = mode.trim().to_lowercase();
        if mode != "direct" && mode != "exec" {
            return Err(AppError::bad_request("mode 仅支持 direct 或 exec。"));
        }
    }
    Ok(())
}

fn resolve_effective_model(
    preset: &StoredApiPreset,
    request_model: Option<&str>,
    selector_model: Option<&str>,
) -> String {
    if let Some(model) = request_model {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(model) = selector_model {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Some(model) = api_preset_model(preset) {
        let trimmed = model.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if !preset.provider_name.trim().is_empty() {
        return preset.provider_name.trim().to_string();
    }
    DEFAULT_MODEL.to_string()
}

pub(crate) fn resolve_output_file_path(
    workspace_root: &Path,
    user_home: Option<&Path>,
    cwd: Option<&str>,
    requested_path: &str,
) -> ApiResult<PathBuf> {
    let trimmed = requested_path.trim();
    if trimmed.is_empty() {
        return Err(AppError::bad_request("output_file 不能为空。"));
    }

    let base_dir = if let Some(cwd_str) = cwd {
        let cwd_trimmed = cwd_str.trim();
        if cwd_trimmed.is_empty() {
            workspace_root.to_path_buf()
        } else {
            let candidate = if Path::new(cwd_trimmed).is_absolute() {
                PathBuf::from(cwd_trimmed)
            } else {
                workspace_root.join(cwd_trimmed)
            };
            let lexical_cwd = normalize_path_lexically(&candidate);
            if !is_path_in_allowed_scope(workspace_root, user_home, &lexical_cwd) {
                return Err(AppError::bad_request(format!(
                    "cwd 目录 [{cwd_trimmed}] 超出允许的工作区范围。"
                )));
            }
            lexical_cwd
        }
    } else {
        workspace_root.to_path_buf()
    };

    let target_candidate = if Path::new(trimmed).is_absolute() {
        PathBuf::from(trimmed)
    } else {
        base_dir.join(trimmed)
    };

    let lexical_target = normalize_path_lexically(&target_candidate);

    if !is_path_in_allowed_scope(workspace_root, user_home, &lexical_target) {
        return Err(AppError::bad_request(format!(
            "目标输出路径 [{trimmed}] 超出允许的安全访问范围。"
        )));
    }

    // 防止软链接逃逸：对目标本身（若已存在）或最近已存在祖先目录执行 canonicalize 校验
    if let Err(err) = verify_canonical_ancestor_in_scope(workspace_root, user_home, &lexical_target)
    {
        return Err(err);
    }

    // 目标如果是已有目录，则不可写入
    if lexical_target.is_dir() {
        return Err(AppError::bad_request(format!(
            "目标路径 [{trimmed}] 是已有目录，无法作为文件写入。"
        )));
    }

    Ok(lexical_target)
}

fn verify_canonical_ancestor_in_scope(
    workspace_root: &Path,
    user_home: Option<&Path>,
    lexical_target: &Path,
) -> ApiResult<()> {
    let canonical_ws = workspace_root
        .canonicalize()
        .unwrap_or_else(|_| workspace_root.to_path_buf());
    let canonical_home =
        user_home.map(|home| home.canonicalize().unwrap_or_else(|_| home.to_path_buf()));

    // 若目标路径本身已存在且是软链接，symlink_metadata 可检出并由 canonicalize 追踪真实目标
    let mut probe = Some(lexical_target);
    while let Some(current) = probe {
        if std::fs::symlink_metadata(current).is_ok() {
            let resolved = current.canonicalize().map_err(|error| {
                AppError::bad_request(format!("目标路径解析失败（可能存在悬空软链接）: {error}"))
            })?;
            if !is_path_in_allowed_scope(&canonical_ws, canonical_home.as_deref(), &resolved) {
                return Err(AppError::bad_request(
                    "目标输出路径通过软链接指向允许范围之外，已拒绝写入。",
                ));
            }
            return Ok(());
        }
        probe = current.parent();
    }
    Ok(())
}

fn is_path_in_allowed_scope(
    workspace_root: &Path,
    user_home: Option<&Path>,
    candidate: &Path,
) -> bool {
    if filesystem::is_within_access_scope(workspace_root, candidate) {
        return true;
    }
    if let Some(home) = user_home {
        if candidate.starts_with(home) {
            return true;
        }
    }
    false
}

pub(crate) fn normalize_path_lexically(path: &Path) -> PathBuf {
    let mut components = Vec::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => components.push(Component::Prefix(prefix)),
            Component::RootDir => components.push(Component::RootDir),
            Component::CurDir => {}
            Component::ParentDir => {
                if let Some(last) = components.last() {
                    if matches!(last, Component::Normal(_)) {
                        components.pop();
                        continue;
                    }
                }
                components.push(Component::ParentDir);
            }
            Component::Normal(part) => components.push(Component::Normal(part)),
        }
    }
    components.into_iter().collect()
}

pub(crate) fn render_template(template: &str, output: &str) -> String {
    if template.contains("{output}") {
        template.replace("{output}", output)
    } else {
        format!("{template}\n\n{output}")
    }
}

pub(crate) fn extract_structured_output(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // 1. 直接尝试解析
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        if parsed.is_object() || parsed.is_array() {
            return Some(parsed);
        }
    }

    // 2. 提取 ```json ... ``` 代码块
    if let Some(block_content) = extract_code_block(trimmed, "json") {
        if let Ok(parsed) = serde_json::from_str::<Value>(&block_content) {
            return Some(parsed);
        }
    }

    // 3. 提取普通 ``` ... ``` 代码块
    if let Some(block_content) = extract_code_block(trimmed, "") {
        if let Ok(parsed) = serde_json::from_str::<Value>(&block_content) {
            return Some(parsed);
        }
    }

    // 4. 括号匹配搜索首个 {...} 或 [...]
    if let Some(extracted) = extract_bracketed_slice(trimmed) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&extracted) {
            return Some(parsed);
        }
    }

    None
}

fn extract_code_block(input: &str, lang: &str) -> Option<String> {
    let marker = if lang.is_empty() {
        "```".to_string()
    } else {
        format!("```{lang}")
    };

    let start_idx = input.find(&marker)?;
    let after_marker = &input[start_idx + marker.len()..];
    let content_start = if let Some(newline_pos) = after_marker.find('\n') {
        newline_pos + 1
    } else {
        0
    };
    let rest = &after_marker[content_start..];
    let end_idx = rest.find("```")?;
    Some(rest[..end_idx].trim().to_string())
}

fn extract_bracketed_slice(input: &str) -> Option<String> {
    let obj_start = input.find('{');
    let arr_start = input.find('[');

    match (obj_start, arr_start) {
        (Some(o), Some(a)) if o < a => {
            let obj_end = input.rfind('}')?;
            if obj_end > o {
                Some(input[o..=obj_end].to_string())
            } else {
                None
            }
        }
        (Some(_), Some(a)) => {
            let arr_end = input.rfind(']')?;
            if arr_end > a {
                Some(input[a..=arr_end].to_string())
            } else {
                None
            }
        }
        (Some(o), None) => {
            let obj_end = input.rfind('}')?;
            if obj_end > o {
                Some(input[o..=obj_end].to_string())
            } else {
                None
            }
        }
        (None, Some(a)) => {
            let arr_end = input.rfind(']')?;
            if arr_end > a {
                Some(input[a..=arr_end].to_string())
            } else {
                None
            }
        }
        (None, None) => None,
    }
}

pub(crate) async fn write_output_file(
    path: &Path,
    content: &str,
    write_mode: &str,
) -> ApiResult<usize> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .await
                .map_err(|error| AppError::internal(format!("创建输出文件父目录失败: {error}")))?;
        }
    }

    let bytes = content.as_bytes();
    if write_mode == "append" {
        let mut needs_separator = false;
        if let Ok(mut existing) = fs::OpenOptions::new().read(true).open(path).await {
            if let Ok(meta) = existing.metadata().await {
                if meta.len() > 0 {
                    let _ = existing.seek(std::io::SeekFrom::End(-1)).await;
                    let mut last = [0u8; 1];
                    if existing.read_exact(&mut last).await.is_ok() && last[0] != b'\n' {
                        needs_separator = true;
                    }
                }
            }
        }

        let mut file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(path)
            .await
            .map_err(|error| AppError::internal(format!("打开文件准备追加失败: {error}")))?;

        let mut written = 0usize;
        if needs_separator && !bytes.is_empty() && bytes[0] != b'\n' {
            file.write_all(b"\n")
                .await
                .map_err(|error| AppError::internal(format!("追加写入分隔换行失败: {error}")))?;
            written += 1;
        }
        file.write_all(bytes)
            .await
            .map_err(|error| AppError::internal(format!("追加写入文件失败: {error}")))?;
        written += bytes.len();

        file.flush()
            .await
            .map_err(|error| AppError::internal(format!("刷新写入缓冲区失败: {error}")))?;
        return Ok(written);
    } else {
        fs::write(path, bytes)
            .await
            .map_err(|error| AppError::internal(format!("写入文件失败: {error}")))?;
    }

    Ok(bytes.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extract_structured_output_direct() {
        let json_text = r#"{"name":"Alice","score":100}"#;
        let result = extract_structured_output(json_text).expect("should parse");
        assert_eq!(result["name"], "Alice");
        assert_eq!(result["score"], 100);
    }

    #[test]
    fn test_extract_structured_output_markdown_block() {
        let text =
            "Here is the result:\n```json\n{\"status\":\"ok\",\"count\":5}\n```\nHope it helps!";
        let result = extract_structured_output(text).expect("should parse");
        assert_eq!(result["status"], "ok");
        assert_eq!(result["count"], 5);
    }

    #[test]
    fn test_extract_structured_output_bracketed() {
        let text = "Prefix text... {\"item\":\"test\"} ...suffix text";
        let result = extract_structured_output(text).expect("should parse bracketed");
        assert_eq!(result["item"], "test");
    }

    #[test]
    fn test_render_template() {
        let tpl = "# Review\n\n{output}\n\nEOF";
        let out = "LGTM";
        assert_eq!(render_template(tpl, out), "# Review\n\nLGTM\n\nEOF");

        let tpl_no_tag = "Notice:";
        assert_eq!(render_template(tpl_no_tag, out), "Notice:\n\nLGTM");
    }

    #[test]
    fn test_path_safety_within_workspace() {
        let base_dir = std::env::temp_dir().join(format!(
            "consult-path-safety-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let ws = base_dir.join("ws");
        let home = base_dir.join("home");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let ws = std::fs::canonicalize(&ws).unwrap();
        let home = std::fs::canonicalize(&home).unwrap();

        // 正常相对路径
        let resolved = resolve_output_file_path(&ws, Some(&home), None, "docs/review.md").unwrap();
        assert_eq!(resolved, ws.join("docs/review.md"));

        // 正常安全绝对路径
        let abs = ws.join("output.json");
        let abs_str = abs.to_str().unwrap();
        let resolved_abs = resolve_output_file_path(&ws, Some(&home), None, abs_str).unwrap();
        assert_eq!(resolved_abs, abs);

        // 恶意跨级逃逸 ../../../etc/shadow
        let escape = "../../../../../etc/shadow";
        let err = resolve_output_file_path(&ws, Some(&home), None, escape);
        assert!(err.is_err(), "should reject escaping workspace");

        let _ = std::fs::remove_dir_all(&base_dir);
    }

    #[tokio::test]
    async fn test_write_output_file_overwrite_and_append() {
        let temp_dir = std::env::temp_dir().join(format!(
            "consult-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let file_path = temp_dir.join("sub").join("output.txt");

        // 1. 首次写入（自动创建父目录）
        let bytes1 = write_output_file(&file_path, "First line\n", "overwrite")
            .await
            .expect("should write");
        assert_eq!(bytes1, 11);
        let read1 = tokio::fs::read_to_string(&file_path).await.unwrap();
        assert_eq!(read1, "First line\n");

        // 2. 追加写入
        let bytes2 = write_output_file(&file_path, "Second line\n", "append")
            .await
            .expect("should append");
        assert_eq!(bytes2, 12);
        let read2 = tokio::fs::read_to_string(&file_path).await.unwrap();
        assert_eq!(read2, "First line\nSecond line\n");

        // 3. 覆盖写入无末尾换行，再追加时应自动插入换行分隔
        let bytes3 = write_output_file(&file_path, "Replaced", "overwrite")
            .await
            .expect("should overwrite");
        assert_eq!(bytes3, 8);
        let bytes4 = write_output_file(&file_path, "Appended", "append")
            .await
            .expect("should append with newline");
        assert_eq!(bytes4, 9);
        let read4 = tokio::fs::read_to_string(&file_path).await.unwrap();
        assert_eq!(read4, "Replaced\nAppended");

        let _ = tokio::fs::remove_dir_all(&temp_dir).await;
    }

    #[cfg(unix)]
    #[test]
    fn test_path_safety_rejects_symlink_escape() {
        let temp_dir = std::env::temp_dir().join(format!(
            "consult-symlink-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let ws = temp_dir.join("parent").join("workspace");
        let outside = temp_dir.join("outside");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, ws.join("escape_dir")).unwrap();

        let res = resolve_output_file_path(&ws, None, None, "escape_dir/secret.txt");
        let _ = std::fs::remove_dir_all(&temp_dir);
        assert!(res.is_err(), "symlink pointing outside workspace must be rejected");
    }

    #[test]
    fn test_validate_consult_request() {
        let invalid = AgentConsultRequest {
            preset: ApiPresetSelector {
                id: None,
                name: None,
                model: None,
                index: None,
                unique_contains: None,
                current: false,
            },
            prompt: "  ".to_string(),
            model: None,
            system_prompt: None,
            skill_name: None,
            output_format: None,
            output_schema: None,
            template: None,
            output_file: None,
            write_mode: None,
            cwd: None,
            mode: None,
            timeout_secs: None,
        };
        assert!(validate_consult_request(&invalid).is_err());
    }
}
