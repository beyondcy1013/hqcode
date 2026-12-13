//! 终端画面模型名称/家族探测、智谱/GLM 配额预检及自动续跑调度筛选。

use super::super::{
    TerminalAutoContinueSchedule, TerminalManager, TerminalSessionInfo,
    tmux::capture_tmux_recent_pane_snapshot,
};
use super::terminal_auto_continue_due_millis;

pub(in crate::terminal) fn collect_terminal_auto_continue_schedules(
    sessions: &[TerminalSessionInfo],
    now_millis: u64,
) -> Vec<(String, TerminalAutoContinueSchedule)> {
    sessions
        .iter()
        .filter_map(|session| {
            if !terminal_session_is_error_state(session) || session.activity_error_input_queued {
                return None;
            }
            let reset_at = session.activity_error_auto_continue_at.as_ref()?.trim();
            let due_at_millis = terminal_auto_continue_due_millis(reset_at, now_millis)?;
            let signature = session.activity_error_signature.as_ref()?.trim();
            if signature.is_empty() {
                return None;
            }
            Some((
                session.id.clone(),
                TerminalAutoContinueSchedule {
                    signature: signature.to_string(),
                    keyword: session
                        .activity_error_keyword
                        .as_deref()
                        .unwrap_or_default()
                        .to_string(),
                    reset_at: reset_at.to_string(),
                    due_at_millis,
                },
            ))
        })
        .collect()
}

pub(super) fn terminal_error_keyword_is_payload_too_large(keyword: &str) -> bool {
    let keyword = keyword.to_ascii_lowercase();
    keyword.contains("413")
        || keyword.contains("payload too large")
        || keyword.contains("length limit exceeded")
}

pub(super) fn terminal_session_is_error_state(session: &TerminalSessionInfo) -> bool {
    matches!(session.activity_state.as_str(), "error" | "retrying")
}

pub(super) fn terminal_quota_retry_needs_glm_plan(session: &TerminalSessionInfo) -> bool {
    if !terminal_session_is_error_state(session)
        || session.activity_error_input_queued
        || session
            .activity_error_auto_continue_at
            .as_deref()
            .is_some_and(|value| !value.trim().is_empty())
        || !session
            .activity_agent
            .as_deref()
            .is_some_and(|agent| agent.eq_ignore_ascii_case("codex"))
    {
        return false;
    }

    terminal_error_keyword_is_quota_like(
        session
            .activity_error_keyword
            .as_deref()
            .unwrap_or_default(),
    )
}

pub(in crate::terminal) fn terminal_error_keyword_is_quota_like(keyword: &str) -> bool {
    let keyword = keyword.to_ascii_lowercase();
    keyword.contains("429")
        || keyword.contains("503")
        || keyword.contains("502")
        || keyword.contains("529")
        || keyword.contains("too many requests")
        || keyword.contains("service temporarily unavailable")
        || keyword.contains("service unavailable")
        || keyword.contains("temporarily unavailable")
        || keyword.contains("exceeded retry limit")
        || keyword.contains("concurrency limit exceeded")
        || keyword.contains("at capacity")
        || keyword.contains("访问量过大")
        || keyword.contains("使用上限")
        || keyword.contains("限额")
        || keyword.contains("额度")
}

pub(in crate::terminal) fn terminal_quota_preflight_uses_zhipu_provider(
    persisted_base_url: &str,
    live_api_base_url: Option<&str>,
    output: &str,
) -> bool {
    if terminal_recent_output_uses_glm_model(output) {
        return true;
    }
    if let Some(base_url) = live_api_base_url.filter(|value| !value.trim().is_empty()) {
        return crate::quota_reset_cache::base_url_is_zhipu_upstream(base_url);
    }
    if !persisted_base_url.trim().is_empty() {
        return crate::quota_reset_cache::base_url_is_zhipu_upstream(persisted_base_url);
    }
    false
}

