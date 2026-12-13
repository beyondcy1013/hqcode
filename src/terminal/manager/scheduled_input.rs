//! 终端定时输入（scheduled input）任务的持久化与 DTO 转换。
//!
//! 这组函数不依赖 `TerminalManager` 状态，只读写磁盘上的注册表文件，
//! 并把存储模型转换成给前端的 `TerminalScheduledInputTaskInfo`。

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

use anyhow::{Context, Result};
use runtime_paths_core::local_time::{local_calendar_to_epoch_secs, unix_epoch_to_local_parts};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use time::{Date, Month};
// 类型定义在祖父模块 crate::terminal 中，manager.rs 已把它们再导出给本模块。
use super::super::{
    MAX_TERMINAL_SCHEDULED_INPUT_BYTES, MAX_TERMINAL_SCHEDULED_REPEAT_INTERVAL_MILLIS,
    MIN_TERMINAL_SCHEDULED_REPEAT_INTERVAL_MILLIS, StoredTerminalScheduledInputRegistry,
    TerminalScheduledInputTask, TerminalScheduledInputTaskInfo,
};
use tracing::warn;

pub(super) const SCHEDULED_INPUT_COMPLETED_TASK_LIMIT: usize = 30;

/// 保留最多 SCHEDULED_INPUT_COMPLETED_TASK_LIMIT 条已完成/终态历史任务，清理超额的最早已完成记录。
/// 待执行任务（status 为空）和派发中任务（status == "dispatching"）绝不淘汰。
pub(crate) fn prune_completed_scheduled_input_tasks(
    tasks: &mut HashMap<String, TerminalScheduledInputTask>,
) {
    let mut completed = tasks
        .iter()
        .filter(|(_, task)| !task.status.is_empty() && task.status != "dispatching")
        .map(|(id, task)| (id.clone(), task.due_at_millis))
        .collect::<Vec<_>>();
    if completed.len() > SCHEDULED_INPUT_COMPLETED_TASK_LIMIT {
        completed.sort_by_key(|(_, due_at)| *due_at);
        let excess = completed.len() - SCHEDULED_INPUT_COMPLETED_TASK_LIMIT;
        for (id, _) in completed.into_iter().take(excess) {
            tasks.remove(&id);
        }
    }
}

/// 读取并过滤定时输入注册表，返回以 task id 为键的有效任务表。
pub(super) fn load_terminal_scheduled_input_tasks(
    scheduled_input_file: &Path,
) -> HashMap<String, TerminalScheduledInputTask> {
    let registry = match load_terminal_scheduled_input_registry(scheduled_input_file) {
        Ok(registry) => registry,
        Err(error) => {
            warn!(
                "load terminal scheduled input registry failed {}, fallback to empty state: {error}",
                scheduled_input_file.display()
            );
            return HashMap::new();
        }
    };
    let mut tasks = registry
        .tasks
        .into_iter()
        .filter(|task| !task.id.trim().is_empty())
        .filter(|task| !task.session_id.trim().is_empty())
        .filter(|task| !task.text.trim().is_empty())
        .map(|mut task| {
            if task.status == "dispatching" {
                task.status = "unknown".into();
                task.last_error = "service restarted during delivery; do not resend body".into();
            }
            (task.id.clone(), task)
        })
        .collect::<HashMap<_, _>>();
    prune_completed_scheduled_input_tasks(&mut tasks);
    tasks
}

/// 解析定时输入注册表 JSON；文件不存在时返回空注册表。
pub(super) fn load_terminal_scheduled_input_registry(
    scheduled_input_file: &Path,
) -> Result<StoredTerminalScheduledInputRegistry> {
    if !scheduled_input_file.exists() {
        return Ok(StoredTerminalScheduledInputRegistry { tasks: Vec::new() });
    }
    let content = fs::read(scheduled_input_file).with_context(|| {
        format!(
            "cannot read terminal scheduled input registry {}",
            scheduled_input_file.display()
        )
    })?;
    let registry = serde_json::from_slice(&content).with_context(|| {
        format!(
            "cannot parse terminal scheduled input registry {}",
            scheduled_input_file.display()
        )
    })?;
    Ok(registry)
}

/// 写回定时输入注册表 JSON（自动创建父目录）。
pub(super) fn persist_terminal_scheduled_input_registry(
    scheduled_input_file: &Path,
    registry: &StoredTerminalScheduledInputRegistry,
) -> Result<()> {
    if let Some(parent) = scheduled_input_file.parent() {
        fs::create_dir_all(parent)?;
    }
    let content = serde_json::to_vec_pretty(registry)
        .context("cannot encode terminal scheduled input registry")?;
    // Never expose a truncated registry after a crash during delivery claiming.
    crate::atomic_file::write_atomic(scheduled_input_file, &content).with_context(|| {
        format!(
            "cannot write terminal scheduled input registry {}",
            scheduled_input_file.display()
        )
    })
}

/// 把任务表按到期时间排序后转成给前端的 DTO 列表。
pub(super) fn scheduled_input_task_infos(
    tasks: &HashMap<String, TerminalScheduledInputTask>,
) -> Vec<TerminalScheduledInputTaskInfo> {
    let mut infos = tasks
        .values()
        .map(scheduled_input_task_info)
        .collect::<Vec<_>>();
    infos.sort_by(|a, b| {
        a.due_at_millis
            .cmp(&b.due_at_millis)
            .then_with(|| a.created_at_millis.cmp(&b.created_at_millis))
            .then_with(|| a.id.cmp(&b.id))
    });
    infos
}

/// 单个任务的 DTO 转换：截断预览文本、映射字段。
pub(super) fn scheduled_input_task_info(
    task: &TerminalScheduledInputTask,
) -> TerminalScheduledInputTaskInfo {
    let repeat_mode = if !task.repeat_mode.is_empty() {
        task.repeat_mode.clone()
    } else if task.repeat_interval_millis > 0 {
        "interval".into()
    } else {
        String::new()
    };
    TerminalScheduledInputTaskInfo {
        status: if task.status.is_empty() {
            "queued".into()
        } else {
            task.status.clone()
        },
        last_error: task.last_error.clone(),
        delivery_stage: scheduled_input_delivery_stage(&task.status, &task.last_error),
        parked_draft_ref: scheduled_input_parked_draft_ref(&task.last_error),
        id: task.id.clone(),
        task_id: task.id.clone(),
        session_id: task.session_id.clone(),
        terminal_name: task.terminal_name.clone(),
        due_at: task.due_at_millis,
        due_at_millis: task.due_at_millis,
        created_at_millis: task.created_at_millis,
        label: task.label.clone(),
        preview: terminal_scheduled_input_preview(&task.text, 80),
        text: task.text.clone(),
        send_enter: task.send_enter,
        task_type: task.task_type.clone(),
        working_dir: task.working_dir.clone(),
        repeat_interval_millis: task.repeat_interval_millis,
        repeat_mode,
        repeat_time: task.repeat_time.clone(),
        repeat_weekdays: task.repeat_weekdays.clone(),
        parent_task_id: task.parent_task_id.clone(),
    }
}

