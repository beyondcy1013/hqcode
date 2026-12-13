//! 终端持久化状态加载与按键重建输入历史模块。
//!
//! 负责从 `.webclx-terminal-sessions.json` 恢复 `TerminalState`、执行旧版分组颜色
//! 与历史条目迁移，并将正在进行的终端按键缓冲为结构化对话历史。

use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
};

use terminal_core::*;
use tracing::warn;

use super::super::{
    StoredTerminalSession, TerminalInputHistoryCapture, TerminalInputHistoryEntry,
    TerminalOutputObservation, TerminalState,
    agent_session::{detect_current_session_rollout_path, parse_rollout_user_messages},
    default_terminal_user_name,
};
use super::{
    default_terminal_group_color, default_terminal_group_color_avoiding, is_terminal_continue_line,
    legacy_default_terminal_group_color, load_terminal_registry,
    normalize_stored_terminal_group_color, refresh_auto_session_names_locked, sorted_session_ids,
    stored_session_survives_process_restart,
};
use crate::runtime_paths;

pub(in crate::terminal) fn load_terminal_state(
    state_file: &Path,
    protected_session_ids: &HashSet<String>,
) -> (TerminalState, u64, bool) {
    let registry = match load_terminal_registry(state_file) {
        Ok(registry) => registry,
        Err(error) => {
            warn!(
                "load terminal session registry failed {}, fallback to empty state: {error}",
                state_file.display()
            );
            return (TerminalState::default(), default_next_ordinal(), false);
        }
    };

    let mut state = TerminalState::default();
    state.input_histories = registry
        .input_histories
        .into_iter()
        .map(|(session_id, entries)| {
            (
                session_id,
                TerminalInputHistoryCapture {
                    buffer: String::new(),
                    entries: clamp_input_history_entries(entries),
                    paste_active: false,
                },
            )
        })
        .collect();
    state.output_observations = registry.output_observations;
    state.input_history_cleared_at = registry.input_history_cleared_at;
    state.terminal_messages_cleared_at = registry.terminal_messages_cleared_at;
    state.compile_notifications_cleared_at = registry.compile_notifications_cleared_at;
    let mut next_ordinal = registry.next_ordinal.max(default_next_ordinal());
    let mut dirty = false;

    for mut session in registry.sessions {
        let normalized_user = runtime_paths::normalize_user_name(&session.user_name)
            .unwrap_or_else(|_| default_terminal_user_name());
        if session.user_name != normalized_user {
            session.user_name = normalized_user;
            dirty = true;
        }

        if session.name.trim().is_empty() {
            session.manually_renamed = false;
            dirty = true;
        }

        if session.created_at == 0 {
            session.created_at = session_sort_ordinal(&session.id);
            dirty = true;
        }

        if session.last_opened_at == 0 || session.last_opened_at < session.created_at {
            session.last_opened_at = session.created_at;
            dirty = true;
        }

        let normalized_title = normalize_session_title(&session.title).unwrap_or_default();
        if session.title != normalized_title {
            session.title = normalized_title;
            dirty = true;
        }

        if normalize_stored_terminal_group_color(&mut session) {
            dirty = true;
        }

        if !stored_session_survives_process_restart(&session.id)
            && !protected_session_ids.contains(&session.id)
        {
            dirty = true;
            continue;
        }

        next_ordinal = next_ordinal.max(next_ordinal_for_session(&session.id));
        state
            .sessions_by_path
            .entry(session.path.clone())
            .or_default()
            .push(session.id.clone());
        state.sessions_by_id.insert(session.id.clone(), session);
    }

    // Early builds derived all default colors from the same narrow RGB bands,
    // which made distinct groups look identical after a restart. Replace only
    // colors that still exactly match that legacy generated default; explicit
    // user colors are never rewritten.
    let mut legacy_default_tokens = HashSet::new();
    let mut group_members: HashMap<&str, Vec<&str>> = HashMap::new();
    for session in state.sessions_by_id.values() {
        if session.group_token.is_empty() {
            continue;
        }
        group_members
            .entry(session.group_token.as_str())
            .or_default()
            .push(session.group_color.as_str());
    }
    for (token, colors) in group_members {
        let legacy = legacy_default_terminal_group_color(token);
        if colors.len() > 1 && colors.iter().all(|color| *color == legacy) {
            legacy_default_tokens.insert(token.to_string());
        }
    }
    if !legacy_default_tokens.is_empty() {
        for session in state.sessions_by_id.values_mut() {
            if legacy_default_tokens.contains(session.group_token.as_str()) {
                session.group_color = default_terminal_group_color(&session.group_token);
            }
        }
        dirty = true;
    }

    // Deduplicate group colors within the same project. If multiple groups in the
    // same project share the exact same group_color (e.g. default #4f8cff),
    // assign subsequent groups distinct colors.
    let mut project_groups: HashMap<PathBuf, Vec<(String, String)>> = HashMap::new();
    let mut seen_tokens = HashSet::new();
    let mut all_used_colors: HashSet<String> = HashSet::new();

    let mut sorted_sessions: Vec<&StoredTerminalSession> = state.sessions_by_id.values().collect();
    sorted_sessions.sort_by(|a, b| {
        a.group_token
            .cmp(&b.group_token)
            .then_with(|| a.created_at.cmp(&b.created_at))
            .then_with(|| a.id.cmp(&b.id))
    });

    for session in &sorted_sessions {
        if session.group_token.is_empty() {
            continue;
        }
        if !session.group_color.is_empty() {
            all_used_colors.insert(session.group_color.to_lowercase());
        }
        if seen_tokens.insert(session.group_token.clone()) {
            project_groups
                .entry(session.path.clone())
                .or_default()
                .push((session.group_token.clone(), session.group_color.clone()));
        }
    }

    let mut reassign_tokens: HashMap<String, String> = HashMap::new();
    for (_path, groups) in project_groups {
        let mut used_in_project = HashSet::new();
        for (token, color) in groups {
            let color_lower = color.to_lowercase();
            if !color_lower.is_empty() && used_in_project.contains(&color_lower) {
                let new_color = default_terminal_group_color_avoiding(&token, &all_used_colors);
                all_used_colors.insert(new_color.to_lowercase());
                used_in_project.insert(new_color.to_lowercase());
                reassign_tokens.insert(token, new_color);
            } else if !color_lower.is_empty() {
                used_in_project.insert(color_lower);
            }
        }
    }
    if !reassign_tokens.is_empty() {
        for session in state.sessions_by_id.values_mut() {
            if let Some(new_color) = reassign_tokens.get(&session.group_token) {
                session.group_color = new_color.clone();
            }
        }
        dirty = true;
    }

    let before_history_count = state.input_histories.len();
    state
        .input_histories
        .retain(|session_id, _| state.sessions_by_id.contains_key(session_id));
    dirty |= state.input_histories.len() != before_history_count;
    let before_output_observation_count = state.output_observations.len();
    state
        .output_observations
        .retain(|session_id, _| state.sessions_by_id.contains_key(session_id));
    dirty |= state.output_observations.len() != before_output_observation_count;
    state.previous_terminal_names = state
        .sessions_by_id
        .values()
        .flat_map(|session| {
            session
                .previous_names
                .iter()
                .map(|previous_name| (previous_name.clone(), session.id.clone()))
        })
        .collect();

    dirty |= refresh_auto_session_names_locked(&mut state);

    (state, next_ordinal, dirty)
}