pub(in crate::terminal) fn terminal_recent_output_has_quota_error(
    output: &str,
    line_limit: u32,
) -> bool {
    let limit = usize::try_from(line_limit.max(1)).unwrap_or(usize::MAX);
    let mut lines = output.lines().rev().take(limit).collect::<Vec<_>>();
    lines.reverse();
    let tail = lines.join("\n").to_ascii_lowercase();
    let collapsed = tail.split_whitespace().collect::<Vec<_>>().join(" ");
    let compact = tail
        .chars()
        .filter(|character| !character.is_whitespace())
        .collect::<String>();
    collapsed.contains("429")
        || collapsed.contains("503")
        || collapsed.contains("502")
        || collapsed.contains("529")
        || collapsed.contains("too many requests")
        || collapsed.contains("service temporarily unavailable")
        || collapsed.contains("service unavailable")
        || collapsed.contains("temporarily unavailable")
        || collapsed.contains("exceeded retry limit")
        || collapsed.contains("concurrency limit exceeded")
        || collapsed.contains("at capacity")
        || compact.contains("访问量过大")
        || compact.contains("使用上限")
        || compact.contains("限额")
        || compact.contains("额度")
}

pub(in crate::terminal) fn terminal_recent_output_uses_glm_model(output: &str) -> bool {
    terminal_recent_output_uses_model_family(output, "glm-")
        || terminal_recent_output_uses_model_family(output, "glm ")
        || terminal_recent_output_uses_model_family(output, "glm/")
}

pub(super) fn terminal_recent_output_uses_deepseek_model(output: &str) -> bool {
    terminal_recent_output_uses_model_family(output, "deepseek")
}

#[cfg(test)]
pub(in crate::terminal) fn terminal_model_family_from_snapshot(snapshot: Option<&[u8]>) -> String {
    terminal_model_family_from_snapshot_with_agent(snapshot, None)
}

pub(super) fn terminal_model_family_from_snapshot_with_agent(
    snapshot: Option<&[u8]>,
    agent_hint: Option<&str>,
) -> String {
    let Some(snapshot) = snapshot else {
        return String::new();
    };
    let output = String::from_utf8_lossy(snapshot);
    if let Some(model) = terminal_model_name_from_screen_layout_with_agent(&output, agent_hint) {
        return model;
    }
    if terminal_recent_output_uses_deepseek_model(&output) {
        "deepseek".to_string()
    } else if terminal_recent_output_uses_glm_model(&output) {
        "glm".to_string()
    } else if terminal_recent_output_uses_model_family(&output, "claude")
        || terminal_recent_output_uses_model_family(&output, "sonnet")
        || terminal_recent_output_uses_model_family(&output, "opus")
        || terminal_recent_output_uses_model_family(&output, "haiku")
    {
        "claude".to_string()
    } else if terminal_recent_output_uses_model_family(&output, "gpt")
        || terminal_recent_output_uses_model_family(&output, "o1")
        || terminal_recent_output_uses_model_family(&output, "o3")
    {
        "gpt".to_string()
    } else if terminal_recent_output_uses_model_family(&output, "gemini") {
        "gemini".to_string()
    } else if terminal_recent_output_uses_model_family(&output, "qwen") {
        "qwen".to_string()
    } else if terminal_recent_output_uses_model_family(&output, "kimi")
        || terminal_recent_output_uses_model_family(&output, "moonshot")
    {
        "kimi".to_string()
    } else {
        String::new()
    }
}