/// 解析任务的失败/终止阶段（isolate/body/enter/confirm），供 DTO 只读展示。
/// 优先取 last_error 的 `stage=<阶段>:` 前缀（阻断与异常都带），否则由终态
/// 推导：确认类为 confirm、仅写正文类为 body。该字段不改变既有字段语义。
pub(super) fn scheduled_input_delivery_stage(status: &str, last_error: &str) -> String {
    if let Some(rest) = last_error.strip_prefix("stage=") {
        let stage = rest.split(':').next().unwrap_or("").trim();
        if !stage.is_empty() {
            return stage.to_string();
        }
    }
    match status {
        "confirmed" | "pending_confirmation" => "confirm",
        "written" | "unverified" => "body",
        _ => "",
    }
    .to_string()
}

/// 从 last_error 解析已存档但尚未安全恢复的原始草稿引用。
/// 只证明本次映射与引用存在，不证明永久可查询或可自动恢复。
pub(super) fn scheduled_input_parked_draft_ref(last_error: &str) -> String {
    last_error
        .split(';')
        .map(str::trim)
        .find_map(|part| {
            let reference = part.strip_prefix("parked=")?;
            let (buffer, digest) = reference.split_once(":sha256=")?;
            if buffer.is_empty()
                || digest.is_empty()
                || !digest.bytes().all(|b| b.is_ascii_hexdigit())
            {
                return None;
            }
            Some(part.to_string())
        })
        .unwrap_or_default()
}

// ===== 破坏性清空前的原始草稿存档 =====
//
// 定时投递在清空用户草稿前，先把原件写进按 (session, task) 隔离的独立
// 存档；写后回读核验 digest 与全文。存档失败必须由调用方当作「零清空」
// 处理；blocked/unknown 不删除存档，保留 parked 证据供人工恢复。

/// 原始草稿存档凭据：按 (session, task) 隔离，带 sha256 可核验。
/// 可见性与引用它的 ScheduledDeliveryOutcome（pub(in crate::terminal)）一致。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::terminal) struct DraftReceipt {
    session_id: String,
    task_id: String,
    buffer: String,
    digest: String,
}

impl DraftReceipt {
    pub(super) fn new(session_id: &str, task_id: &str, text: &str) -> Self {
        Self {
            session_id: session_id.to_string(),
            task_id: task_id.to_string(),
            buffer: Self::buffer_name(session_id, task_id),
            digest: hex::encode(Sha256::digest(text.as_bytes())),
        }
    }