pub(super) fn collect_stored_sessions(state: &TerminalState) -> Vec<StoredTerminalSession> {
    let mut sessions = Vec::new();

    for session_id in sorted_session_ids(state) {
        if let Some(session) = state.sessions_by_id.get(&session_id) {
            sessions.push(session.clone());
        }
    }

    sessions
}

pub(super) fn collect_stored_input_histories(
    state: &TerminalState,
) -> HashMap<String, Vec<TerminalInputHistoryEntry>> {
    let mut histories = HashMap::new();

    for session_id in sorted_session_ids(state) {
        let Some(history) = state.input_histories.get(&session_id) else {
            continue;
        };
        if history.entries.is_empty() {
            continue;
        }
        histories.insert(session_id, history.entries.clone());
    }

    histories
}

pub(super) fn collect_stored_output_observations(
    state: &TerminalState,
) -> HashMap<String, TerminalOutputObservation> {
    state
        .output_observations
        .iter()
        .filter(|(session_id, _)| state.sessions_by_id.contains_key(*session_id))
        .map(|(session_id, observation)| (session_id.clone(), observation.clone()))
        .collect()
}

pub(in crate::terminal) fn clamp_input_history_entries(
    entries: Vec<TerminalInputHistoryEntry>,
) -> Vec<TerminalInputHistoryEntry> {
    // 对话史长度不设限额，完整保留全部历史条目
    entries
}

pub(in crate::terminal) fn filter_terminal_input_history_entries(
    mut entries: Vec<TerminalInputHistoryEntry>,
) -> Vec<TerminalInputHistoryEntry> {
    entries.retain(|entry| !is_terminal_continue_line(&entry.text));
    entries
}