pub(super) fn is_valid_model_name_token(candidate: &str) -> bool {
    let trimmed = candidate.trim();
    if trimmed.len() < 2 || trimmed.len() > 35 {
        return false;
    }
    // Must be pure ASCII
    if !trimmed.is_ascii() {
        return false;
    }
    // Only ASCII alphanumeric, hyphens, underscores, dots, slashes, spaces
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ' '))
    {
        return false;
    }
    // Must start and end with an alphanumeric character
    let first = trimmed.chars().next().unwrap_or(' ');
    let last = trimmed.chars().last().unwrap_or(' ');
    if !first.is_ascii_alphanumeric() || !last.is_ascii_alphanumeric() {
        return false;
    }
    // Must contain at least one ASCII letter
    if !trimmed.chars().any(|c| c.is_ascii_alphabetic()) {
        return false;
    }

    // Must not contain banned keywords as separate words
    let lower = trimmed.to_ascii_lowercase();
    const BANNED_WORDS: &[&str] = &[
        "context",
        "used",
        "shell",
        "shells",
        "task",
        "tasks",
        "press",
        "view",
        "warning",
        "warnings",
        "warn",
        "info",
        "error",
        "failed",
        "continue",
        "agent",
        "agents",
        "shortcut",
        "shortcuts",
        "cancel",
        "default",
        "standard",
        "bypass",
        "permissions",
        "cycle",
        "worked",
        "enter",
        "select",
        "navigate",
        "submit",
        "status",
        "ready",
        "thinking",
        "output",
        "history",
        "tokens",
        "token",
        "codex",
        "model",
        "models",
        "auto",
        "low",
        "medium",
        "high",
        "xhigh",
    ];
    for word in lower.split_whitespace() {
        let clean = word.trim_matches(|c: char| !c.is_ascii_alphanumeric());
        if BANNED_WORDS.contains(&clean) {
            return false;
        }
    }

    true
}

fn is_markdown_or_chat_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.starts_with('-')
        || trimmed.starts_with('*')
        || trimmed.starts_with('#')
        || trimmed.starts_with('>')
        || trimmed.starts_with('`')
        || trimmed.starts_with("```")
        || trimmed.starts_with('├')
        || trimmed.starts_with('└')
        || trimmed.starts_with('│')
        || trimmed.contains('：') // Chinese colon
        || trimmed.contains('（') // Chinese opening paren
        || trimmed.contains('）') // Chinese closing paren
}