    /// 固定且按 task/session 隔离：不同任务/会话不会互相覆盖尚未恢复的原件。
    /// 非字母数字统一替换，避免 buffer 名注入 tmux 参数。
    fn buffer_name(session_id: &str, task_id: &str) -> String {
        let safe = |value: &str| {
            value
                .chars()
                .map(|ch| {
                    if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                        ch
                    } else {
                        '_'
                    }
                })
                .collect::<String>()
        };
        format!("webclx-user-draft-{}-{}", safe(session_id), safe(task_id))
    }

    pub(super) fn session_id(&self) -> &str {
        &self.session_id
    }
    pub(super) fn task_id(&self) -> &str {
        &self.task_id
    }
    pub(super) fn buffer(&self) -> &str {
        &self.buffer
    }
    pub(super) fn digest(&self) -> &str {
        &self.digest
    }

    /// 写进 last_error 的紧凑引用（人/机可读，便于人工恢复定位）。
    pub(super) fn reference(&self) -> String {
        format!("parked={}:sha256={}", self.buffer, &self.digest[..16])
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredScheduledDraftRegistry {
    #[serde(default)]
    entries: Vec<StoredScheduledDraft>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredScheduledDraft {
    session_id: String,
    task_id: String,
    buffer: String,
    digest: String,
    text: String,
}

pub(super) fn scheduled_drafts_path(scheduled_input_file: &Path) -> PathBuf {
    scheduled_input_file.with_file_name("terminal-scheduled-drafts.json")
}

fn load_scheduled_drafts(path: &Path) -> Result<StoredScheduledDraftRegistry> {
    if !path.exists() {
        return Ok(StoredScheduledDraftRegistry::default());
    }
    let content = fs::read(path)
        .with_context(|| format!("cannot read scheduled draft archive {}", path.display()))?;
    serde_json::from_slice(&content)
        .with_context(|| format!("cannot parse scheduled draft archive {}", path.display()))
}

fn write_scheduled_drafts(path: &Path, registry: &StoredScheduledDraftRegistry) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let content =
        serde_json::to_vec_pretty(registry).context("cannot encode scheduled draft archive")?;
    crate::atomic_file::write_atomic(path, &content)
        .with_context(|| format!("cannot write scheduled draft archive {}", path.display()))
}

fn draft_matches(entry: &StoredScheduledDraft, receipt: &DraftReceipt) -> bool {
    entry.session_id == receipt.session_id()
        && entry.task_id == receipt.task_id()
        && entry.buffer == receipt.buffer()
        && entry.digest == receipt.digest()
}

/// 重算正文 sha256；与凭据/存档 digest 不一致即视为损坏或错配。
fn scheduled_draft_digest(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

/// 破坏性清空前的原子存档：先重算正文 hash 与凭据一致才写入，写入后
/// 立即回读核验 digest 与全文。任何错配/写入/解析/回读不一致都返回
/// Err，调用方必须零清空退出。
pub(super) fn save_scheduled_draft(path: &Path, receipt: &DraftReceipt, text: &str) -> Result<()> {
    if scheduled_draft_digest(text) != receipt.digest() {
        anyhow::bail!("scheduled draft text hash mismatch with receipt; save refused");
    }
    let mut registry = load_scheduled_drafts(path)?;
    registry.entries.retain(|entry| {
        !(entry.session_id == receipt.session_id() && entry.task_id == receipt.task_id())
    });
    registry.entries.push(StoredScheduledDraft {
        session_id: receipt.session_id().to_string(),
        task_id: receipt.task_id().to_string(),
        buffer: receipt.buffer().to_string(),
        digest: receipt.digest().to_string(),
        text: text.to_string(),
    });
    write_scheduled_drafts(path, &registry)?;
    let read_back = load_scheduled_drafts(path)?;
    let entry = read_back
        .entries
        .iter()
        .find(|entry| draft_matches(entry, receipt))
        .context("scheduled draft archive entry missing after save")?;
    if entry.text != text {
        anyhow::bail!("scheduled draft archive verification failed: content mismatch");
    }
    if scheduled_draft_digest(&entry.text) != entry.digest {
        anyhow::bail!("scheduled draft archive verification failed: digest mismatch");
    }
    Ok(())
}

/// 按凭据回读原件：重算正文 hash，与存档 digest 和凭据 digest 双重一致
/// 才返回文本。缺失返回 None；错配/损坏返回可见 Err，不写回、不删证据。
pub(super) fn load_scheduled_draft(path: &Path, receipt: &DraftReceipt) -> Result<Option<String>> {
    let registry = load_scheduled_drafts(path)?;
    let entry = registry.entries.into_iter().find(|entry| {
        entry.session_id == receipt.session_id() && entry.task_id == receipt.task_id()
    });
    let Some(entry) = entry else {
        return Ok(None);
    };
    let recomputed = scheduled_draft_digest(&entry.text);
    if recomputed != entry.digest {
        anyhow::bail!("scheduled draft archive digest mismatch (stored entry corrupted)");
    }
    if recomputed != receipt.digest() {
        anyhow::bail!("scheduled draft archive digest mismatch with receipt");
    }
    Ok(Some(entry.text))
}

/// 仅在确认草稿已安全写回输入框后调用；blocked/unknown 不删除以保留证据。
pub(super) fn remove_scheduled_draft(path: &Path, receipt: &DraftReceipt) -> Result<()> {
    let mut registry = load_scheduled_drafts(path)?;
    let before = registry.entries.len();
    registry
        .entries
        .retain(|entry| !draft_matches(entry, receipt));
    if registry.entries.len() != before {
        write_scheduled_drafts(path, &registry)?;
    }
    Ok(())
}

/// 把任务文本折叠空白并截断到 max_chars 字符（超出加省略号）。
pub(super) fn terminal_scheduled_input_preview(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= max_chars {
        return collapsed;
    }
    let mut preview = collapsed.chars().take(max_chars).collect::<String>();
    preview.push('…');
    preview
}

pub(crate) fn deduplicate_consecutive_sender_tags(text: &str) -> String {
    if !text.contains("[from ") {
        return text.to_string();
    }
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find("[from ") {
        result.push_str(&rest[..pos]);
        let after_start = &rest[pos..];
        if let Some(close_bracket) = after_start.find(']') {
            let tag = &after_start[..=close_bracket];
            result.push_str(tag);
            let mut remaining = &after_start[close_bracket + 1..];
            let mut skipped_any = false;
            loop {
                let trimmed = remaining.trim_start();
                if trimmed.starts_with(tag) {
                    remaining = &trimmed[tag.len()..];
                    skipped_any = true;
                } else {
                    break;
                }
            }
            if skipped_any && !remaining.starts_with(' ') && !remaining.is_empty() {
                result.push(' ');
            }
            rest = remaining;
        } else {
            result.push_str(after_start);
            rest = "";
        }
    }
    result.push_str(rest);
    result
}

/// 统一换行与去重：把 CRLF/CR 全部归一为 LF，并清理连续重复的来源终端标签。
pub(super) fn normalize_scheduled_input_text(text: &str) -> String {
    let replaced = text.replace("\r\n", "\n").replace('\r', "\n");
    deduplicate_consecutive_sender_tags(&replaced)
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub(crate) struct NormalizedRepeatSpec {
    pub(crate) repeat_mode: String,
    pub(crate) repeat_interval_millis: u64,
    pub(crate) repeat_time: String,
    pub(crate) repeat_weekdays: Vec<u8>,
}

impl NormalizedRepeatSpec {
    pub(crate) fn is_recurring(&self) -> bool {
        is_scheduled_input_recurring(&self.repeat_mode, self.repeat_interval_millis)
    }
}

pub(crate) fn is_scheduled_input_recurring(repeat_mode: &str, repeat_interval_millis: u64) -> bool {
    repeat_interval_millis > 0 || matches!(repeat_mode, "daily" | "weekly")
}

pub(crate) fn parse_repeat_time_hhmm(raw: &str) -> Result<(u8, u8)> {
    let trimmed = raw.trim();
    let (h_str, m_str) = trimmed
        .split_once(':')
        .ok_or_else(|| anyhow::anyhow!("repeat_time must be in HH:MM format"))?;
    if h_str.len() != 2
        || m_str.len() != 2
        || !h_str.bytes().all(|b| b.is_ascii_digit())
        || !m_str.bytes().all(|b| b.is_ascii_digit())
    {
        anyhow::bail!("repeat_time must be in HH:MM format");
    }
    let hour: u8 = h_str.parse().context("invalid repeat_time hour")?;
    let minute: u8 = m_str.parse().context("invalid repeat_time minute")?;
    if hour > 23 || minute > 59 {
        anyhow::bail!("repeat_time out of range: {trimmed}");
    }
    Ok((hour, minute))
}

pub(crate) fn normalize_scheduled_input_repeat_spec(
    repeat_mode: &str,
    repeat_interval_millis: u64,
    repeat_time: &str,
    repeat_weekdays: &[u8],
) -> Result<NormalizedRepeatSpec> {
    let mode = repeat_mode.trim().to_ascii_lowercase();
    match mode.as_str() {
        "" | "none" => {
            if repeat_interval_millis > 0 {
                validate_scheduled_input_repeat_interval(repeat_interval_millis)?;
                Ok(NormalizedRepeatSpec {
                    repeat_mode: "interval".to_string(),
                    repeat_interval_millis,
                    repeat_time: String::new(),
                    repeat_weekdays: Vec::new(),
                })
            } else {
                Ok(NormalizedRepeatSpec::default())
            }
        }
        "interval" => {
            if repeat_interval_millis == 0 {
                anyhow::bail!("repeat_interval_millis must be non-zero for interval repeat mode");
            }
            validate_scheduled_input_repeat_interval(repeat_interval_millis)?;
            Ok(NormalizedRepeatSpec {
                repeat_mode: "interval".to_string(),
                repeat_interval_millis,
                repeat_time: String::new(),
                repeat_weekdays: Vec::new(),
            })
        }
        "daily" => {
            let (hour, minute) = parse_repeat_time_hhmm(repeat_time)?;
            Ok(NormalizedRepeatSpec {
                repeat_mode: "daily".to_string(),
                repeat_interval_millis: 0,
                repeat_time: format!("{hour:02}:{minute:02}"),
                repeat_weekdays: Vec::new(),
            })
        }
        "weekly" => {
            let (hour, minute) = parse_repeat_time_hhmm(repeat_time)?;
            if repeat_weekdays.is_empty() {
                anyhow::bail!("weekly repeat mode requires at least one weekday");
            }
            if repeat_weekdays.iter().any(|&d| d > 6) {
                anyhow::bail!("weekly repeat_weekdays values must be between 0 and 6");
            }
            let mut normalized = repeat_weekdays.to_vec();
            normalized.sort_unstable();
            normalized.dedup();
            Ok(NormalizedRepeatSpec {
                repeat_mode: "weekly".to_string(),
                repeat_interval_millis: 0,
                repeat_time: format!("{hour:02}:{minute:02}"),
                repeat_weekdays: normalized,
            })
        }
        _ => anyhow::bail!("unsupported repeat_mode: {mode}"),
    }
}

fn local_date_for_millis(now_millis: u64) -> Result<Date> {
    let epoch_secs = i64::try_from(now_millis / 1000).context("timestamp overflows i64 seconds")?;
    let parts =
        unix_epoch_to_local_parts(epoch_secs).context("failed to resolve local date parts")?;
    let month = Month::try_from(parts.month)
        .map_err(|error| anyhow::anyhow!("invalid local month {}: {error}", parts.month))?;
    Date::from_calendar_date(parts.year, month, parts.day)
        .map_err(|error| anyhow::anyhow!("invalid local calendar date: {error}"))
}

fn local_calendar_millis(date: Date, hour: u8, minute: u8) -> Option<u64> {
    let epoch_secs = local_calendar_to_epoch_secs(
        date.year(),
        u8::from(date.month()),
        date.day(),
        hour,
        minute,
        0,
    )?;
    u64::try_from(epoch_secs).ok()?.checked_mul(1000)
}

pub(crate) fn next_daily_fire_millis(now_millis: u64, hour: u8, minute: u8) -> Result<u64> {
    if hour > 23 || minute > 59 {
        anyhow::bail!("repeat_time out of range: {hour:02}:{minute:02}");
    }
    let mut date = local_date_for_millis(now_millis)?;
    for _ in 0..=3 {
        if let Some(candidate_ms) = local_calendar_millis(date, hour, minute)
            && candidate_ms > now_millis
        {
            return Ok(candidate_ms);
        }
        date = date.next_day().context("daily fire date overflow")?;
    }
    anyhow::bail!("cannot compute next daily fire time")
}

pub(crate) fn next_weekly_fire_millis(
    now_millis: u64,
    weekdays: &[u8],
    hour: u8,
    minute: u8,
) -> Result<u64> {
    if hour > 23 || minute > 59 {
        anyhow::bail!("repeat_time out of range: {hour:02}:{minute:02}");
    }
    if weekdays.is_empty() || weekdays.iter().any(|&d| d > 6) {
        anyhow::bail!("weekly repeat requires valid weekdays (0..=6)");
    }
    let mut date = local_date_for_millis(now_millis)?;
    for _ in 0..=8 {
        let weekday_sun0 = date.weekday().number_from_monday() % 7;
        if weekdays.contains(&weekday_sun0)
            && let Some(candidate_ms) = local_calendar_millis(date, hour, minute)
            && candidate_ms > now_millis
        {
            return Ok(candidate_ms);
        }
        date = date.next_day().context("weekly fire date overflow")?;
    }
    anyhow::bail!("cannot compute next weekly fire time")
}

pub(crate) fn next_recurring_due_at_millis(
    now_millis: u64,
    repeat_mode: &str,
    repeat_interval_millis: u64,
    repeat_time: &str,
    repeat_weekdays: &[u8],
) -> Result<u64> {
    match repeat_mode {
        "daily" => {
            let (hour, minute) = parse_repeat_time_hhmm(repeat_time)?;
            next_daily_fire_millis(now_millis, hour, minute)
        }
        "weekly" => {
            let (hour, minute) = parse_repeat_time_hhmm(repeat_time)?;
            next_weekly_fire_millis(now_millis, repeat_weekdays, hour, minute)
        }
        "interval" => {
            validate_scheduled_input_repeat_interval(repeat_interval_millis)?;
            now_millis
                .checked_add(repeat_interval_millis)
                .context("scheduled input repeat next due overflow")
        }
        _ => anyhow::bail!("cannot compute next due for non-recurring mode {repeat_mode}"),
    }
}

pub(crate) fn validate_scheduled_input_repeat_interval(repeat_interval_millis: u64) -> Result<()> {
    if repeat_interval_millis == 0 {
        return Ok(());
    }
    if repeat_interval_millis < MIN_TERMINAL_SCHEDULED_REPEAT_INTERVAL_MILLIS
        || repeat_interval_millis > MAX_TERMINAL_SCHEDULED_REPEAT_INTERVAL_MILLIS
    {
        anyhow::bail!(
            "repeat interval must be 0 or between {MIN_TERMINAL_SCHEDULED_REPEAT_INTERVAL_MILLIS} and {MAX_TERMINAL_SCHEDULED_REPEAT_INTERVAL_MILLIS} ms"
        );
    }
    Ok(())
}

pub(crate) fn claim_due_scheduled_input_tasks(
    tasks: &mut HashMap<String, TerminalScheduledInputTask>,
    now: u64,
    defer_until: Option<u64>,
) -> Result<Vec<TerminalScheduledInputTask>> {
    // Collect tasks that are actually due.
    // Tasks that are not subject to the avoid window (such as agent_message) can fire
    // immediately even when defer_until is active!
    let due_ids = tasks
        .values()
        .filter(|task| {
            task.status.is_empty()
                && task.due_at_millis <= now
                && (defer_until.is_none() || task.task_type == "agent_message")
        })
        .map(|task| task.id.clone())
        .collect::<Vec<_>>();
    let mut recurring = Vec::new();
    for task_id in &due_ids {
        let task = &tasks[task_id];
        if !is_scheduled_input_recurring(&task.repeat_mode, task.repeat_interval_millis) {
            continue;
        }
        let next_due = match task.repeat_mode.as_str() {
            "daily" => {
                let (hour, minute) = parse_repeat_time_hhmm(&task.repeat_time)?;
                next_daily_fire_millis(now, hour, minute)?
            }
            "weekly" => {
                let (hour, minute) = parse_repeat_time_hhmm(&task.repeat_time)?;
                next_weekly_fire_millis(now, &task.repeat_weekdays, hour, minute)?
            }
            _ => {
                let interval = task.repeat_interval_millis;
                validate_scheduled_input_repeat_interval(interval)?;
                let missed = (now - task.due_at_millis) / interval;
                let steps = missed
                    .checked_add(1)
                    .context("scheduled input repeat step overflow")?;
                let advance = steps
                    .checked_mul(interval)
                    .context("scheduled input repeat advance overflow")?;
                task.due_at_millis
                    .checked_add(advance)
                    .context("scheduled input repeat next due overflow")?
            }
        };
        let mut child = task.clone();
        child.id = format!("{}-fire-{:032x}", task.id, rand::random::<u128>());
        child.status = "dispatching".into();
        child.last_error.clear();
        child.repeat_interval_millis = 0;
        child.repeat_mode.clear();
        child.repeat_time.clear();
        child.repeat_weekdays.clear();
        child.parent_task_id = task.id.clone();
        child.created_at_millis = now;
        recurring.push((task_id.clone(), next_due, child));
    }
    let mut due_tasks = Vec::with_capacity(due_ids.len());
    for task_id in &due_ids {
        if let Some(task) = tasks.get_mut(task_id) {
            if !is_scheduled_input_recurring(&task.repeat_mode, task.repeat_interval_millis) {
                task.status = "dispatching".into();
                due_tasks.push(task.clone());
            }
        }
    }
    for (parent_id, next_due, child) in recurring {
        if let Some(parent) = tasks.get_mut(&parent_id) {
            parent.due_at_millis = next_due;
        }
        tasks.insert(child.id.clone(), child.clone());
        due_tasks.push(child);
    }
    due_tasks.sort_by(|a, b| {
        (a.due_at_millis, a.created_at_millis, &a.id).cmp(&(
            b.due_at_millis,
            b.created_at_millis,
            &b.id,
        ))
    });
    Ok(due_tasks)
}

pub(crate) fn claim_and_persist_due_scheduled_input_tasks(
    tasks: &mut HashMap<String, TerminalScheduledInputTask>,
    now: u64,
    defer_until: Option<u64>,
    persist: impl FnOnce(&HashMap<String, TerminalScheduledInputTask>) -> Result<()>,
) -> Result<Vec<TerminalScheduledInputTask>> {
    let original = tasks.clone();
    let due_tasks = match claim_due_scheduled_input_tasks(tasks, now, defer_until) {
        Ok(due_tasks) => due_tasks,
        Err(error) => {
            *tasks = original;
            return Err(error);
        }
    };
    if !due_tasks.is_empty() {
        if let Err(error) = persist(tasks) {
            *tasks = original;
            return Err(error);
        }
    }
    Ok(due_tasks)
}

/// 默认同终端消息合并时间窗口：锚点到期时刻起 3 分钟内的可合并消息一并投递。
pub(crate) const DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS: u64 = 3 * 60 * 1000;

/// 必须立即独立投递、跳过防抖与 3 分钟冷却的紧急中断消息。
pub(crate) fn is_urgent_escalation_message(text: &str) -> bool {
    text.contains("kind=escalation") || text.contains("[紧急中断]") || text.contains("[紧急]")
}

/// 判定是否属于智能体自唤醒探针任务（不参与消息合并与 3 分钟消息冷却）。
pub(crate) fn is_wake_scheduled_input(label: &str, text: &str) -> bool {
    label.trim_start().starts_with("webclx-wake-v1:") || text.contains("[wake-key:")
}

/// 仅当本次投递包含至少一条提交型非自唤醒 `agent_message` 时，才刷新会话的
/// 3 分钟消息冷却起点；自唤醒探针、普通定时粘贴/命令与未提交输入不得触发冷却。
pub(crate) fn should_record_message_received_for_group(
    group: &[TerminalScheduledInputTask],
) -> bool {
    group.iter().any(|task| {
        task.task_type == "agent_message"
            && task.send_enter
            && !is_wake_scheduled_input(&task.label, &task.text)
    })
}

/// 即时消息接口仅在真实提交非斜杠、非自唤醒消息时刷新会话的 3 分钟冷却起点。
pub(crate) fn should_record_direct_session_message(data: &str, submit_enters: u8) -> bool {
    if submit_enters == 0 {
        return false;
    }
    let trimmed = data.trim();
    !trimmed.is_empty() && !trimmed.starts_with('/') && !trimmed.contains("[wake-key:")
}

/// 必须跳过 120 秒汇报防抖的重要指令/紧急消息。
pub(crate) fn is_priority_agent_message(text: &str) -> bool {
    if is_urgent_escalation_message(text)
        || text.contains("[质疑]")
        || text.contains("kind=task")
        || text.contains("[派单]")
        || text.contains("[wake-key:")
    {
        return true;
    }
    // 带有明确进展/完成汇报标记的消息，其 authority=manager/user 仅作为工作授权出处引用，
    // 不属于必须立即独立投递的管理者派单/裁定。
    let is_report = text.contains("kind=progress")
        || text.contains("kind=completed")
        || text.contains("[汇报]")
        || text.contains("[阶段汇报]")
        || text.contains("[完成]")
        || text.contains("[progress]")
        || text.contains("[completed]");
    if !is_report && (text.contains("authority=manager") || text.contains("authority=user")) {
        return true;
    }
    false
}

/// 判定是否属于可合并的智能体汇报消息。
/// 必须是 agent_message 且无重复周期。
/// 严格排除紧急中断、派单、自唤醒探针；包含阶段汇报、完成或证据链接。
pub(crate) fn is_report_agent_message(
    task_type: &str,
    text: &str,
    repeat_interval_millis: u64,
) -> bool {
    if repeat_interval_millis > 0 {
        return false;
    }
    if task_type != "agent_message" {
        return false;
    }
    if is_priority_agent_message(text) {
        return false;
    }
    text.contains("kind=progress")
        || text.contains("kind=completed")
        || text.contains("[汇报]")
        || text.contains("[阶段汇报]")
        || text.contains("[完成]")
        || text.contains("evidence=")
        || text.contains("[progress]")
        || text.contains("[completed]")
}

/// 排队中的智能体消息在指定时间窗口内可以合并成一次投递。
/// 只合并 agent_message 且无重复周期的任务；紧急中断、自唤醒和
/// 由定时管理器指定时间的任务（task_type 非 agent_message）一律不合并。
pub(crate) fn is_mergeable_agent_message(
    task_type: &str,
    text: &str,
    label: &str,
    repeat_interval_millis: u64,
) -> bool {
    if repeat_interval_millis > 0 || task_type != "agent_message" {
        return false;
    }
    if is_wake_scheduled_input(label, text) {
        return false;
    }
    !is_urgent_escalation_message(text)
}

/// 把一批已到期的任务按终端及默认时间窗口合并成"一次投递"分组（投递时合并，排队时不合并）。
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn coalesce_mergeable_scheduled_inputs(
    tasks: &mut HashMap<String, TerminalScheduledInputTask>,
    due: Vec<TerminalScheduledInputTask>,
) -> (Vec<Vec<TerminalScheduledInputTask>>, usize) {
    coalesce_mergeable_scheduled_inputs_at(tasks, due, 0)
}

/// 按指定参考时刻 `now_millis` 与 3 分钟时间窗口（`anchor.due_at.max(now) + 180s`）
/// 把同终端可合并消息聚合成一次投递分组，超出窗口的远期任务保持独立排队。
/// 被吸收的排队任务会被标记为 dispatching 并把 parent_task_id 指向锚点任务，
/// 使每个 id 仍可单独归属，便于接收端逐条 ACK。
pub(crate) fn coalesce_mergeable_scheduled_inputs_at(
    tasks: &mut HashMap<String, TerminalScheduledInputTask>,
    due: Vec<TerminalScheduledInputTask>,
    now_millis: u64,
) -> (Vec<Vec<TerminalScheduledInputTask>>, usize) {
    let mut absorbed = 0usize;
    let mut grouped: HashSet<String> = HashSet::new();
    let mut groups: Vec<Vec<TerminalScheduledInputTask>> = Vec::new();
    for anchor in due.iter() {
        if grouped.contains(&anchor.id) {
            continue;
        }
        grouped.insert(anchor.id.clone());
        let mut group = vec![anchor.clone()];
        if anchor.send_enter && is_coalescable(anchor) {
            let window_end = anchor
                .due_at_millis
                .max(now_millis)
                .saturating_add(DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS);
            // 同批到期的同终端消息先合并，保持批次顺序。
            for sibling in due.iter() {
                if sibling.id == anchor.id
                    || grouped.contains(&sibling.id)
                    || sibling.session_id != anchor.session_id
                {
                    continue;
                }
                if !sibling.send_enter
                    || !is_coalescable(sibling)
                    || sibling.due_at_millis > window_end
                {
                    continue;
                }
                if !fits_delivery_limit(&group, sibling) {
                    continue;
                }
                grouped.insert(sibling.id.clone());
                if let Some(stored) = tasks.get_mut(&sibling.id) {
                    stored.parent_task_id = anchor.id.clone();
                }
                group.push(sibling.clone());
            }
            // 再吸收时间窗口内仍在排队（未到期）的可合并消息，随锚点一次投递；
            // 超出窗口的远期任务保留在队列中等待其自身窗口，绝不提前吞噬。
            let mut queued: Vec<TerminalScheduledInputTask> = tasks
                .values()
                .filter(|task| {
                    task.status.is_empty()
                        && task.send_enter
                        && task.session_id == anchor.session_id
                        && task.due_at_millis <= window_end
                        && is_coalescable(task)
                })
                .cloned()
                .collect();
            queued.sort_by(|a, b| {
                (a.due_at_millis, a.created_at_millis, &a.id).cmp(&(
                    b.due_at_millis,
                    b.created_at_millis,
                    &b.id,
                ))
            });
            for task in queued {
                if grouped.contains(&task.id) || !fits_delivery_limit(&group, &task) {
                    continue;
                }
                grouped.insert(task.id.clone());
                if let Some(stored) = tasks.get_mut(&task.id) {
                    stored.status = "dispatching".to_string();
                    stored.parent_task_id = anchor.id.clone();
                    absorbed += 1;
                }
                group.push(task);
            }
        }
        groups.push(group);
    }
    (groups, absorbed)
}

/// 将指定会话当前时间窗口（`now_millis + window_millis`）内、且满足最小停留时间
/// (`min_age_millis`) 的可合并 `agent_message` 排队任务提前对齐到 `target_due_at_millis`。
/// 用于：① 目标终端空闲时提前批合并唤醒；② 紧急升级消息拉齐同窗积压消息一并送达。
pub(crate) fn promote_window_scheduled_inputs_for_session(
    tasks: &mut HashMap<String, TerminalScheduledInputTask>,
    session_id: &str,
    target_due_at_millis: u64,
    now_millis: u64,
    window_millis: u64,
    min_age_millis: u64,
) -> usize {
    let window_end = now_millis.saturating_add(window_millis);
    let mut promoted = 0usize;
    for task in tasks.values_mut() {
        if task.session_id == session_id
            && task.status.is_empty()
            && task.send_enter
            && is_coalescable(task)
            && task.due_at_millis > target_due_at_millis
            && task.due_at_millis <= window_end
            && now_millis.saturating_sub(task.created_at_millis) >= min_age_millis
        {
            task.due_at_millis = target_due_at_millis;
            promoted += 1;
        }
    }
    promoted
}

/// 单条消息是否允许在投递时被合并（与排队期旧判据保持一致）。
fn is_coalescable(task: &TerminalScheduledInputTask) -> bool {
    if is_scheduled_input_recurring(&task.repeat_mode, task.repeat_interval_millis) {
        return false;
    }
    is_mergeable_agent_message(
        &task.task_type,
        &task.text,
        &task.label,
        task.repeat_interval_millis,
    )
}

/// 合并后正文是否仍在单次粘贴上限内（含每条消息的投递标记）。
fn fits_delivery_limit(
    group: &[TerminalScheduledInputTask],
    next: &TerminalScheduledInputTask,
) -> bool {
    let mut projected = group.to_vec();
    projected.push(next.clone());
    compose_scheduled_delivery_body(&projected).len() <= MAX_TERMINAL_SCHEDULED_INPUT_BYTES
}

/// 构造一条投递正文：单条非 agent 消息保持原文；agent 消息折叠空白并附
/// [delivery:id] 标记；多条消息按行拼接，每条各自带标记，接收端可据此逐条 ACK。
pub(crate) fn compose_scheduled_delivery_body(group: &[TerminalScheduledInputTask]) -> String {
    if group.len() == 1 {
        let task = &group[0];
        if task.task_type != "agent_message" {
            return task.text.clone();
        }
        return format!("{} [delivery:{}]", collapse_scheduled_delivery_text(&task.text), task.id);
    }
    group
        .iter()
        .map(|task| {
            format!("{} [delivery:{}]", collapse_scheduled_delivery_text(&task.text), task.id)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn collapse_scheduled_delivery_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_report_agent_message() {
        // 汇报类消息识别
        assert!(is_report_agent_message(
            "agent_message",
            "[from worker1] kind=progress 进度汇报：已完成 3/5",
            0
        ));
        assert!(is_report_agent_message(
            "agent_message",
            "[from worker2] kind=completed 任务已完成，evidence=/data/evidence/test.md",
            0
        ));
        assert!(is_report_agent_message(
            "agent_message",
            "[from stockScreener_20] M2候选已交 [kind=progress; authority=manager:/data/plan.md; evidence=/data/report.md]",
            0
        ));
        assert!(is_report_agent_message("agent_message", "[阶段汇报] 模块已交付", 0));

        // 排除紧急中断、质疑
        assert!(!is_report_agent_message(
            "agent_message",
            "[from worker1] kind=escalation 发现重大矛盾",
            0
        ));
        assert!(!is_report_agent_message("agent_message", "[质疑] 发现管理者逻辑有漏洞", 0));

        // 排除派单与管理者/用户指令（即使附带 evidence 亦不得误作为汇报）
        assert!(!is_report_agent_message(
            "agent_message",
            "[from manager] kind=task 分配任务给 worker1",
            0
        ));
        assert!(!is_report_agent_message(
            "agent_message",
            "[from stockScreener_99_超级管理/复核] P85定向复核已落盘：A/E方向支持 [authority=manager:/data/review.md; evidence=/data/review.md]",
            0
        ));
        assert!(!is_report_agent_message(
            "agent_message",
            "[from user] 请处理故障 [authority=user:instruction; evidence=/data/error.log]",
            0
        ));

        // 排除自唤醒探针
        assert!(!is_report_agent_message("agent_message", "[wake-key:s12345] 自唤醒检查", 0));

        // 排除非 agent_message 或重复任务
        assert!(!is_report_agent_message("plain", "kind=progress 汇报", 0));
        assert!(!is_report_agent_message("agent_message", "kind=progress 汇报", 10000));
    }

    #[test]
    fn test_deduplicate_consecutive_sender_tags() {
        assert_eq!(
            deduplicate_consecutive_sender_tags(
                "[from stockScreener_33_kimi3.1Pro] [from stockScreener_33_kimi3.1Pro] FOLLOWUP-V2"
            ),
            "[from stockScreener_33_kimi3.1Pro] FOLLOWUP-V2"
        );
        assert_eq!(
            deduplicate_consecutive_sender_tags("[from a] [from a] [from a] text"),
            "[from a] text"
        );
        assert_eq!(
            deduplicate_consecutive_sender_tags("[from a] [from b] text"),
            "[from a] [from b] text"
        );
        assert_eq!(
            deduplicate_consecutive_sender_tags("normal text without tags"),
            "normal text without tags"
        );
        assert_eq!(deduplicate_consecutive_sender_tags("[from a]"), "[from a]");
        assert_eq!(deduplicate_consecutive_sender_tags("[from a] [from a]"), "[from a]");
    }

    #[test]
    fn test_normalize_scheduled_input_text_deduplicates_tags() {
        assert_eq!(
            normalize_scheduled_input_text(
                "[from worker#1] [from worker#1] task line 1\r\ntask line 2"
            ),
            "[from worker#1] task line 1\ntask line 2"
        );
    }

    fn coalesce_task(id: &str, session: &str, text: &str) -> TerminalScheduledInputTask {
        TerminalScheduledInputTask {
            status: String::new(),
            last_error: String::new(),
            id: id.to_string(),
            session_id: session.to_string(),
            terminal_name: String::new(),
            due_at_millis: 1_000,
            created_at_millis: 1_000,
            label: String::new(),
            text: text.to_string(),
            send_enter: true,
            task_type: "agent_message".to_string(),
            working_dir: String::new(),
            repeat_interval_millis: 0,
            repeat_mode: String::new(),
            repeat_time: String::new(),
            repeat_weekdays: Vec::new(),
            parent_task_id: String::new(),
        }
    }

    #[test]
    fn coalesce_merges_mergeable_due_tasks_of_one_terminal() {
        let mut tasks = HashMap::new();
        let a = coalesce_task("a", "s1", "first message");
        let b = coalesce_task("b", "s1", "second message");
        tasks.insert(a.id.clone(), a.clone());
        tasks.insert(b.id.clone(), b.clone());
        let (groups, absorbed) = coalesce_mergeable_scheduled_inputs(&mut tasks, vec![a, b]);
        assert_eq!(absorbed, 0, "due siblings need no extra claim");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), vec!["a", "b"]);
        let body = compose_scheduled_delivery_body(&groups[0]);
        assert!(body.contains("[delivery:a]"));
        assert!(body.contains("[delivery:b]"));
        assert!(body.contains('\n'), "each message keeps its own line");
    }

    #[test]
    fn coalesce_absorbs_queued_message_and_marks_it_dispatching() {
        let mut tasks = HashMap::new();
        let due = coalesce_task("due", "s1", "due message");
        let mut queued = coalesce_task("later", "s1", "later message");
        queued.due_at_millis = 9_999;
        tasks.insert(due.id.clone(), due.clone());
        tasks.insert(queued.id.clone(), queued.clone());
        let (groups, absorbed) = coalesce_mergeable_scheduled_inputs(&mut tasks, vec![due]);
        assert_eq!(absorbed, 1);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].len(), 2);
        let stored = &tasks["later"];
        assert_eq!(stored.status, "dispatching");
        assert_eq!(stored.parent_task_id, "due");
    }

    #[test]
    fn coalesce_merges_task_dispatch_and_reports_within_window_but_skips_urgent_and_wake() {
        let mut tasks = HashMap::new();
        let due = coalesce_task("due", "s1", "ordinary message");
        let dispatch = coalesce_task("disp", "s1", "[派单] do it");
        let report = coalesce_task("rep", "s1", "kind=progress 50%");
        let urgent = coalesce_task("urg", "s1", "kind=escalation stop immediately");
        let mut wake = coalesce_task("wake", "s1", "self wakeup check");
        wake.label = "webclx-wake-v1:abc".to_string();
        let other = coalesce_task("other", "s2", "another terminal");
        for task in [&due, &dispatch, &report, &urgent, &wake, &other] {
            tasks.insert(task.id.clone(), task.clone());
        }
        let (groups, _) = coalesce_mergeable_scheduled_inputs(
            &mut tasks,
            vec![due, dispatch, report, urgent, wake, other],
        );
        assert_eq!(groups.len(), 4, "due+dispatch+report merge; urgent/wake/s2 stay separate");
        assert_eq!(
            groups[0].iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            vec!["due", "disp", "rep"]
        );
    }

    #[test]
    fn coalesce_respects_three_minute_window_horizon() {
        let mut tasks = HashMap::new();
        let due = coalesce_task("due", "s1", "due message");
        let mut in_window = coalesce_task("in-win", "s1", "[派单] within 3m");
        in_window.due_at_millis = due.due_at_millis + DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS;
        let mut far_future = coalesce_task("far", "s1", "far future message");
        far_future.due_at_millis = due.due_at_millis + DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS + 1;

        for task in [&due, &in_window, &far_future] {
            tasks.insert(task.id.clone(), task.clone());
        }
        let (groups, absorbed) = coalesce_mergeable_scheduled_inputs(&mut tasks, vec![due.clone()]);
        assert_eq!(absorbed, 1, "only the message within 3m window is absorbed");
        assert_eq!(groups.len(), 1);
        assert_eq!(
            groups[0].iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
            vec!["due", "in-win"]
        );
        assert!(
            tasks["far"].status.is_empty(),
            "message outside 3m window stays queued for its own window"
        );

        // When anchor was overdue (e.g. due_at=1000) and fires at now_millis=500_000,
        // queued tasks due within [now_millis, now_millis + 3m] still coalesce.
        let mut tasks_overdue = HashMap::new();
        let mut near_now = coalesce_task("near-now", "s1", "within now + 3m");
        near_now.due_at_millis = 500_000 + 60_000;
        let mut beyond_now = coalesce_task("beyond-now", "s1", "beyond now + 3m");
        beyond_now.due_at_millis = 500_000 + DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS + 1;
        for task in [&due, &near_now, &beyond_now] {
            tasks_overdue.insert(task.id.clone(), task.clone());
        }
        let (groups_now, absorbed_now) =
            coalesce_mergeable_scheduled_inputs_at(&mut tasks_overdue, vec![due], 500_000);
        assert_eq!(absorbed_now, 1);
        assert_eq!(
            groups_now[0]
                .iter()
                .map(|t| t.id.as_str())
                .collect::<Vec<_>>(),
            vec!["due", "near-now"]
        );
        assert!(tasks_overdue["beyond-now"].status.is_empty());
    }

    #[test]
    fn coalesce_respects_single_paste_size_limit() {
        let mut tasks = HashMap::new();
        let big = "x".repeat(300 * 1024);
        let due = coalesce_task("due", "s1", &big);
        let mut later = coalesce_task("later", "s1", &big);
        later.due_at_millis = 9_999;
        tasks.insert(due.id.clone(), due.clone());
        tasks.insert(later.id.clone(), later.clone());
        let (groups, absorbed) = coalesce_mergeable_scheduled_inputs(&mut tasks, vec![due]);
        assert_eq!(absorbed, 0, "oversize merge must not be claimed");
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].len(), 1);
        assert!(tasks["later"].status.is_empty(), "oversize message keeps its own schedule");
    }

    #[test]
    fn compose_keeps_non_agent_body_verbatim() {
        let mut task = coalesce_task("plain", "s1", "  keep   spacing  ");
        task.task_type = "paste".to_string();
        let body = compose_scheduled_delivery_body(std::slice::from_ref(&task));
        assert_eq!(body, "  keep   spacing  ");
    }

    #[test]
    fn promote_window_scheduled_inputs_pulls_in_window_mergeable_tasks_only() {
        let now = 500_000;
        let mut eligible = coalesce_task("eligible", "s1", "[from 19] [派单] task a");
        eligible.created_at_millis = now - 15_000;
        eligible.due_at_millis = now + 120_000;

        let mut brand_new = coalesce_task("brand-new", "s1", "[from 19] [派单] task b");
        brand_new.created_at_millis = now - 2_000;
        brand_new.due_at_millis = now + 120_000;

        let mut far_future = coalesce_task("far-future", "s1", "[from 19] future reminder");
        far_future.created_at_millis = now - 20_000;
        far_future.due_at_millis = now + DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS + 10_000;

        let mut wake = coalesce_task("wake", "s1", "[from 19] self check");
        wake.label = "webclx-wake-v1:abc".to_string();
        wake.created_at_millis = now - 20_000;
        wake.due_at_millis = now + 60_000;

        let mut non_queued = coalesce_task("dispatched", "s1", "[from 19] already sent");
        non_queued.status = "dispatching".to_string();
        non_queued.created_at_millis = now - 20_000;
        non_queued.due_at_millis = now + 60_000;

        let mut other_session = coalesce_task("other", "s2", "[from 19] other terminal");
        other_session.created_at_millis = now - 20_000;
        other_session.due_at_millis = now + 60_000;

        let mut tasks = HashMap::new();
        for task in [
            eligible,
            brand_new,
            far_future,
            wake,
            non_queued,
            other_session,
        ] {
            tasks.insert(task.id.clone(), task);
        }

        let promoted = promote_window_scheduled_inputs_for_session(
            &mut tasks,
            "s1",
            now,
            now,
            DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS,
            8_000,
        );
        assert_eq!(promoted, 1);
        assert_eq!(tasks["eligible"].due_at_millis, now);
        assert_eq!(tasks["brand-new"].due_at_millis, now + 120_000);
        assert_eq!(
            tasks["far-future"].due_at_millis,
            now + DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS + 10_000
        );
        assert_eq!(tasks["wake"].due_at_millis, now + 60_000);
        assert_eq!(tasks["dispatched"].due_at_millis, now + 60_000);
        assert_eq!(tasks["other"].due_at_millis, now + 60_000);
    }

    #[test]
    fn cooldown_eligibility_helpers_filter_wake_non_agent_unsubmitted_and_slash_inputs() {
        assert!(is_wake_scheduled_input("webclx-wake-v1:abc", "检查进度"));
        assert!(is_wake_scheduled_input("", "[from s1] [wake-key:k1] 检查进度"));
        assert!(!is_wake_scheduled_input("task", "[from s1] 普通任务"));

        let agent_msg = coalesce_task("m1", "s1", "[from s2] 请处理");
        assert!(should_record_message_received_for_group(&[agent_msg.clone()]));

        let mut wake_by_label = coalesce_task("w1", "s1", "[from s1] 自唤醒");
        wake_by_label.label = "webclx-wake-v1:123".to_string();
        assert!(!should_record_message_received_for_group(&[wake_by_label.clone()]));

        let wake_by_text = coalesce_task("w2", "s1", "[from s1] [wake-key:k1] 自唤醒");
        assert!(!should_record_message_received_for_group(&[wake_by_text]));

        let mut paste_task = coalesce_task("p1", "s1", "npm test");
        paste_task.task_type = "paste".to_string();
        assert!(!should_record_message_received_for_group(&[paste_task.clone()]));

        let mut cmd_task = coalesce_task("c1", "s1", "ls -la");
        cmd_task.task_type = "command".to_string();
        assert!(!should_record_message_received_for_group(&[cmd_task]));

        let mut cont_task = coalesce_task("ct1", "s1", "继续");
        cont_task.task_type = "continue".to_string();
        assert!(!should_record_message_received_for_group(&[cont_task]));

        let mut no_enter_agent = coalesce_task("ne1", "s1", "draft only");
        no_enter_agent.send_enter = false;
        assert!(!should_record_message_received_for_group(&[no_enter_agent]));

        assert!(should_record_message_received_for_group(&[paste_task, agent_msg]));

        assert!(!should_record_direct_session_message("[from s2] hello", 0));
        assert!(!should_record_direct_session_message("   ", 1));
        assert!(!should_record_direct_session_message("/compact", 1));
        assert!(!should_record_direct_session_message("  /model", 1));
        assert!(!should_record_direct_session_message("/status", 1));
        assert!(!should_record_direct_session_message("[wake-key:abc] ping", 1));
        assert!(should_record_direct_session_message("[from s2] hello", 1));
    }
}