/// 从 agent 真实 rollout 文件构建对话历史条目。
///
/// 返回 None 表示该终端不是 Codex/Claude agent 会话（或检测失败），
/// 调用方应回退到按键重建历史。
pub(super) fn rollout_history_entries(session_id: &str) -> Option<Vec<TerminalInputHistoryEntry>> {
    let path = detect_current_session_rollout_path(session_id)?;
    let messages = parse_rollout_user_messages(&path);
    if messages.is_empty() {
        return None;
    }

    let entries = messages
        .into_iter()
        .map(|(text, created_at)| TerminalInputHistoryEntry { text, created_at })
        .collect::<Vec<_>>();
    Some(clamp_input_history_entries(entries))
}

pub(super) fn record_session_input_locked(
    state: &mut TerminalState,
    session_id: &str,
    data: &str,
) -> bool {
    let history = state
        .input_histories
        .entry(session_id.to_string())
        .or_default();
    capture_terminal_input_history(history, data)
}

/// 记录终端输入到对话历史（rollout 不可用时的按键重建回退来源）。
///
/// 普通 Enter 仍按行提交；bracketed paste 块（一次粘贴 / 一次定时投递的
/// 多行消息）整体保持为一条历史，块内 `\r`/`\n` 归一为 `\n` 保留在文本中，
/// 避免一句话包含多个换行时被“对话史”识别成多段话。
pub(in crate::terminal) fn capture_terminal_input_history(
    history: &mut TerminalInputHistoryCapture,
    data: &str,
) -> bool {
    const PASTE_START: &[u8] = b"\x1b[200~";
    const PASTE_END: &[u8] = b"\x1b[201~";
    let bytes = data.as_bytes();
    let mut index = 0;
    let mut committed = false;

    while index < bytes.len() {
        if bytes[index] == 0x1b {
            if bytes[index..].starts_with(PASTE_START) {
                history.paste_active = true;
                index += PASTE_START.len();
                continue;
            }
            if bytes[index..].starts_with(PASTE_END) {
                history.paste_active = false;
                index += PASTE_END.len();
                continue;
            }
        }
        let byte = bytes[index];
        match byte {
            b'\r' | b'\n' => {
                if history.paste_active {
                    history.buffer.push('\n');
                    index += 1;
                    if byte == b'\r' && index < bytes.len() && bytes[index] == b'\n' {
                        index += 1;
                    }
                } else {
                    committed |= commit_terminal_input_history_line(history);
                    index += 1;
                    if byte == b'\r' && index < bytes.len() && bytes[index] == b'\n' {
                        index += 1;
                    }
                }
            }
            0x08 | 0x7f => {
                history.buffer.pop();
                index += 1;
            }
            0x1b => {
                index = skip_terminal_escape_sequence(bytes, index);
            }
            byte if byte < 0x20 => {
                index += 1;
            }
            _ => {
                let start = index;
                index += 1;
                while index < bytes.len() {
                    let b = bytes[index];
                    if b < 0x20 || b == 0x7f {
                        break;
                    }
                    index += 1;
                }
                if let Ok(chunk) = std::str::from_utf8(&bytes[start..index]) {
                    history.buffer.push_str(chunk);
                    trim_terminal_input_buffer(history);
                }
            }
        }
    }
    committed
}

fn skip_terminal_escape_sequence(bytes: &[u8], start: usize) -> usize {
    let mut index = start + 1;
    if index >= bytes.len() {
        return index;
    }

    match bytes[index] {
        b'[' => {
            index += 1;
            while index < bytes.len() {
                let byte = bytes[index];
                index += 1;
                if (0x40..=0x7e).contains(&byte) {
                    break;
                }
            }
            index
        }
        b']' => {
            index += 1;
            while index < bytes.len() {
                let byte = bytes[index];
                index += 1;
                if byte == 0x07 {
                    break;
                }
                if byte == 0x1b && index < bytes.len() && bytes[index] == b'\\' {
                    index += 1;
                    break;
                }
            }
            index
        }
        _ => (index + 1).min(bytes.len()),
    }
}

fn commit_terminal_input_history_line(history: &mut TerminalInputHistoryCapture) -> bool {
    let text = history.buffer.trim();
    let committed = !text.is_empty() && !is_terminal_continue_line(text);
    if committed {
        history.entries.push(TerminalInputHistoryEntry {
            text: text.to_string(),
            created_at: current_timestamp_millis(),
        });
    }
    history.buffer.clear();
    committed
}

fn trim_terminal_input_buffer(_history: &mut TerminalInputHistoryCapture) {
    // 对话史长度与输入缓冲区不设限额，输入完整保留不截断
}