fn extract_codex_status_line(line: &str) -> Option<String> {
    if is_markdown_or_chat_line(line) {
        return None;
    }
    if !line.contains("Context") || !line.contains("% used") {
        return None;
    }
    let (before, _) = if let Some(pair) = line.split_once("· Context") {
        pair
    } else if let Some(pair) = line.split_once("Context") {
        pair
    } else {
        return None;
    };
    let trimmed = before.trim();
    let model_part = trimmed.split('·').next().unwrap_or(trimmed).trim();
    let mut words: Vec<&str> = model_part.split_whitespace().collect();
    if let Some(last) = words.last() {
        if matches!(last.to_ascii_lowercase().as_str(), "low" | "medium" | "high" | "xhigh")
            && words.len() > 1
        {
            words.pop();
        }
    }
    let candidate = words.join(" ");
    if is_valid_model_name_token(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

fn extract_agy_prompt_line(line: &str) -> Option<String> {
    if is_markdown_or_chat_line(line) {
        return None;
    }
    if (!line.contains("? for shortcuts") && !line.contains("esc to cancel"))
        || line.contains("← for agents")
    {
        return None;
    }
    let right = if let Some((_, after)) = line.split_once("? for shortcuts") {
        after
    } else if let Some((_, after)) = line.split_once("esc to cancel") {
        after
    } else {
        return None;
    };
    let right_lower = right.to_ascii_lowercase();
    if right_lower.contains("warning") || right_lower.contains("f2 to view") {
        return None;
    }
    let segments: Vec<&str> = right
        .split('·')
        .map(str::trim)
        .filter(|s| {
            let s_lower = s.to_ascii_lowercase();
            !s.is_empty()
                && !matches!(
                    s_lower.as_str(),
                    "auto" | "low" | "medium" | "high" | "xhigh" | "esc to cancel" | "?"
                )
        })
        .collect();
    for seg in segments {
        if is_valid_model_name_token(seg) {
            return Some(seg.to_string());
        }
    }
    None
}

fn extract_codebuddy_status_line(line: &str) -> Option<String> {
    if is_markdown_or_chat_line(line) {
        return None;
    }
    if !line.contains("← for agents") {
        return None;
    }
    let (before, _) = line.split_once("← for agents")?;
    let first_seg = before.split('·').next().unwrap_or("").trim();
    let mut words: Vec<&str> = first_seg.split_whitespace().collect();
    if let Some(last) = words.last() {
        if matches!(last.to_ascii_lowercase().as_str(), "low" | "medium" | "high" | "xhigh")
            && words.len() > 1
        {
            words.pop();
        }
    }
    let candidate = words.join(" ");
    if is_valid_model_name_token(&candidate) {
        Some(candidate)
    } else {
        None
    }
}

fn extract_codearts_status_line(line: &str) -> Option<String> {
    if is_markdown_or_chat_line(line) {
        return None;
    }
    for kw in ["Build", "Plan", "Run"] {
        if let Some(idx) = line.find(kw) {
            let rest = &line[idx..];
            let parts: Vec<&str> = rest.split_whitespace().collect();
            if parts.len() >= 2 && matches!(parts[0], "Build" | "Plan" | "Run") {
                let model = parts[1].trim();
                if is_valid_model_name_token(model) {
                    return Some(model.to_string());
                }
            }
        }
    }
    None
}

fn extract_qoder_status_line(line: &str) -> Option<String> {
    if is_markdown_or_chat_line(line) {
        return None;
    }
    for delim in [" Model ·", " Model •"] {
        if let Some((before, _)) = line.split_once(delim) {
            let words: Vec<&str> = before.split_whitespace().collect();
            if let Some(last) = words.last() {
                let cand = last.trim();
                if is_valid_model_name_token(cand) {
                    return Some(cand.to_string());
                }
            }
        }
    }
    None
}

fn extract_claude_banner_line(line: &str) -> Option<String> {
    if is_markdown_or_chat_line(line) {
        return None;
    }
    if line.starts_with("Model:") || line.contains(" Model:") {
        if let Some((_, after)) = line.split_once("Model:") {
            let cand = after.split_whitespace().next().unwrap_or("").trim();
            if is_valid_model_name_token(cand) {
                return Some(cand.to_string());
            }
        }
    }
    None
}

pub(super) fn terminal_model_name_from_screen_layout_with_agent(
    output: &str,
    agent_hint: Option<&str>,
) -> Option<String> {
    let lines: Vec<&str> = output
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }

    let search_window = lines.iter().rev().take(25);

    // If agent_hint is known, try its parser first
    if let Some(agent) = agent_hint {
        let agent_lower = agent.to_ascii_lowercase();
        if agent_lower.contains("agy") || agent_lower.contains("gemini") {
            for &line in search_window.clone() {
                if let Some(model) = extract_agy_prompt_line(line) {
                    return Some(model);
                }
            }
        } else if agent_lower.contains("codex") {
            for &line in search_window.clone() {
                if let Some(model) = extract_codex_status_line(line) {
                    return Some(model);
                }
            }
        } else if agent_lower.contains("codebuddy") {
            for &line in search_window.clone() {
                if let Some(model) = extract_codebuddy_status_line(line) {
                    return Some(model);
                }
            }
        } else if agent_lower.contains("codearts") {
            for &line in search_window.clone() {
                if let Some(model) = extract_codearts_status_line(line) {
                    return Some(model);
                }
            }
        } else if agent_lower.contains("qoder") {
            for &line in search_window.clone() {
                if let Some(model) = extract_qoder_status_line(line) {
                    return Some(model);
                }
            }
        } else if agent_lower.contains("claude") {
            for &line in search_window.clone() {
                if let Some(model) = extract_claude_banner_line(line) {
                    return Some(model);
                }
            }
        }
    }

    // Default fallback order across all lines (most recent line first)
    for &line in search_window {
        if let Some(model) = extract_agy_prompt_line(line) {
            return Some(model);
        }
        if let Some(model) = extract_codex_status_line(line) {
            return Some(model);
        }
        if let Some(model) = extract_codebuddy_status_line(line) {
            return Some(model);
        }
        if let Some(model) = extract_codearts_status_line(line) {
            return Some(model);
        }
        if let Some(model) = extract_qoder_status_line(line) {
            return Some(model);
        }
        if let Some(model) = extract_claude_banner_line(line) {
            return Some(model);
        }
    }

    None
}

fn terminal_recent_output_uses_model_family(output: &str, family: &str) -> bool {
    output
        .trim_end()
        .lines()
        .rev()
        .take(8)
        .any(|line| line.to_ascii_lowercase().contains(family))
}

pub(super) fn terminal_session_error_continue_key(session: &TerminalSessionInfo) -> Option<String> {
    let signature = session.activity_error_signature.as_ref()?.trim();
    if signature.is_empty() {
        return None;
    }
    let keyword = session
        .activity_error_keyword
        .as_deref()
        .filter(|keyword| !keyword.trim().is_empty())
        .unwrap_or("error");
    Some(format!("{}\n{}\n{}", session.id, keyword, signature))
}

impl TerminalManager {
    /// Refresh the cached API preset snapshot used to map terminal sessions to
    /// their upstream provider when consuming proxy-captured quota reset times.
    /// Called from the HTTP layer whenever session lists are built.
    pub(in crate::terminal) fn update_api_preset_snapshot(
        &self,
        presets: Vec<auth_core::StoredApiPreset>,
    ) {
        if let Ok(mut guard) = self.api_preset_snapshot.write() {
            *guard = presets;
        }
    }

    /// Fill missing reset times on errored Zhipu sessions from the proxy
    /// quota-reset cache. This is used by both background scanning and session
    /// list responses so the frontend does not treat quota 429s as ordinary
    /// retryable errors before the scanner has run.
    pub(in crate::terminal) fn backfill_zhipu_quota_reset_times_for_sessions(
        &self,
        sessions: &mut [TerminalSessionInfo],
    ) {
        for session in sessions {
            if !terminal_session_is_error_state(session) {
                continue;
            }
            if session
                .activity_error_auto_continue_at
                .as_deref()
                .is_some_and(|value| !value.trim().is_empty())
            {
                continue;
            }
            let reset_at = self
                .zhipu_quota_reset_for_session(
                    &session.codex_api_preset_name,
                    &session.codex_api_base_url,
                )
                .or_else(|| {
                    let output = capture_tmux_recent_pane_snapshot(&session.id).ok()?;
                    self.glm_model_quota_reset_from_output(&output)
                });
            if let Some(reset_at) = reset_at {
                session.activity_error_auto_continue_at = Some(reset_at);
            }
        }
    }

    pub(in crate::terminal) fn glm_model_quota_reset_from_output(
        &self,
        output: &[u8],
    ) -> Option<String> {
        terminal_recent_output_uses_glm_model(&String::from_utf8_lossy(output))
            .then(|| self.quota_reset_cache.get_latest_zhipu_reset())
            .flatten()
    }

    /// Resolve the upstream base_url for a session by matching its preset name
    /// against the cached API preset snapshot, then read a proxy-captured
    /// Zhipu quota reset time keyed by that preset id or base URL.
    ///
    /// Returns the parsed reset time string when the session maps to a Zhipu
    /// preset that recently hit a quota-exceeded 429.
    pub(in crate::terminal) fn zhipu_quota_reset_for_session(
        &self,
        preset_name: &str,
        codex_api_base_url: &str,
    ) -> Option<String> {
        let fallback_base = codex_api_base_url.trim();
        let presets = self.api_preset_snapshot.read().ok();
        if let Some(preset) = presets.as_ref().and_then(|presets| {
            presets.iter().find(|preset| {
                let name = preset.name.trim();
                let base = preset.base_url.trim();
                (!name.is_empty() && name == preset_name.trim())
                    || (!base.is_empty() && base == fallback_base)
            })
        }) {
            // Only read for Zhipu upstreams so non-Zhipu presets are unaffected.
            if !crate::quota_reset_cache::base_url_is_zhipu_upstream(&preset.base_url) {
                return None;
            }
            if let Some(reset_at) = self.quota_reset_cache.get_for_preset(&preset.id) {
                return Some(reset_at);
            }
            return self.quota_reset_cache.get_for_base_url(&preset.base_url);
        }

        if !crate::quota_reset_cache::base_url_is_zhipu_upstream(fallback_base) {
            return None;
        }
        self.quota_reset_cache.get_for_base_url(fallback_base)
    }
}
