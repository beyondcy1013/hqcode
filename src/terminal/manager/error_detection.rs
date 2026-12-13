use std::{
    collections::hash_map::DefaultHasher,
    hash::{Hash, Hasher},
};

use super::super::tmux::capture_tmux_activity_pane_snapshot;

const NONFATAL_MCP_STARTUP_SUMMARY: &str = "mcp startup incomplete";

/// Codex 预设识别扫描的行数：完成行、Recap 收尾摘要、压缩完成行与底部信息行都落在 composer 上方，
/// 50 行足以覆盖长摘要与压缩标记，又不会读到更早的历史 turn。
pub(in crate::terminal) const TERMINAL_CODEX_PRESET_LINE_LIMIT: usize = 50;

#[derive(Clone)]
pub(in crate::terminal) struct TerminalErrorKeywordMatch {
    pub(in crate::terminal) keyword: String,
    pub(in crate::terminal) signature: String,
    pub(in crate::terminal) continue_sent: bool,
    pub(in crate::terminal) input_queued: bool,
    pub(in crate::terminal) auto_continue_at: Option<String>,
}

#[derive(Debug)]
struct TerminalErrorSignatureCandidate {
    order: usize,
    match_count: usize,
    keyword: String,
    context: String,
}

struct IndexedCompactText {
    text: String,
    line_indexes: Vec<usize>,
}

fn newer_terminal_error_candidate(
    current: Option<TerminalErrorSignatureCandidate>,
    candidate: TerminalErrorSignatureCandidate,
) -> Option<TerminalErrorSignatureCandidate> {
    match current {
        Some(existing) if existing.order > candidate.order => Some(existing),
        _ => Some(candidate),
    }
}

pub(in crate::terminal) fn terminal_error_keyword_match(
    session_id: &str,
    line_limit: u32,
    keywords: &[String],
    auto_continue_time_patterns: &[String],
    respect_manual_interrupt: bool,
) -> Option<TerminalErrorKeywordMatch> {
    let snapshot = capture_tmux_activity_pane_snapshot(session_id, line_limit).ok()?;
    terminal_error_keyword_match_from_snapshot(
        &snapshot,
        line_limit,
        keywords,
        auto_continue_time_patterns,
        respect_manual_interrupt,
    )
}

pub(in crate::terminal) fn terminal_error_keyword_match_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
    keywords: &[String],
    auto_continue_time_patterns: &[String],
    respect_manual_interrupt: bool,
) -> Option<TerminalErrorKeywordMatch> {
    let keywords = normalized_terminal_error_keywords(keywords);
    if keywords.is_empty() {
        return None;
    }
    if snapshot.is_empty() {
        return None;
    }

    let text = String::from_utf8_lossy(snapshot);
    // Automatic senders also call this matcher directly, bypassing the
    // activity list's working-first check. Reuse that same bounded status
    // window so stale errors or tool output cannot interrupt an active turn.
    if terminal_tail_has_working_status(&terminal_working_status_tail(&text, 10)) {
        return None;
    }
    let tail = terminal_tail_lines(&text, line_limit);
    if tail.is_empty() {
        return None;
    }
    terminal_error_keyword_match_from_tail(
        &tail,
        &keywords,
        auto_continue_time_patterns,
        respect_manual_interrupt,
    )
}

fn terminal_error_keyword_match_from_tail(
    tail: &str,
    keywords: &[String],
    auto_continue_time_patterns: &[String],
    respect_manual_interrupt: bool,
) -> Option<TerminalErrorKeywordMatch> {
    let match_tail = mask_terminal_non_error_lines(tail);
    let mut best_match: Option<TerminalErrorSignatureCandidate> = None;
    let compact_tail = indexed_compact_terminal_error_text(&match_tail);
    let compact_tail_lower = compact_tail.text.to_lowercase();
    let squashed_tail = indexed_squashed_terminal_error_text(&match_tail);
    let squashed_tail_lower = squashed_tail.text.to_lowercase();
    for keyword in keywords {
        let needle = keyword.to_lowercase();
        let squashed_needle = squash_terminal_error_text(keyword).to_lowercase();
        for (index, line) in match_tail.lines().enumerate() {
            let normalized_line = line.to_lowercase();
            let compact_line = normalize_terminal_error_text(line).to_lowercase();
            let squashed_line = squash_terminal_error_text(line).to_lowercase();
            let line_match_count = count_non_overlapping_matches(&normalized_line, &needle)
                + count_non_overlapping_matches(&compact_line, &needle)
                + count_non_overlapping_matches(&squashed_line, &squashed_needle);
            if line_match_count == 0 {
                continue;
            }
            // 普通对话正文、工具调用回显和用户消息里只是“提到”关键字，
            // 都不构成终端错误；只有真正的错误/状态行才能进入判定。
            if !terminal_error_line_qualifies(line, keyword) {
                continue;
            }
            best_match = newer_terminal_error_candidate(
                best_match,
                TerminalErrorSignatureCandidate {
                    order: index,
                    match_count: line_match_count,
                    keyword: keyword.clone(),
                    context: normalize_terminal_error_text(line),
                },
            );
        }

        if let Some(offset) = compact_tail_lower.rfind(&needle) {
            let compact_match_count = count_non_overlapping_matches(&compact_tail_lower, &needle);
            let order = compact_tail
                .line_indexes
                .get(offset)
                .copied()
                .unwrap_or_else(|| match_tail.lines().count());
            // 跨行匹配同样只认错误/状态行；换行只会把真正的错误行拆开。
            if terminal_error_line_at_qualifies(&match_tail, order, keyword) {
                best_match = newer_terminal_error_candidate(
                    best_match,
                    TerminalErrorSignatureCandidate {
                        order,
                        match_count: compact_match_count,
                        keyword: keyword.clone(),
                        context: compact_terminal_error_context(
                            &compact_tail.text,
                            offset,
                            needle.len(),
                        ),
                    },
                );
            }
        }

        if let Some(offset) = squashed_tail_lower.rfind(&squashed_needle) {
            let squashed_match_count =
                count_non_overlapping_matches(&squashed_tail_lower, &squashed_needle);
            let order = squashed_tail
                .line_indexes
                .get(offset)
                .copied()
                .unwrap_or_else(|| match_tail.lines().count());
            if terminal_error_line_at_qualifies(&match_tail, order, keyword) {
                best_match = newer_terminal_error_candidate(
                    best_match,
                    TerminalErrorSignatureCandidate {
                        order,
                        match_count: squashed_match_count,
                        keyword: keyword.clone(),
                        context: compact_terminal_error_context(
                            &squashed_tail.text,
                            offset,
                            squashed_needle.len(),
                        ),
                    },
                );
            }
        }
    }

    let best_match = best_match?;
    if terminal_nonfatal_mcp_startup_summary_order(tail)
        .is_some_and(|summary_order| summary_order >= best_match.order)
    {
        return None;
    }
    let auto_continue_at =
        terminal_error_auto_continue_time_from_tail(&match_tail, auto_continue_time_patterns);
    let mut hasher = DefaultHasher::new();
    best_match.keyword.hash(&mut hasher);
    best_match.order.hash(&mut hasher);
    best_match.match_count.hash(&mut hasher);
    best_match.context.hash(&mut hasher);
    let signature = format!("{:016x}", hasher.finish());
    if terminal_error_has_completion_after(tail, best_match.order)
        || (respect_manual_interrupt
            && terminal_error_has_manual_interruption_after(tail, best_match.order))
    {
        return None;
    }
    Some(TerminalErrorKeywordMatch {
        keyword: best_match.keyword,
        signature,
        continue_sent: terminal_error_has_continue_after(tail, best_match.order),
        input_queued: terminal_error_has_queued_input_after(tail, best_match.order),
        auto_continue_at,
    })
}

fn terminal_nonfatal_mcp_startup_summary_order(tail: &str) -> Option<usize> {
    tail.lines()
        .enumerate()
        .filter_map(|(index, line)| {
            normalize_terminal_error_text(line)
                .to_lowercase()
                .contains(NONFATAL_MCP_STARTUP_SUMMARY)
                .then_some(index)
        })
        .last()
}

#[cfg(test)]
pub(in crate::terminal) fn terminal_tail_error_keyword(
    tail: &str,
    keywords: &[String],
) -> Option<String> {
    terminal_tail_error_keyword_with_manual_interrupt_policy(tail, keywords, true)
}

#[cfg(test)]
pub(in crate::terminal) fn terminal_tail_error_keyword_with_manual_interrupt_policy(
    tail: &str,
    keywords: &[String],
    respect_manual_interrupt: bool,
) -> Option<String> {
    let keywords = normalized_terminal_error_keywords(keywords);
    terminal_error_keyword_match_from_tail(tail, &keywords, &[], respect_manual_interrupt)
        .map(|matched| matched.keyword)
}

pub(in crate::terminal) fn terminal_working_status_match_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_working_status_tail(&text, line_limit);
    terminal_tail_has_working_status(&tail)
}

pub(in crate::terminal) fn terminal_explicit_working_status_match_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_working_status_tail(&text, line_limit);
    terminal_tail_has_explicit_working_status(&tail)
}

fn terminal_working_status_tail(text: &str, line_limit: u32) -> String {
    let filtered = strip_trailing_queued_input_and_compact_composer(text);
    // 跳过仅用于视觉留白的空行，避免 Codex/AGY/Claude 面板内部的空行把底部的 Working 状态挤出窗口。
    let compact_non_empty = filtered
        .lines()
        .filter(|line| !line.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    terminal_tail_lines(&compact_non_empty, line_limit)
}

fn is_agy_thought_summary_line(line: &str) -> bool {
    let trimmed = line.trim();
    let Some(rest) = trimmed.strip_prefix('▸') else {
        return false;
    };
    rest.trim_start()
        .to_ascii_lowercase()
        .starts_with("thought for ")
}

fn is_agy_queued_arrow_line(line: &str) -> bool {
    line.trim_start().starts_with('▸') && !is_agy_thought_summary_line(line)
}

fn is_agy_queue_scan_hard_boundary(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    if is_terminal_horizontal_rule(trimmed)
        || is_terminal_queue_header_line(trimmed)
        || is_terminal_input_prompt_line(trimmed)
        || is_agy_thought_summary_line(trimmed)
        || line_is_codex_context_footer(trimmed)
        || line_is_completion_status(trimmed)
        || line_is_codex_working_status(trimmed)
        || line_is_claude_working_spinner(trimmed)
        || line_is_agy_tool_running(trimmed)
        || line_is_agy_task_status(trimmed)
        || line_has_braille_prefix(trimmed)
        || (line_is_agy_working_status(trimmed) && line_is_live_agy_working_indicator(trimmed))
    {
        return true;
    }
    matches!(
        trimmed.chars().next(),
        Some(
            '●' | '○'
                | '•'
                | '⏺'
                | '⎿'
                | '└'
                | '├'
                | '■'
                | '⚠'
                | '✔'
                | '✗'
                | '✖'
                | '✻'
                | '✶'
                | '✳'
                | '✢'
                | '✽'
                | '✹'
                | '✺'
                | '✷'
                | '✸'
                | '∴'
        )
    )
}

fn find_agy_queue_block_range(lines: &[&str], end_idx: usize) -> Option<(usize, usize)> {
    let mut cursor = end_idx;
    while lines[cursor].trim().is_empty() {
        cursor = cursor.checked_sub(1)?;
    }
    if is_agy_queue_scan_hard_boundary(lines[cursor]) {
        return None;
    }
    let queue_end = cursor;
    let mut first_arrow = is_agy_queued_arrow_line(lines[cursor]).then_some(cursor);
    let mut i = cursor;
    while i > 0 {
        i -= 1;
        let line = lines[i];
        if line.trim().is_empty() {
            let mut probe = i;
            while probe > 0 && lines[probe].trim().is_empty() {
                probe -= 1;
            }
            if lines[probe].trim().is_empty() || is_agy_queue_scan_hard_boundary(lines[probe]) {
                break;
            }
            let mut para_start = probe;
            while para_start > 0
                && !lines[para_start - 1].trim().is_empty()
                && !is_agy_queue_scan_hard_boundary(lines[para_start - 1])
            {
                para_start -= 1;
            }
            if is_agy_queued_arrow_line(lines[para_start]) {
                first_arrow = Some(para_start);
                i = para_start;
                continue;
            }
            if first_arrow.is_none() && lines[para_start].starts_with([' ', '\t']) {
                i = para_start;
                continue;
            }
            break;
        }
        if is_agy_queue_scan_hard_boundary(line) {
            break;
        }
        if is_agy_queued_arrow_line(line) {
            first_arrow = Some(i);
        }
    }
    first_arrow.map(|start| (start, queue_end))
}

fn find_codex_queue_block_range(lines: &[&str], end_idx: usize) -> Option<(usize, usize)> {
    let mut cursor = end_idx;
    while lines[cursor].trim().is_empty() {
        cursor = cursor.checked_sub(1)?;
    }
    let queue_end = cursor;
    let min_idx = queue_end.saturating_sub(200);
    let mut idx = cursor + 1;
    while idx > min_idx {
        idx -= 1;
        let trimmed = lines[idx].trim();
        if is_terminal_queue_header_line(trimmed) {
            return Some((idx, queue_end));
        }
        if is_terminal_horizontal_rule(trimmed)
            || is_terminal_input_prompt_line(trimmed)
            || line_is_codex_context_footer(trimmed)
            || line_is_completion_status(trimmed)
            || line_is_codex_working_status(trimmed)
            || line_is_claude_working_spinner(trimmed)
            || line_is_agy_tool_running(trimmed)
            || line_is_agy_task_status(trimmed)
            || line_has_braille_prefix(trimmed)
            || matches!(
                trimmed.chars().next(),
                Some(
                    '●' | '○'
                        | '■'
                        | '⚠'
                        | '✔'
                        | '✗'
                        | '✖'
                        | '✻'
                        | '✶'
                        | '✳'
                        | '✢'
                        | '✽'
                        | '✹'
                        | '✺'
                        | '✷'
                        | '✸'
                        | '∴'
                )
            )
        {
            return None;
        }
    }
    None
}

/// 剥离紧贴底部输入栏上方的未发送排队消息，并折叠多行草稿续行，
/// 让工作动画（如 `⣻ Running command...`）不会被排队消息顶出 `line_limit` 行窗口。
fn strip_trailing_queued_input_and_compact_composer(text: &str) -> String {
    let lines: Vec<&str> = text.trim_end().lines().collect();
    if lines.is_empty() {
        return String::new();
    }
    let mut keep = vec![true; lines.len()];
    let mut cursor = lines.len() - 1;
    while cursor > 0 && lines[cursor].trim().is_empty() {
        cursor -= 1;
    }

    let mut has_agy_queue_footer = false;
    let mut above_composer = Some(lines.len() - 1);

    if line_is_codex_context_footer(lines[cursor]) {
        let footer_idx = cursor;
        let min_probe = footer_idx.saturating_sub(40);
        let mut probe = footer_idx;
        let mut prompt_idx = None;
        while probe > min_probe {
            probe -= 1;
            let trimmed = lines[probe].trim();
            if trimmed.is_empty() || is_terminal_horizontal_rule(trimmed) {
                continue;
            }
            if is_terminal_input_prompt_line(trimmed) {
                prompt_idx = Some(probe);
                break;
            }
            if line_is_completion_status(trimmed)
                || line_is_codex_working_status(trimmed)
                || line_is_claude_working_spinner(trimmed)
                || line_is_agy_working_status(trimmed)
                || is_terminal_agent_transcript_line(trimmed)
                || is_terminal_queue_header_line(trimmed)
            {
                break;
            }
        }
        if let Some(prompt_idx) = prompt_idx {
            for idx in (prompt_idx + 1)..footer_idx {
                if !is_terminal_horizontal_rule(lines[idx]) {
                    keep[idx] = false;
                }
            }
            let mut above = prompt_idx;
            while above > 0 && lines[above - 1].trim().is_empty() {
                above -= 1;
            }
            if above > 0 && is_terminal_horizontal_rule(lines[above - 1]) {
                above -= 1;
            }
            above_composer = above.checked_sub(1);
        }
    } else {
        let mut footer_parts = Vec::new();
        let mut footer_lines_seen = 0usize;
        let mut probe = cursor;
        loop {
            let trimmed = lines[probe].trim();
            if trimmed.is_empty() {
                if probe == 0 {
                    break;
                }
                probe -= 1;
                continue;
            }
            if is_terminal_horizontal_rule(trimmed)
                || is_terminal_input_prompt_line(trimmed)
                || is_agy_queued_arrow_line(trimmed)
                || is_terminal_queue_header_line(trimmed)
                || line_is_completion_status(trimmed)
                || line_is_codex_working_status(trimmed)
                || line_is_claude_working_spinner(trimmed)
                || line_is_agy_working_status(trimmed)
            {
                break;
            }
            footer_parts.push(trimmed);
            footer_lines_seen += 1;
            if probe == 0 || footer_lines_seen >= 3 {
                probe = probe.saturating_sub(1);
                while probe > 0 && lines[probe].trim().is_empty() {
                    probe -= 1;
                }
                break;
            }
            probe -= 1;
        }
        if !footer_parts.is_empty() {
            footer_parts.reverse();
            let footer_compact = normalize_terminal_error_text(&footer_parts.join(" ")).to_lowercase();
            has_agy_queue_footer = footer_compact.contains("press up to edit queued messages");
        }

        if is_terminal_horizontal_rule(lines[probe]) {
            let lower_rule = probe;
            let min_upper = lower_rule.saturating_sub(40);
            let mut scan = lower_rule;
            let mut upper_rule = None;
            while scan > min_upper {
                scan -= 1;
                let trimmed = lines[scan].trim();
                if is_terminal_horizontal_rule(trimmed) {
                    upper_rule = Some(scan);
                    break;
                }
                if line_is_completion_status(trimmed)
                    || line_is_codex_working_status(trimmed)
                    || line_is_claude_working_spinner(trimmed)
                    || line_is_agy_working_status(trimmed)
                    || is_terminal_agent_transcript_line(trimmed)
                    || is_terminal_queue_header_line(trimmed)
                {
                    break;
                }
            }
            if let Some(upper_rule) = upper_rule
                && let Some(prompt_idx) = ((upper_rule + 1)..lower_rule)
                    .find(|&idx| !lines[idx].trim().is_empty())
                    .filter(|&idx| is_terminal_input_prompt_line(lines[idx]))
            {
                for item in &mut keep[(prompt_idx + 1)..lower_rule] {
                    *item = false;
                }
                above_composer = upper_rule.checked_sub(1);
            }
        }
    }

    if let Some(end_idx) = above_composer {
        if let Some((q_start, _)) = find_codex_queue_block_range(&lines, end_idx) {
            for item in &mut keep[q_start..=end_idx] {
                *item = false;
            }
        } else if let Some((q_start, q_end)) = find_agy_queue_block_range(&lines, end_idx) {
            let block_compact =
                normalize_terminal_error_text(&lines[q_start..=q_end].join(" ")).to_lowercase();
            if has_agy_queue_footer || block_compact.contains("alt+m to send immediately") {
                for item in &mut keep[q_start..=end_idx] {
                    *item = false;
                }
            }
        }
    }

    lines
        .iter()
        .enumerate()
        .filter(|&(idx, _)| keep[idx])
        .map(|(_, line)| *line)
        .collect::<Vec<_>>()
        .join("\n")
}

/// Both Codex and Claude replace their live status line with a compaction
/// progress line while the context is rewritten
/// (`Compacting context (9s • esc to interrupt)`, `✻ Compacting conversation…`).
/// The session selector may only claim "压缩中" while that line is really on
/// screen: `/compact` typed at a bare shell prompt or rejected by a busy agent
/// never starts a compaction.
pub(in crate::terminal) fn terminal_compacting_status_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let filtered = strip_trailing_queued_input_and_compact_composer(&text);
    let tail = terminal_tail_lines(&filtered, line_limit);
    terminal_tail_has_compacting_status(&tail)
}

pub(in crate::terminal) fn terminal_cline_idle_prompt_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_tail_lines(&text, line_limit);
    tail.lines().any(line_is_cline_idle_prompt)
}

#[cfg_attr(test, allow(dead_code))]
pub(in crate::terminal) fn terminal_tail_has_working_status(tail: &str) -> bool {
    terminal_tail_has_working_status_mode(tail, true)
}

fn terminal_tail_has_explicit_working_status(tail: &str) -> bool {
    terminal_tail_has_working_status_mode(tail, false)
}

fn terminal_tail_has_working_status_mode(tail: &str, include_submitted_prompt: bool) -> bool {
    let lines: Vec<&str> = tail.lines().collect();
    if codex_panel_is_followed_by_shell_prompt(&lines)
        || codex_update_exit_screen_is_followed_by_shell_prompt(&lines)
    {
        return false;
    }
    if include_submitted_prompt && tail_has_codex_queue_hint(&lines) {
        return true;
    }
    let filtered = strip_trailing_queued_input_and_compact_composer(tail);
    terminal_tail_has_working_status_filtered(&filtered, include_submitted_prompt)
}

fn terminal_tail_has_working_status_filtered(tail: &str, include_submitted_prompt: bool) -> bool {
    let clean_tail = strip_codex_composer_tail(tail);
    let lines: Vec<&str> = clean_tail.lines().collect();
    let agy_command_palette = agy_command_palette_is_open(&lines);
    // “✔ Worked for …” 与手动中断提示之后的内容属于新 turn 边界之前/之后的分界，
    // 不能再用老 spinner、引用文本或中断前已提交的 prompt 把已结束/已中断终端判回工作中。
    let last_completion = lines
        .iter()
        .rposition(|line| line_is_completion_status(line));
    let last_interruption = last_manual_interruption_line_index(&lines);
    let last_turn_boundary = match (last_completion, last_interruption) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let boundary_is_compact_only = last_turn_boundary.is_some_and(|boundary| {
        last_completion == Some(boundary) && line_is_compact_completion_status(lines[boundary])
    });
    for (index, line) in lines.iter().enumerate().rev() {
        if Some(index) == last_turn_boundary {
            return false;
        }
        let after_completion = last_turn_boundary.is_some_and(|boundary| index > boundary);
        if line_is_codex_working_status(line) {
            return true;
        }
        if line_is_cline_idle_prompt(line) {
            continue;
        }
        if line_is_claude_working_spinner(line) {
            if !after_completion
                || boundary_is_compact_only
                || line_carries_live_elapsed(line)
                || line_is_explicit_short_claude_spinner(line)
            {
                return true;
            }
            continue;
        }
        // AGY reuses its generation cancellation footer while the slash
        // command picker is open.  The picker is an idle composer state, not
        // an active model turn; only suppress that footer, keeping any real
        // spinner/tool row elsewhere in the same tail eligible.
        if line_is_agy_working_status(line)
            && !(agy_command_palette && line_is_agy_command_palette_cancel_footer(line))
        {
            if !after_completion
                || boundary_is_compact_only
                || line_is_live_agy_working_indicator(line)
                || line_is_unbulleted_agy_spinner(line)
            {
                return true;
            }
            continue;
        }
        // A failed turn can leave its submitted prompt and an older spinner in
        // the pane.  The failure row is the newest turn signal, so stop before
        // those older rows can turn the terminal back into `working` and mask
        // the configured error matcher. Live status rows above take precedence
        // because Codex may prefix capacity retries with an error-style glyph.
        if line_is_explicit_terminal_failure(line) {
            return false;
        }
        if include_submitted_prompt && line_is_submitted_user_prompt(line) {
            if !after_completion {
                return true;
            }
            // 完成行之后的 “› …” 若不是输入框草稿（带发送提示 ↵/⏎），
            // 说明已回车提交给智能体，无论后续是否已产生回复内容，都处于执行中。
            if !line_is_composer_draft(line) {
                return true;
            }
        }
    }
    false
}

fn line_is_explicit_short_claude_spinner(line: &str) -> bool {
    let trimmed = line.trim();
    let explicit_glyph = matches!(
        trimmed.chars().next(),
        Some('✻' | '✢' | '✶' | '✷' | '✸' | '✽' | '✺' | '✹' | '∴')
    );
    if !explicit_glyph {
        return false;
    }
    let body = strip_trailing_parenthetical(trimmed);
    let verb_area = body
        .trim_start_matches(|c: char| !c.is_alphanumeric())
        .trim();
    let word_count = verb_area.split_whitespace().count();
    (1..=4).contains(&word_count)
}

fn line_is_unbulleted_agy_spinner(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.starts_with(['•', '●', '-', '*', '▸']) && line_is_agy_working_status(trimmed)
}

fn line_is_agy_slash_composer(line: &str) -> bool {
    let trimmed = line.trim_start();
    let Some(rest) = trimmed.strip_prefix(['>', '❯', '›']) else {
        return false;
    };
    rest.trim_start().starts_with('/')
}

fn line_is_agy_command_palette_cancel_footer(line: &str) -> bool {
    line.trim()
        .to_ascii_lowercase()
        .starts_with("esc to cancel")
}

/// AGY's slash-command picker displays the same `esc to cancel · model`
/// footer used by a live generation.  Its navigation hint and slash composer
/// distinguish the picker from an actual running turn.
fn agy_command_palette_is_open(lines: &[&str]) -> bool {
    let Some(footer_idx) = lines
        .iter()
        .rposition(|line| line_is_agy_command_palette_cancel_footer(line))
    else {
        return false;
    };
    let Some(prompt_idx) = lines[..footer_idx]
        .iter()
        .rposition(|line| line_is_agy_slash_composer(line))
    else {
        return false;
    };

    lines[prompt_idx + 1..=footer_idx].iter().any(|line| {
        let normalized = normalize_terminal_error_text(line).to_ascii_lowercase();
        normalized.contains("navigate")
            && normalized.contains("enter")
            && normalized.contains("select")
            && normalized.contains("tab")
            && normalized.contains("complete")
    })
}

/// 状态行自带耗时或 esc 提示，说明它是当前活动行而不是历史记录。
fn line_carries_live_elapsed(line: &str) -> bool {
    let trimmed = line.trim();
    let normalized = trimmed.to_lowercase();
    if normalized.contains("esc to interrupt") || normalized.contains("esc to cancel") {
        return true;
    }
    trailing_parenthetical(trimmed).is_some_and(|detail| {
        detail
            .split(['•', '·'])
            .any(|part| looks_like_elapsed_duration(part.trim()))
    })
}

/// 输入框草稿行（右侧带 “↵ send / ⏎ send” 提示），不是已提交消息。
fn line_is_composer_draft(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.contains('↵') || trimmed.contains('⏎')
}

/// Codex（所有模型）都会在当前 turn 结束时于 composer 上方打印完成行，
/// 例如 `Worked for 48s • 11:44 PM`。部分 provider（GLM-5.3）运行期间不渲染
/// `Working (… • esc to interrupt)` 行，画面只剩流式消息 + composer，于是
/// working 判定为空，长工具调用期间被误判为空闲。预设：Codex 面板缺少该
/// 完成行时按“工作中”处理。
/// 但若输入框存在未提交草稿，或刚启动未发起 turn，绝不能误判为工作中。
pub(in crate::terminal) fn terminal_tail_is_codex_turn_in_progress(
    tail: &str,
    codex_agent: bool,
) -> bool {
    let lines: Vec<&str> = tail.lines().collect();
    // 非 Codex 的交互提示（如 AGY 的 `? for shortcuts`、Cline 的 `❯` 等）直接排斥 Codex 判定
    if tail_has_non_codex_idle_prompt(&lines) {
        return false;
    }
    let looks_like_codex =
        codex_agent || lines.iter().any(|line| line_is_codex_context_footer(line));
    if !looks_like_codex {
        return false;
    }
    // Codex leaves its last TUI frame in tmux after it exits. Once the real
    // shell prompt appears below that frame, the old context footer and any
    // startup confirmation rows are history, not evidence of a live turn.
    if codex_panel_is_followed_by_shell_prompt(&lines) {
        return false;
    }
    if tail_has_codex_queue_hint(&lines) {
        return true;
    }
    // 1. 如果当前输入框中存在未提交的草稿，说明用户正在打字/编辑草稿，处于空闲等待提交状态，绝非进行中的 turn
    if terminal_codex_composer_has_draft(tail) {
        return false;
    }
    // 2. 剥离底部 composer 区域，检查上方真实历史与输出
    let clean_tail = strip_codex_composer_tail(tail);
    let clean_lines: Vec<&str> = clean_tail
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect();
    if clean_lines.is_empty() {
        return false;
    }
    // 3. 如果包含启动横幅，且在启动横幅后没有任何用户提交的 prompt，说明刚启动未发起任务
    if text_contains_codex_startup_banner(clean_tail) {
        let has_submitted_prompt = clean_lines.iter().any(|l| line_is_submitted_user_prompt(l));
        if !has_submitted_prompt {
            return false;
        }
    }
    // 4. 检查是否有完成行（Worked for ... / Recap: ...）或手动中断行
    let last_completion = clean_lines
        .iter()
        .rposition(|line| line_is_completion_status(line));
    let last_interruption = last_manual_interruption_line_index(&clean_lines);
    let last_boundary = match (last_completion, last_interruption) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    if let Some(boundary_idx) = last_boundary {
        // 完成行、压缩完成行或手动中断行之后若已有新提交、working 状态或新的工具活动行，
        // 说明该次完成/压缩已被后续执行超越，当前仍在进行中。
        let lines_after = &clean_lines[boundary_idx + 1..];
        return lines_after.iter().any(|l| {
            line_is_submitted_user_prompt(l)
                || line_is_codex_working_status(l)
                || line_is_claude_working_spinner(l)
                || line_is_agy_working_status(l)
                || line_is_post_boundary_agent_activity(l)
        });
    }
    // 5. 没有完成行/中断行，且非纯启动横幅 -> 存在进行中的 turn（例如 GLM-5.3 流式输出或工具调用）
    true
}

fn tail_has_non_codex_idle_prompt(lines: &[&str]) -> bool {
    for line in lines.iter().rev().take(4) {
        let trimmed = line.trim();
        if trimmed.contains("? for shortcuts")
            && (trimmed.contains("auto ·")
                || trimmed.contains("Gemini")
                || trimmed.contains("Claude")
                || trimmed.contains("gpt-"))
        {
            return true;
        }
        if line_is_cline_idle_prompt(trimmed) {
            return true;
        }
    }
    false
}

pub(in crate::terminal) fn terminal_codex_turn_in_progress_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
    codex_agent: bool,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_tail_lines(&text, line_limit);
    terminal_tail_is_codex_turn_in_progress(&tail, codex_agent)
}

pub(in crate::terminal) fn terminal_codex_idle_prompt_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_tail_lines(&text, line_limit);
    terminal_tail_is_codex_idle_or_draft(&tail)
}

pub(in crate::terminal) fn terminal_tail_is_codex_idle_or_draft(tail: &str) -> bool {
    let lines: Vec<&str> = tail.lines().collect();
    if tail_has_non_codex_idle_prompt(&lines) {
        return false;
    }
    if !lines.iter().any(|l| line_is_codex_context_footer(l)) {
        return false;
    }
    if tail_has_codex_queue_hint(&lines) {
        return false;
    }
    if terminal_codex_composer_has_draft(tail) {
        return true;
    }
    let clean_tail = strip_codex_composer_tail(tail);
    let clean_lines: Vec<&str> = clean_tail
        .lines()
        .filter(|l| !l.trim().is_empty())
        .collect();
    if text_contains_codex_startup_banner(clean_tail) {
        let has_submitted_prompt = clean_lines.iter().any(|l| line_is_submitted_user_prompt(l));
        if !has_submitted_prompt {
            return true;
        }
    }
    if let Some(interruption_idx) = last_manual_interruption_line_index(&clean_lines) {
        let has_later_turn_activity = clean_lines[interruption_idx + 1..].iter().any(|l| {
            line_is_submitted_user_prompt(l)
                || line_is_codex_working_status(l)
                || line_is_compacting_status(l)
                || line_is_completion_status(l)
        });
        if !has_later_turn_activity {
            return true;
        }
    }
    false
}

fn is_particle(ch: char) -> bool {
    matches!(ch, '⠁' | '⠂' | '⠄' | '⠈' | '⠐' | '⠠' | '⡀' | '⢀')
}

pub(in crate::terminal) fn terminal_codex_composer_has_draft(tail: &str) -> bool {
    let lines: Vec<&str> = tail.lines().collect();
    let Some(footer_idx) = lines.iter().rposition(|l| line_is_codex_context_footer(l)) else {
        return false;
    };
    if footer_idx == 0 {
        return false;
    }
    let mut prompt_idx = footer_idx - 1;
    while prompt_idx > 0 && lines[prompt_idx].trim().is_empty() {
        prompt_idx -= 1;
    }
    while prompt_idx > 0 && codex_composer_prompt_body(lines[prompt_idx]).is_none() {
        prompt_idx -= 1;
    }
    let Some(body) = codex_composer_prompt_body(lines[prompt_idx]) else {
        return false;
    };
    // `»` is the queue-mode composer (messages are waiting for the next tool
    // call). Its text may come from automation, so it proves neither that the
    // user is typing nor that the turn ended; only the plain `›` composer does.
    if lines[prompt_idx].trim_start().starts_with('»') {
        return false;
    }
    let clean: String = body.chars().filter(|c| !is_particle(*c)).collect();
    let clean = clean.trim();
    if clean == "Ask Codex to do anything" {
        return false;
    }
    if !clean.is_empty() {
        return true;
    }
    lines[prompt_idx + 1..footer_idx].iter().any(|line| {
        let continuation: String = line.chars().filter(|c| !is_particle(*c)).collect();
        !continuation.trim().is_empty()
    })
}

/// The Codex composer starts with `›`, or with `»` while queued messages are
/// waiting for the next tool call. Returns the text after the prompt glyph.
fn codex_composer_prompt_body(line: &str) -> Option<&str> {
    let trimmed = line.trim_start();
    trimmed
        .strip_prefix('›')
        .or_else(|| trimmed.strip_prefix('»'))
        .map(str::trim)
}

fn text_contains_codex_startup_banner(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains(">_ openai codex") || lower.contains("openai codex (v")
}

/// Codex 在完成后打印的收尾摘要：`↳ Recap: …` 及收尾段落 `Next: …`。它出现在 `Worked for` 之后，
/// 长摘要会把 Worked 行挤出窗口，因此 Recap 开头与 Next 收尾均视为 turn 结束。
fn line_is_codex_recap_summary(line: &str) -> bool {
    let trimmed = line.trim();
    let clean = trimmed
        .trim_start_matches(|c: char| !c.is_alphanumeric() && c != '↳')
        .trim_start();
    trimmed.starts_with("↳ Recap:")
        || trimmed.starts_with("↳ Recap：")
        || clean.to_lowercase().starts_with("recap:")
        || clean.to_lowercase().starts_with("recap：")
        // CodeBuddy 活动 spinner 下的 `└ Next:` 是下一步提示，不是 Codex 完成摘要。
        || (!trimmed.starts_with('└') && clean.starts_with("Next:"))
        || (!trimmed.starts_with('└') && clean.starts_with("Next："))
}

/// Codex renders completed sub-agent work as a bullet item such as
/// `• Completed /root/independent_review`. This is a historical result,
/// not evidence that a newer turn is running. Keep it out of the generic
/// bullet-activity fallback while leaving real `• Ran`/`• Explored` items live.
fn line_is_codex_completed_agent_item(line: &str) -> bool {
    let trimmed = line.trim_start();
    let Some(rest) = trimmed
        .strip_prefix('•')
        .or_else(|| trimmed.strip_prefix('●'))
        .or_else(|| trimmed.strip_prefix('⏺'))
    else {
        return false;
    };
    let rest = rest.trim_start();
    let Some(target) = rest.strip_prefix("Completed") else {
        return false;
    };
    let target = target.trim_start();
    target.starts_with('`') && target.ends_with('`') && target.len() > 2
}

#[allow(dead_code)]
fn line_is_codex_worked_for_status(line: &str) -> bool {
    let trimmed = line
        .trim()
        .trim_start_matches(|c: char| !c.is_alphanumeric());
    let Some(rest) = trimmed.strip_prefix("Worked for ") else {
        return false;
    };
    rest.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// Codex 的底部信息行：`GLM-5.3 xhigh · Context 4% used · Standard`。
/// 其他 agent 的上下文提示是 `Context left until auto-compact`，不含 `% used`。
fn line_is_codex_context_footer(line: &str) -> bool {
    let normalized = line.trim().to_lowercase();
    (normalized.contains(" · context ") || normalized.contains("  context "))
        && normalized.contains("% used")
}

fn codex_panel_is_followed_by_shell_prompt(lines: &[&str]) -> bool {
    let Some(footer_idx) = lines
        .iter()
        .rposition(|line| line_is_codex_context_footer(line))
    else {
        return false;
    };
    let Some(shell_idx) = lines[footer_idx + 1..]
        .iter()
        .rposition(|line| line_is_shell_prompt(line))
        .map(|offset| footer_idx + 1 + offset)
    else {
        return false;
    };

    // A later Codex frame means the shell prompt belonged to an earlier exit
    // and the user has already launched another turn in the same pane.
    !lines[shell_idx + 1..].iter().any(|line| {
        text_contains_codex_startup_banner(line)
            || line_is_codex_context_footer(line)
            || line_is_codex_working_status(line)
    })
}

/// Codex can exit from its self-update screen before rendering a normal
/// context footer. The numbered update choices are not a submitted turn once
/// the pane has returned to the real shell prompt.
fn codex_update_exit_screen_is_followed_by_shell_prompt(lines: &[&str]) -> bool {
    let Some(shell_idx) = lines.iter().rposition(|line| line_is_shell_prompt(line)) else {
        return false;
    };
    if lines[shell_idx + 1..]
        .iter()
        .any(|line| !line.trim().is_empty())
    {
        return false;
    }

    let Some(update_idx) = lines[..shell_idx].iter().rposition(|line| {
        let normalized = line.trim().to_ascii_lowercase();
        normalized.contains("update available")
            || normalized.contains("updating codex via")
            || normalized.contains("update ran successfully")
            || normalized.contains("please restart codex")
    }) else {
        return false;
    };

    // A later live Codex frame means the shell-shaped line was transcript
    // output rather than the boundary after an exited update screen.
    !lines[update_idx + 1..shell_idx].iter().any(|line| {
        line_is_codex_working_status(line)
            || line_is_codex_context_footer(line)
            || text_contains_codex_startup_banner(line)
    })
}

fn line_is_shell_prompt(line: &str) -> bool {
    let trimmed = line.trim_start();
    if trimmed.is_empty() {
        return false;
    }

    // Default webClx login shells render `[user@host cwd]# command` (or `$`
    // for an unprivileged user). Require the closing bracket before the prompt
    // marker so ordinary transcript text containing `# ` does not match.
    if trimmed.starts_with('[')
        && let Some(close_idx) = trimmed.find(']')
    {
        let suffix = &trimmed[close_idx + 1..];
        if suffix == "#" || suffix == "$" || suffix.starts_with("# ") || suffix.starts_with("$ ") {
            return true;
        }
    }

    // Common non-bracketed Unix and PowerShell prompts. These are considered
    // only below a Codex footer by the caller, where a shell prompt is a firm
    // boundary between the stale TUI frame and current terminal state.
    if trimmed.starts_with("PS ") && trimmed.contains("> ") {
        return true;
    }
    ["# ", "$ "]
        .iter()
        .filter_map(|marker| trimmed.rsplit_once(marker).map(|(prompt, _)| prompt))
        .any(|prompt| prompt.contains('@') && (prompt.contains(':') || prompt.ends_with(']')))
}

fn line_is_codex_working_status(line: &str) -> bool {
    let Some(head) = codex_working_status_head(line) else {
        return false;
    };
    if is_terminal_queued_input_line(line) {
        return false;
    }
    trailing_parenthetical(&head.to_ascii_lowercase()).is_some_and(|detail| {
        detail
            .split(['•', '·'])
            .any(|part| looks_like_elapsed_duration(part.trim()))
    })
}

/// Newer Codex builds append background-terminal hints after the elapsed
/// parenthesis of a live status line, for example
/// `Working (12s • esc to interrupt) · 1 background terminal running · /ps to view · /stop to close`,
/// so the line no longer ends with `esc to interrupt)`. A narrow pane wraps the
/// status line anywhere, so a prefix of that suffix cut at the pane edge is
/// accepted too. Any other trailing text means the line is transcript output
/// quoting a status rather than the status itself.
fn codex_working_status_head(line: &str) -> Option<&str> {
    const MARKER: &str = "esc to interrupt)";
    let trimmed = line.trim();
    let index = trimmed.to_ascii_lowercase().rfind(MARKER)?;
    let head = &trimmed[..index + MARKER.len()];
    is_codex_status_hint_suffix(&trimmed[index + MARKER.len()..]).then_some(head)
}

fn is_codex_status_hint_suffix(suffix: &str) -> bool {
    let trimmed = suffix.trim();
    if trimmed.is_empty() {
        return true;
    }
    let Some(body) = trimmed.strip_prefix(['·', '•']) else {
        return false;
    };
    let body = body.split_whitespace().collect::<Vec<_>>().join(" ");
    if body.is_empty() {
        return true;
    }
    let digit_count = body.bytes().take_while(u8::is_ascii_digit).count();
    let (count, hints) = body.split_at(digit_count);
    // The hint starts with a plain count; anything else is transcript text.
    if count.parse::<u32>().is_err() {
        return false;
    }
    let hints = hints.trim_start();
    [
        "background terminal running",
        "background terminals running",
    ]
    .iter()
    .any(|running| format!("{running} · /ps to view · /stop to close").starts_with(hints))
}

/// While a task runs and the composer holds text, Codex shows a queue hint on
/// the footer row under the context line, for example `tab to queue message`.
/// The hint exists only during a running task, so it proves the turn is active
/// even when the status line is mid-redraw and the composer text would
/// otherwise pass for an idle draft.
fn tail_has_codex_queue_hint(lines: &[&str]) -> bool {
    let Some(footer_idx) = lines
        .iter()
        .rposition(|line| line_is_codex_context_footer(line))
    else {
        return false;
    };
    lines[footer_idx + 1..]
        .iter()
        .any(|line| line_is_codex_queue_hint(line))
}

fn line_is_codex_queue_hint(line: &str) -> bool {
    let normalized = line.trim_start().to_ascii_lowercase();
    let Some((key, rest)) = normalized.split_once(" to queue message") else {
        return false;
    };
    // The hint starts the row (`tab to queue message`); warnings may follow it
    // right-aligned. A transcript line merely mentioning the hint does not.
    !key.is_empty()
        && !key.contains(char::is_whitespace)
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
}

#[cfg_attr(test, allow(dead_code))]
/// 压缩中只在“贴底”的位置才算实时状态：压缩行一旦被后续输出顶上去，
/// 说明压缩已经结束、终端早已继续工作，不能再显示压缩中。
const TERMINAL_COMPACTING_TAIL_ROWS: usize = 6;

pub(in crate::terminal) fn terminal_tail_has_compacting_status(tail: &str) -> bool {
    let rows: Vec<&str> = tail
        .lines()
        .map(str::trim_end)
        .filter(|line| !line.trim().is_empty())
        .collect();
    let agy_command_palette = agy_command_palette_is_open(&rows);
    for (offset, line) in rows.iter().rev().enumerate() {
        if offset >= TERMINAL_COMPACTING_TAIL_ROWS {
            return false;
        }
        if agy_command_palette && line_is_agy_command_palette_cancel_footer(line) {
            continue;
        }
        if line_is_compact_completion_status(line) {
            return false;
        }
        if line_is_compacting_status(line) {
            return true;
        }
        // A newer turn marker means the pane already moved past a finished
        // compaction; an older progress line further up is not live state.
        if line_is_newer_turn_status(line) {
            return false;
        }
    }
    false
}

fn line_is_compacting_status(line: &str) -> bool {
    let trimmed = line.trim();
    let normalized = trimmed.to_lowercase();
    let has_marker = [
        "compacting context",
        "compacting conversation",
        "compacting history",
        "正在压缩",
        "压缩上下文",
    ]
    .iter()
    .any(|marker| normalized.contains(marker));
    if !has_marker {
        return false;
    }
    // 只认真实状态行：带 esc 提示、带耗时括号、带 spinner 前缀，或本身就很短。
    // 聊天记录里复述“正在压缩中”等长句、引用块不算压缩进行中。
    let short_status_row =
        trimmed.chars().count() <= 32 && !trimmed.starts_with(['-', '>', '│', '|', '›', '•']);
    normalized.contains("esc to interrupt")
        || normalized.contains("esc to cancel")
        || trailing_parenthetical(trimmed).is_some_and(|detail| {
            detail
                .split(['•', '·'])
                .any(|part| looks_like_elapsed_duration(part.trim()))
        })
        || line_has_claude_status_prefix(trimmed)
        || short_status_row
}

fn line_is_compact_completion_status(line: &str) -> bool {
    let normalized = line.trim().to_lowercase();
    [
        "context compacted",
        "conversation compacted",
        "compacted conversation",
        "上下文已压缩",
        "上下文压缩完成",
    ]
    .iter()
    .any(|marker| normalized.contains(marker))
}

/// 从 Codex/GLM 页脚 `GPT-6.2-Astra xhigh · Context 91% used · Standard`
/// 或 AGY 状态栏 `AGY | Gemini 4 Neon (Medium) | ctx 42.6% (426k/1M)`
/// 提取归一化模型关键词（如 `gpt-6-2-astra`、`gemini-4-neon`），用于按模型覆盖阈值。
pub(in crate::terminal) fn terminal_snapshot_compact_model_key(
    snapshot: &[u8],
    line_limit: u32,
) -> Option<String> {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_tail_lines(&text, line_limit);
    tail.lines().rev().find_map(|line| {
        if line_is_codex_context_footer(line) {
            let segment = line.split('·').next()?.trim();
            return normalize_compact_model_segment(segment);
        }
        if line_is_agy_status_line(line) {
            let mut parts = trim_agy_status_prefix(line).split('|');
            let _prefix = parts.next()?;
            let model_segment = parts.next()?.trim();
            let _ctx_segment = parts.next()?;
            return normalize_compact_model_segment(model_segment);
        }
        None
    })
}

fn normalize_compact_model_segment(segment: &str) -> Option<String> {
    let mut clean_segment = segment.trim();
    if let Some(inner) = trailing_parenthetical(clean_segment)
        && !inner.is_empty()
        && inner.split_whitespace().all(is_model_effort_token)
    {
        clean_segment = strip_trailing_parenthetical(clean_segment);
    }
    let mut words: Vec<&str> = clean_segment.split_whitespace().collect();
    while words.len() > 1 && words.last().is_some_and(|word| is_model_effort_token(word)) {
        words.pop();
    }
    let model = words.join(" ");
    (!model.is_empty()).then(|| crate::terminal::normalize_auto_compact_model_key(&model))
}

fn trim_agy_status_prefix(line: &str) -> &str {
    line.trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '│' | '┃' | '║'))
}

fn line_is_agy_status_line(line: &str) -> bool {
    let normalized = trim_agy_status_prefix(line).to_lowercase();
    normalized.starts_with("agy |") && normalized.contains("| ctx ")
}

fn is_model_effort_token(token: &str) -> bool {
    matches!(
        token.to_ascii_lowercase().as_str(),
        "xhigh" | "high" | "medium" | "low" | "minimal" | "max" | "standard" | "fast" | "none"
    )
}

/// 从 pane 底部读取“已用上下文百分比”。
///
/// 支持 Codex/GLM 的 `· Context 51% used ·`、Claude 的
/// `Context left until auto-compact: 23%`（后者换算成已用 77%）、
/// AGY 状态栏 `AGY | ... | ctx 42.6% (...)` 以及 AGY 提示符分隔线 `ctx 420k/1M`。
pub(in crate::terminal) fn terminal_snapshot_context_percent_used(
    snapshot: &[u8],
    line_limit: u32,
) -> Option<u32> {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_tail_lines(&text, line_limit);
    tail.lines().rev().find_map(|line| {
        let lower = line.to_lowercase();
        context_percent_used_in(&lower)
            .or_else(|| context_percent_left_in(&lower))
            .or_else(|| agy_status_line_context_percent_used_in(&lower))
            .or_else(|| agy_divider_context_percent_used_in(&lower))
    })
}

fn agy_status_line_context_percent_used_in(line: &str) -> Option<u32> {
    let trimmed = trim_agy_status_prefix(line);
    if !trimmed.starts_with("agy |") {
        return None;
    }
    let (_, rest) = trimmed.split_once("| ctx ")?;
    let token = rest.split_whitespace().next()?;
    let value = token.strip_suffix('%')?.parse::<f64>().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    Some(value.round().clamp(0.0, 100.0) as u32)
}

fn agy_divider_context_percent_used_in(line: &str) -> Option<u32> {
    let trimmed = line.trim();
    let has_divider_run =
        trimmed.contains("──") || trimmed.contains("━━") || trimmed.contains("══");
    let is_short_standalone = trimmed.starts_with("ctx ")
        && trimmed.chars().count() <= 40
        && !trimmed.contains(['。', ',', ';', '，', '；']);
    if !has_divider_run && !is_short_standalone {
        return None;
    }
    let idx = trimmed.find("ctx ")?;
    if idx > 0 {
        let prev = trimmed[..idx].chars().next_back()?;
        if !prev.is_whitespace() && !matches!(prev, '─' | '━' | '═' | '│' | '┃' | '║' | '|') {
            return None;
        }
    }
    let after = trimmed[idx + "ctx ".len()..].trim_start();
    let ratio_token = after
        .split_whitespace()
        .next()?
        .trim_end_matches(|c: char| matches!(c, '─' | '━' | '═' | '│' | '┃' | '║' | '|'));
    let (used_raw, total_raw) = ratio_token.split_once('/')?;
    let used = parse_compact_token_count(used_raw)?;
    let total = parse_compact_token_count(total_raw)?;
    if total <= 0.0 {
        return None;
    }
    Some(((used / total) * 100.0).round().clamp(0.0, 100.0) as u32)
}

fn parse_compact_token_count(raw: &str) -> Option<f64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (num_str, multiplier) = if let Some(prefix) = trimmed.strip_suffix('k') {
        (prefix, 1_000.0)
    } else if let Some(prefix) = trimmed.strip_suffix('m') {
        (prefix, 1_000_000.0)
    } else {
        (trimmed, 1.0)
    };
    let value = num_str.parse::<f64>().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    Some(value * multiplier)
}

fn context_percent_used_in(line: &str) -> Option<u32> {
    // 只认 Codex/GLM 的页脚片段 "· Context 51% used ·"，
    // 避免聊天记录里提到 "Context 51% used" 时误判当前占用。
    if !line.contains("· context ") {
        return None;
    }
    let tokens: Vec<&str> = line
        .split(|c: char| c.is_whitespace() || c == '·' || c == ',' || c == '|')
        .filter(|token| !token.is_empty())
        .collect();
    for window in tokens.windows(2) {
        if !window[1].starts_with("used") {
            continue;
        }
        let Some(value) = window[0].strip_suffix('%') else {
            continue;
        };
        if let Ok(percent) = value.parse::<u32>() {
            return Some(percent.min(100));
        }
    }
    None
}

fn context_percent_left_in(line: &str) -> Option<u32> {
    let marker = "left until auto-compact";
    if !line.contains(marker) {
        return None;
    }
    let (_, rest) = line.split_once(':')?;
    let value = rest.trim().trim_end_matches('%').trim();
    value
        .parse::<u32>()
        .ok()
        .map(|left| 100u32.saturating_sub(left.min(100)))
}

/// 最近输出里是否仍以压缩完成收尾（`Context compacted` 等），按先后顺序裁决：
/// 若 `Context compacted` 之后已经出现新工作状态、新压缩、新提交指令、新工具活动
/// 或另一轮完成行，说明终端已经进入后续轮次，不能仅因还留在指定行窗口内就继续视为刚压缩过。
pub(in crate::terminal) fn terminal_snapshot_has_compact_completion(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let filtered = strip_trailing_queued_input_and_compact_composer(&text);
    let tail = terminal_tail_lines(&filtered, line_limit);
    let clean_tail = strip_codex_composer_tail(&tail);
    let lines: Vec<&str> = clean_tail.lines().collect();
    let agy_command_palette = agy_command_palette_is_open(&lines);
    let mut saw_compact_turn_completion = false;
    for line in lines.iter().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if agy_command_palette && line_is_agy_command_palette_cancel_footer(line) {
            continue;
        }
        if line_is_compact_completion_status(line) {
            return true;
        }
        if line_is_compacting_status(line)
            || line_is_codex_working_status(line)
            || line_is_claude_working_spinner(line)
            || line_is_agy_working_status(line)
            || line_is_live_agy_working_indicator(line)
            || text_has_manual_interruption(line)
            || (line_is_submitted_user_prompt(line) && !line_is_composer_draft(line))
            || line_is_post_boundary_agent_activity(line)
        {
            return false;
        }
        if line_is_turn_elapsed_completion_status(line) {
            if saw_compact_turn_completion {
                return false;
            }
            saw_compact_turn_completion = true;
        }
    }
    false
}

fn line_is_newer_turn_status(line: &str) -> bool {
    line_is_codex_working_status(line)
        || line_is_completion_status(line)
        || line_is_agy_working_status(line)
        || line_is_claude_working_spinner(line)
}

/// Cline's Plan/Act placeholders end in nouns that also end in ing.
/// Exclude only the prompt line; a real working indicator elsewhere still wins.
fn line_is_cline_idle_prompt(line: &str) -> bool {
    let normalized = line.trim();
    normalized.starts_with('❯')
        && (normalized.contains("Plan something") || normalized.contains("Ask anything"))
}

/// Detects Claude Code's active status line (the spinner shown while the agent is
/// still working). Claude renders a spinner glyph plus a gerund verb terminated
/// by an ellipsis, e.g. `✻ Thinking…`, `✻ Acquiring optimized context…` or
/// `✻ Tallying tokens…`. Without this, such sessions were misclassified as idle
/// because the working check only knew Codex's `working (… • esc to interrupt)`.
fn line_is_claude_working_spinner(line: &str) -> bool {
    let trimmed = line.trim();
    if !line_has_claude_status_prefix(trimmed) {
        return false;
    }

    if line_is_claude_dynamic_status(trimmed) {
        return true;
    }

    // Require the spinner prefix too: ordinary prose and input placeholders
    // can also contain a word ending in ing followed by an ellipsis.
    if trimmed.contains('…') && line_contains_gerund(trimmed) {
        return true;
    }

    // Fall back to the ASCII "..." form, but only when a gerund sits directly
    // before the trailing ellipsis (e.g. `✻ Thinking...`). Anchoring on the
    // suffix avoids matching build output such as `working... 82% context left`.
    let stripped = strip_trailing_parenthetical(trimmed);
    if let Some(rest) = stripped.strip_suffix("...")
        && rest.split_whitespace().last().is_some_and(is_gerund_token)
    {
        return true;
    }

    false
}

fn line_is_claude_dynamic_status(line: &str) -> bool {
    let trimmed = strip_trailing_parenthetical(line);
    if !trimmed.ends_with('…') && !trimmed.ends_with("...") {
        return false;
    }
    if !line_has_claude_status_prefix(trimmed) {
        return false;
    }
    let Some(parenthetical) = trailing_parenthetical(line) else {
        return false;
    };
    // CodeBuddy's custom progress labels keep an elapsed timer even before
    // tokens arrive, including while a tool is producing no output.
    text_contains_elapsed_duration(parenthetical)
}

fn line_has_claude_status_prefix(line: &str) -> bool {
    matches!(
        line.chars().next(),
        Some('✻' | '●' | '·' | '✢' | '✶' | '✷' | '✸' | '✽' | '✺' | '✹' | '∴')
    )
}

fn line_has_braille_prefix(trimmed: &str) -> bool {
    trimmed
        .chars()
        .next()
        .is_some_and(|c| ('\u{2800}'..='\u{28ff}').contains(&c))
}

fn line_is_live_agy_working_indicator(line: &str) -> bool {
    let trimmed = line.trim();
    line_has_braille_prefix(trimmed)
        || line_is_agy_tool_running(trimmed)
        || line_is_agy_task_status(trimmed)
        || line_carries_live_elapsed(trimmed)
        || trim_terminal_status_line_prefix(trimmed)
            .eq_ignore_ascii_case("press esc to interrupt generation.")
}

fn line_is_agy_working_status(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.starts_with(['>', '❯', '›']) {
        return false;
    }
    if line_is_agy_tool_running(trimmed) || line_is_agy_task_status(trimmed) {
        return true;
    }
    let normalized = trim_terminal_status_line_prefix(trimmed).to_lowercase();
    if normalized == "esc to cancel" || normalized == "press esc to interrupt generation." {
        return true;
    }
    let has_braille_prefix = line_has_braille_prefix(trimmed);
    // Native AGY puts the selected model on the same footer row. It may
    // also render a braille progress row with the cancellation hint inline.
    if normalized
        .strip_prefix("esc to cancel")
        .is_some_and(|model| {
            let model = model.trim_start();
            ["claude ", "gemini ", "gpt", "auto "]
                .iter()
                .any(|prefix| model.starts_with(prefix))
                || model.contains(" · ")
        })
        || (has_braille_prefix && normalized.ends_with("esc to cancel"))
    {
        return true;
    }

    if has_braille_prefix
        && let Some(body) = strip_trailing_elapsed_duration(&normalized)
        && !line_is_completion_status(body)
        && (body.ends_with("...")
            || body.ends_with('…')
            || line_contains_gerund(body))
    {
        return true;
    }

    let status = strip_trailing_parenthetical(&normalized);
    let Some(verb) = status
        .strip_suffix("...")
        .or_else(|| status.strip_suffix('…'))
    else {
        return false;
    };
    let verb_matches = matches!(
        verb,
        "thinking"
            | "working"
            | "generating"
            | "running"
            | "running command"
            | "executing"
            | "waiting"
            | "planning"
    ) || (has_braille_prefix && line_contains_gerund(verb));
    if !verb_matches {
        return false;
    }
    trailing_parenthetical(&normalized).is_none_or(|detail| {
        text_contains_elapsed_duration(detail)
            || detail.contains("esc to cancel")
            || detail.contains("ctrl+o")
    })
}

fn line_is_agy_tool_running(trimmed: &str) -> bool {
    let normalized = trim_terminal_status_line_prefix(trimmed).to_lowercase();
    if !normalized.starts_with("running (") && !normalized.starts_with("running(") {
        return false;
    }
    line_has_claude_status_prefix(trimmed)
        || line_has_braille_prefix(trimmed)
        || trimmed.contains("(ctrl+o to expand)")
        || trimmed.contains("(ctrl+o to collapse)")
}

fn line_is_agy_task_status(trimmed: &str) -> bool {
    let lower = trimmed.to_lowercase();
    let Some(last_word) = lower.split_whitespace().last() else {
        return false;
    };
    if !matches!(last_word, "running" | "executing" | "generating" | "thinking" | "working") {
        return false;
    }
    if !line_contains_bracketed_time(trimmed) {
        return false;
    }
    line_has_claude_status_prefix(trimmed) || trimmed.starts_with('[')
}

fn line_contains_bracketed_time(text: &str) -> bool {
    let mut rest = text;
    while let Some(open) = rest.find('[') {
        let after_open = &rest[open + 1..];
        if let Some(close) = after_open.find(']') {
            let inside = &after_open[..close];
            if looks_like_clock_timestamp(inside) || looks_like_elapsed_duration(inside) {
                return true;
            }
            rest = &after_open[close + 1..];
        } else {
            break;
        }
    }
    false
}

fn looks_like_clock_timestamp(text: &str) -> bool {
    let parts: Vec<&str> = text.split(':').collect();
    (parts.len() == 2 || parts.len() == 3)
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
}

fn text_contains_elapsed_duration(text: &str) -> bool {
    text.split_whitespace().any(looks_like_elapsed_duration)
}

fn strip_trailing_elapsed_duration(text: &str) -> Option<&str> {
    let trimmed = text.trim_end();
    let mut split_at = None;
    let mut cursor = trimmed.len();
    for part in trimmed.split_whitespace().rev() {
        let Some(token_start) = trimmed[..cursor].rfind(part) else {
            break;
        };
        let suffix = &trimmed[token_start..];
        if !looks_like_elapsed_duration(suffix) {
            break;
        }
        split_at = Some(token_start);
        cursor = token_start;
    }
    let body = trimmed[..split_at?].trim_end();
    (!body.is_empty()).then_some(body)
}

fn trailing_parenthetical(text: &str) -> Option<&str> {
    let trimmed = text.trim_end();
    if !trimmed.ends_with(')') {
        return None;
    }
    let open = trimmed.rfind('(')?;
    Some(trimmed[open + 1..trimmed.len().saturating_sub(1)].trim())
}

fn line_contains_gerund(text: &str) -> bool {
    text.split_whitespace().any(is_gerund_token)
}

fn is_gerund_token(token: &str) -> bool {
    let word: String = token
        .chars()
        .filter(|character| character.is_alphabetic())
        .collect();
    let lower = word.to_lowercase();
    lower.len() >= 4 && lower.ends_with("ing")
}

fn strip_trailing_parenthetical(text: &str) -> &str {
    let trimmed = text.trim_end();
    if trimmed.ends_with(')')
        && let Some(open) = trimmed.rfind('(')
    {
        return trimmed[..open].trim_end();
    }
    trimmed
}

pub(in crate::terminal) fn terminal_worked_status_match_from_snapshot(
    snapshot: &[u8],
    line_limit: u32,
) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    let tail = terminal_tail_lines(&text, line_limit);
    terminal_tail_has_worked_status(&tail)
}

#[cfg_attr(test, allow(dead_code))]
pub(in crate::terminal) fn terminal_tail_has_worked_status(tail: &str) -> bool {
    let clean_tail = strip_codex_composer_tail(tail);
    let lines: Vec<&str> = clean_tail.lines().collect();
    let agy_command_palette = agy_command_palette_is_open(&lines);
    for line in lines.iter().rev() {
        if agy_command_palette && line_is_agy_command_palette_cancel_footer(line) {
            continue;
        }
        if line_is_completion_status(line) {
            return true;
        }
        if line_is_compacting_status(line)
            || line_is_codex_working_status(line)
            || line_is_claude_working_spinner(line)
            || line_is_agy_working_status(line)
            || line_is_live_agy_working_indicator(line)
            || line_is_submitted_user_prompt(line)
            || line_is_post_boundary_agent_activity(line)
        {
            return false;
        }
    }
    false
}

fn strip_codex_composer_tail<'a>(tail: &'a str) -> &'a str {
    let lines: Vec<&str> = tail.lines().collect();
    if lines.is_empty() {
        return tail;
    }
    if let Some(footer_idx) = lines.iter().rposition(|l| line_is_codex_context_footer(l)) {
        if footer_idx > 0 {
            let mut prompt_idx = footer_idx - 1;
            while prompt_idx > 0 && lines[prompt_idx].trim().is_empty() {
                prompt_idx -= 1;
            }
            while prompt_idx > 0 && codex_composer_prompt_body(lines[prompt_idx]).is_none() {
                prompt_idx -= 1;
            }
            if codex_composer_prompt_body(lines[prompt_idx]).is_some() {
                let end_offset = lines[..prompt_idx]
                    .iter()
                    .map(|l| l.len() + 1)
                    .sum::<usize>();
                return &tail[..end_offset.min(tail.len())];
            }
        }
    }
    tail
}

fn line_is_submitted_user_prompt(line: &str) -> bool {
    let trimmed = line.trim();
    if !trimmed.starts_with('›') {
        return false;
    }
    let body = trimmed.strip_prefix('›').unwrap_or_default().trim();
    if body.is_empty() {
        return false;
    }
    let clean: String = body.chars().filter(|c| !is_particle(*c)).collect();
    let clean = clean.trim();
    if clean.is_empty() || clean == "Ask Codex to do anything" {
        return false;
    }
    true
}

fn line_is_turn_elapsed_completion_status(line: &str) -> bool {
    let normalized = trim_terminal_status_line_prefix(line).to_lowercase();
    let Some((verb, duration)) = normalized.split_once(" for ") else {
        return false;
    };
    is_completion_verb(verb) && looks_like_elapsed_duration(duration)
}

fn line_is_post_boundary_agent_activity(line: &str) -> bool {
    // Codex also uses a tool bullet for idle /model confirmations.
    if line.trim_start().starts_with("• Model changed to ") {
        return false;
    }
    if line_is_compact_completion_status(line)
        || line_is_turn_elapsed_completion_status(line)
        || line_is_codex_recap_summary(line)
        || line_is_codex_completed_agent_item(line)
        || is_terminal_queue_header_line(line)
    {
        return false;
    }
    let trimmed = line.trim_start();
    let Some(first) = trimmed.chars().next() else {
        return false;
    };
    ('\u{2800}'..='\u{28ff}').contains(&first) || matches!(first, '•' | '●' | '⏺')
}

/// Detects an agent's turn-completion line: `<past-tense verb> for <duration>`.
/// Codex prints `Worked for 3m 14s` while Claude Code prints `Churned for 53s`
/// (and varies the verb), so we accept any single alphabetic verb ending in
/// "ed" rather than hard-coding "worked".
fn line_is_completion_status(line: &str) -> bool {
    if line_is_codex_recap_summary(line) || line_is_compact_completion_status(line) {
        return true;
    }
    line_is_turn_elapsed_completion_status(line)
}

fn is_completion_verb(verb: &str) -> bool {
    !verb.is_empty()
        && verb.len() >= 3
        && verb.chars().all(|character| character.is_alphabetic())
        && verb.ends_with("ed")
}

fn trim_terminal_status_line_prefix(line: &str) -> &str {
    line.trim()
        .trim_start_matches(|character: char| !character.is_alphanumeric())
        .trim_start()
}

fn looks_like_elapsed_duration(value: &str) -> bool {
    let mut previous_was_digit = false;
    let mut saw_unit = false;
    let mut remainder_start: Option<usize> = None;
    for (index, character) in value.char_indices() {
        if character.is_ascii_digit() {
            previous_was_digit = true;
            continue;
        }
        if matches!(character, 'h' | 'm' | 's') && previous_was_digit {
            saw_unit = true;
            previous_was_digit = false;
            continue;
        }
        if character.is_whitespace() {
            previous_was_digit = false;
            continue;
        }
        // Hit a non-duration character. Remember where the remainder starts so we
        // can tell harmless trailing decoration (Codex's `─────`) from trailing
        // prose (`3m 14s yesterday`) that should disqualify the match.
        remainder_start = Some(index);
        break;
    }

    if !saw_unit {
        return false;
    }

    let Some(start) = remainder_start else {
        return true; // Pure duration, nothing trailing.
    };

    is_valid_completion_remainder(&value[start..])
}

fn is_valid_completion_remainder(remainder: &str) -> bool {
    let trimmed = remainder.trim();
    if trimmed.is_empty() {
        return true;
    }
    // Allow trailing decoration (box-drawing / punctuation / symbols).
    if trimmed
        .chars()
        .all(|character| !character.is_alphanumeric())
    {
        return true;
    }
    // Codex may print trailing timestamps like `• 10:38 AM`, `• 11:05 PM`, or `· 10:38`.
    looks_like_completion_timestamp(trimmed)
}

fn looks_like_completion_timestamp(text: &str) -> bool {
    let stripped = text
        .trim()
        .trim_start_matches(|c: char| !c.is_alphanumeric())
        .trim_start();
    let tokens: Vec<&str> = stripped.split_whitespace().collect();
    if tokens.is_empty() {
        return false;
    }
    let time_part = tokens[0].trim_end_matches(|c: char| !c.is_alphanumeric());
    let mut parts = time_part.split(':');
    let Some(hours) = parts.next() else {
        return false;
    };
    let Some(minutes) = parts.next() else {
        return false;
    };
    if !hours.chars().all(|c| c.is_ascii_digit()) || hours.is_empty() || hours.len() > 2 {
        return false;
    }
    if !minutes.chars().all(|c| c.is_ascii_digit()) || minutes.len() != 2 {
        return false;
    }
    if let Some(seconds) = parts.next() {
        if !seconds.chars().all(|c| c.is_ascii_digit()) || seconds.len() != 2 {
            return false;
        }
    }
    if parts.next().is_some() {
        return false;
    }
    for token in &tokens[1..] {
        let clean = token
            .trim_matches(|c: char| !c.is_alphanumeric())
            .to_lowercase();
        if clean.is_empty() {
            continue;
        }
        if clean != "am" && clean != "pm" {
            return false;
        }
    }
    true
}

#[cfg_attr(test, allow(dead_code))]
pub(in crate::terminal) fn terminal_error_has_continue_after(
    tail: &str,
    error_line_index: usize,
) -> bool {
    tail.lines()
        .skip(error_line_index.saturating_add(1))
        .any(is_terminal_continue_line)
}

#[cfg_attr(test, allow(dead_code))]
pub(in crate::terminal) fn terminal_error_has_queued_input_after(
    tail: &str,
    error_line_index: usize,
) -> bool {
    tail.lines()
        .skip(error_line_index.saturating_add(1))
        .any(is_terminal_queued_input_line)
}

fn terminal_error_has_completion_after(tail: &str, error_line_index: usize) -> bool {
    tail.lines()
        .skip(error_line_index.saturating_add(1))
        .any(line_is_completion_status)
}

fn terminal_error_has_manual_interruption_after(tail: &str, error_line_index: usize) -> bool {
    let after_error = tail
        .lines()
        .skip(error_line_index.saturating_add(1))
        .collect::<Vec<_>>()
        .join("\n");
    text_has_manual_interruption(&after_error)
}

fn last_manual_interruption_line_index(lines: &[&str]) -> Option<usize> {
    if lines.is_empty() {
        return None;
    }
    for end in (0..lines.len()).rev() {
        if text_has_manual_interruption(lines[end]) {
            return Some(end);
        }
        if line_is_submitted_user_prompt(lines[end])
            || line_is_codex_working_status(lines[end])
            || line_is_completion_status(lines[end])
            || line_is_compacting_status(lines[end])
        {
            continue;
        }
        for span in 2..=3 {
            if let Some(start) = end.checked_sub(span - 1) {
                let prefix = lines[start..end].join(" ");
                if text_has_manual_interruption(&prefix) {
                    continue;
                }
                let joined = lines[start..=end].join(" ");
                if text_has_manual_interruption(&joined) {
                    return Some(end);
                }
            }
        }
    }
    None
}

fn text_has_manual_interruption(text: &str) -> bool {
    let squashed = squash_terminal_error_text(text).to_lowercase();
    squashed.contains("conversationinterrupted-tellthemodelwhattododifferently")
        || squashed.contains("conversationinterrupted-use/feedbackifsomethingwentwrong")
        || squashed.contains("theuserinterruptedthepreviousturnonpurpose")
        || squashed.contains("<turn_aborted>")
}

fn is_terminal_queue_header_line(line: &str) -> bool {
    let line = line.trim().trim_start_matches(['•', '●']).trim();
    line == "Messages to be submitted at end of turn"
        || line == "Messages to be submitted after next tool call"
        || line.starts_with("Messages to be submitted after next tool call (press esc to interrupt")
        || line == "Queued follow-up inputs"
        || line.starts_with("Queued follow-up inputs:")
}

fn is_terminal_horizontal_rule(line: &str) -> bool {
    let trimmed = line.trim();
    !trimmed.is_empty() && trimmed.chars().all(|c| matches!(c, '─' | '━' | '-' | '═'))
}

fn is_terminal_queue_block_boundary(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty()
        || is_terminal_horizontal_rule(trimmed)
        || is_terminal_queue_header_line(trimmed)
    {
        return true;
    }
    if trimmed.starts_with('›') || trimmed.starts_with('>') {
        return true;
    }
    if matches!(
        trimmed.chars().next(),
        Some('●' | '○' | '■' | '⚠' | '✔' | '✗' | '✖' | '✻' | '✶' | '✳' | '✢' | '✽')
    ) || trimmed.chars().next().is_some_and(is_particle)
    {
        return true;
    }
    line_is_codex_context_footer(trimmed)
}

/// Mask everything that only *mentions* an error keyword without being
/// terminal error output: queued-message blocks, typed or already submitted
/// input lines and agent transcript/action echoes. Empty lines keep the row
/// count so match offsets still map back to the real pane.
fn mask_terminal_non_error_lines(tail: &str) -> String {
    let lines: Vec<&str> = tail.lines().collect();
    if lines.is_empty() {
        return String::new();
    }
    let mut masked = vec![false; lines.len()];

    // 1. Codex / CodeBuddy header-led queue blocks (`Messages to be submitted...`, `Queued follow-up inputs`).
    for idx in 0..lines.len() {
        if !is_terminal_queue_header_line(lines[idx]) {
            continue;
        }
        masked[idx] = true;
        for j in (idx + 1)..lines.len() {
            if is_terminal_queue_block_boundary(lines[j]) {
                break;
            }
            masked[j] = true;
        }
    }

    // 2. AGY `▸` queue blocks anchored by `(alt+m to send immediately)` or `Press up to edit queued messages`.
    let mark_arrow_block = |masked: &mut [bool], end_idx: usize| {
        let mut start_idx = end_idx;
        while start_idx > 0 && !is_terminal_queue_block_boundary(lines[start_idx - 1]) {
            start_idx -= 1;
        }
        if let Some(first_arrow) =
            (start_idx..=end_idx).find(|&i| lines[i].trim_start().starts_with('▸'))
        {
            for item in &mut masked[first_arrow..=end_idx] {
                *item = true;
            }
        }
    };

    for idx in 0..lines.len() {
        let trimmed = lines[idx].trim();
        let lower = trimmed.to_lowercase();
        if lower.ends_with("(alt+m to send immediately)") {
            mark_arrow_block(&mut masked, idx);
        } else if trimmed.starts_with("Press up to edit queued messages") {
            masked[idx] = true;
            let mut probe = idx;
            while probe > 0 {
                let prev = lines[probe - 1].trim();
                if prev.is_empty()
                    || is_terminal_horizontal_rule(prev)
                    || prev == ">"
                    || prev == "›"
                {
                    probe -= 1;
                } else {
                    break;
                }
            }
            if probe > 0 {
                mark_arrow_block(&mut masked, probe - 1);
            }
        }
    }

    // 3. 输入行（`>`、`›`、`❯`）是被输入或已提交的消息正文，连同其缩进
    //    续行都不是终端输出。真实错误仍以标记行开始，不会被一起吞掉。
    for idx in 0..lines.len() {
        if !is_terminal_input_prompt_line(lines[idx]) {
            continue;
        }
        masked[idx] = true;
        let mut probe = idx + 1;
        while probe < lines.len() && is_terminal_input_continuation_line(lines[probe]) {
            masked[probe] = true;
            probe += 1;
        }
    }

    // 4. 底部输入框草稿区域（最后一条输入行及其后的规则线/页脚）。
    mask_terminal_composer_block(&lines, &mut masked);

    // 5. 工具调用与动作摘要（`● Ran (rg -n "关键字")`、`… more actions` 等）
    //    只是智能体复述关键字，不构成错误。
    for (idx, line) in lines.iter().enumerate() {
        if is_terminal_agent_transcript_line(line) {
            masked[idx] = true;
        }
    }

    lines
        .iter()
        .enumerate()
        .map(|(idx, line)| if masked[idx] { "" } else { *line })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 输入行的缩进续行（被换行拆开的消息正文），遇到错误标记、动作行或规则线即结束。
fn is_terminal_input_continuation_line(line: &str) -> bool {
    if !line.starts_with([' ', '\t']) {
        return false;
    }
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    !terminal_line_has_error_status_marker(trimmed)
        && !is_terminal_agent_transcript_line(trimmed)
        && !is_terminal_queue_header_line(trimmed)
        && !is_terminal_horizontal_rule(trimmed)
        && !line_is_completion_status(trimmed)
}

fn is_terminal_input_prompt_line(line: &str) -> bool {
    matches!(line.trim_start().chars().next(), Some('>' | '›' | '❯'))
}

/// 底部输入框只承载草稿：最后一条输入行之后若没有再出现真实输出，就把这一段
/// 整体当作草稿屏蔽；若后面还有错误/动作/状态行，说明它只是历史消息。
fn mask_terminal_composer_block(lines: &[&str], masked: &mut [bool]) {
    let Some(prompt_idx) = lines
        .iter()
        .rposition(|line| is_terminal_input_prompt_line(line))
    else {
        return;
    };
    if lines[prompt_idx + 1..]
        .iter()
        .any(|line| terminal_line_is_live_output(line))
    {
        return;
    }
    for item in &mut masked[prompt_idx..] {
        *item = true;
    }
}

fn terminal_line_is_live_output(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    terminal_line_has_error_status_marker(trimmed)
        || is_terminal_agent_transcript_line(trimmed)
        || line_is_completion_status(trimmed)
        || line_is_codex_working_status(trimmed)
        || line_is_claude_working_spinner(trimmed)
        || line_is_agy_working_status(trimmed)
        || is_terminal_queue_header_line(trimmed)
}

/// 智能体的工具调用、动作摘要和思考行：只复述内容，不是错误状态。
/// CodeBuddy REPL 等工具会在 `└ ` 后直接输出 `429 ...`、`API Error:` 等真实错误，不能误屏蔽。
fn terminal_branch_is_error_status(line: &str) -> bool {
    let Some(rest) = line.trim_start().strip_prefix(['└', '⎿']).map(str::trim_start) else {
        return false;
    };
    if rest.is_empty() {
        return false;
    }
    terminal_line_has_error_status_marker(rest)
        || ["429 ", "401 ", "403 ", "404 ", "500 ", "502 ", "503 ", "529 "]
            .iter()
            .any(|code| rest.starts_with(code))
}

fn is_terminal_agent_transcript_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    let Some(first) = trimmed.chars().next() else {
        return false;
    };
    if ('\u{2800}'..='\u{28ff}').contains(&first) {
        return true;
    }
    if matches!(first, '└' | '⎿') && terminal_branch_is_error_status(trimmed) {
        return false;
    }
    matches!(first, '●' | '○' | '•' | '⏺' | '⎿' | '└' | '├' | '…')
}

/// 关键字只有出现在状态行开头，或整行带明确错误标记时才算终端错误；
/// 普通对话正文里顺带提到的关键字不算。
fn terminal_error_line_qualifies(line: &str, keyword: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    if terminal_line_has_error_status_marker(trimmed) || terminal_branch_is_error_status(trimmed) {
        return true;
    }
    let content = trimmed
        .trim_start_matches([
            '⚠', '■', '█', '✗', '✖', '⛔', '🚫', '❗', '❌', '▸', '│', '|',
        ])
        .trim();
    let content = normalize_terminal_error_text(content).to_lowercase();
    let keyword = normalize_terminal_error_text(keyword).to_lowercase();
    if content.is_empty() || keyword.is_empty() {
        return false;
    }
    if content.starts_with(&keyword) {
        return true;
    }
    // 去掉状态前缀后仍以错误短语开头（如 `▸ error sending request for url`）：
    // 这是错误状态行，不是正文里顺带提到的关键字。
    if text_starts_with_error_status_prefix(&content) {
        return true;
    }
    // 换行只截断了关键字开头的一小段时，才接受“整行是关键字前缀”；
    // 过短的前缀会让普通正文蒙对。
    content.chars().count() >= 6 && keyword.starts_with(&content)
}

fn terminal_error_line_at_qualifies(tail: &str, order: usize, keyword: &str) -> bool {
    tail.lines()
        .nth(order)
        .is_some_and(|line| terminal_error_line_qualifies(line, keyword))
}

fn terminal_line_has_error_status_marker(line: &str) -> bool {
    let trimmed = line.trim();
    let Some(first) = trimmed.chars().next() else {
        return false;
    };
    if matches!(first, '⚠' | '■' | '█' | '✗' | '✖' | '⛔' | '🚫' | '❗' | '❌' | '{' | '[')
    {
        return true;
    }
    text_starts_with_error_status_prefix(trimmed)
}

fn line_is_explicit_terminal_failure(line: &str) -> bool {
    let trimmed = line.trim();
    let explicit_marker = matches!(
        trimmed.chars().next(),
        Some('⚠' | '■' | '█' | '✗' | '✖' | '⛔' | '🚫' | '❗' | '❌')
    );
    let content = trimmed
        .trim_start_matches([
            '⚠', '■', '█', '✗', '✖', '⛔', '🚫', '❗', '❌', '▸', '│', '|',
        ])
        .trim_start();
    explicit_marker || text_starts_with_error_status_prefix(content)
}

fn text_starts_with_error_status_prefix(text: &str) -> bool {
    let lower = text.trim().to_lowercase();
    [
        "api error",
        "error:",
        "error[",
        "error ",
        "err:",
        "fatal",
        "panic",
        "exception",
        "unexpected status",
        "stream disconnected",
        // 部分 provider/包装层直接打印错误正文，没有 ⚠/■ 之类的行首标记。
        "exceeded retry limit",
        "request rejected",
        "quota",
        "rate limit",
        "too many requests",
        "insufficient",
        "unauthorized",
        "forbidden",
        "timed out",
        "connection refused",
        "server error",
    ]
    .iter()
    .any(|prefix| lower.starts_with(prefix))
}

pub(super) fn is_terminal_queued_input_line(line: &str) -> bool {
    let line = line.trim().trim_start_matches(['•', '●']).trim();
    is_terminal_queue_header_line(line)
        || line == "Press up to edit queued messages"
        || (line.starts_with('▸') && line.ends_with("(alt+m to send immediately)"))
}

#[cfg(test)]
pub(in crate::terminal) fn terminal_error_reset_time_from_tail(
    tail: &str,
    patterns: &[String],
) -> Option<String> {
    terminal_error_auto_continue_time_from_tail(tail, patterns)
}

fn terminal_error_auto_continue_time_from_tail(tail: &str, patterns: &[String]) -> Option<String> {
    let mut effective_patterns: Vec<String> = patterns.to_vec();
    if !effective_patterns
        .iter()
        .any(|pattern| pattern.trim().eq_ignore_ascii_case("resets in {time}"))
    {
        effective_patterns.push("resets in {time}".to_string());
    }
    let normalized_tail = normalize_terminal_error_text(tail);
    for line in tail
        .lines()
        .rev()
        .chain(std::iter::once(normalized_tail.as_str()))
    {
        for pattern in &effective_patterns {
            let Some((prefix, suffix)) = pattern.split_once("{time}") else {
                continue;
            };
            let prefix = prefix.trim();
            let suffix = suffix.trim();
            if let Some(value) = extract_terminal_auto_continue_time(line, prefix, suffix) {
                return Some(value);
            }
        }
    }
    None
}

fn find_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return Some(0);
    }
    if !needle.is_ascii() {
        return haystack.find(needle);
    }
    haystack
        .as_bytes()
        .windows(needle.len())
        .position(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

fn rfind_ascii_case_insensitive(haystack: &str, needle: &str) -> Option<usize> {
    if needle.is_empty() {
        return Some(haystack.len());
    }
    if !needle.is_ascii() {
        return haystack.rfind(needle);
    }
    haystack
        .as_bytes()
        .windows(needle.len())
        .rposition(|window| window.eq_ignore_ascii_case(needle.as_bytes()))
}

fn terminal_duration_prefix(value: &str) -> Option<&str> {
    let bytes = value.as_bytes();
    let mut index = 0usize;
    let mut last_valid_end = 0usize;
    let mut seen_units = 0u8;

    while index < bytes.len() {
        let mut cursor = index;
        if last_valid_end > 0 {
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
        }
        let digit_start = cursor;
        while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
            cursor += 1;
        }
        if cursor == digit_start {
            break;
        }
        while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
            cursor += 1;
        }
        if cursor >= bytes.len() {
            break;
        }
        let unit_bit = match bytes[cursor].to_ascii_lowercase() {
            b'd' => 1u8 << 0,
            b'h' => 1u8 << 1,
            b'm' => 1u8 << 2,
            b's' => 1u8 << 3,
            _ => break,
        };
        cursor += 1;
        if cursor < bytes.len() && bytes[cursor].is_ascii_alphabetic() {
            break;
        }
        if (seen_units & unit_bit) != 0 {
            break;
        }
        seen_units |= unit_bit;
        last_valid_end = cursor;
        index = cursor;
    }

    (last_valid_end > 0).then_some(&value[..last_valid_end])
}

fn extract_terminal_auto_continue_time(line: &str, prefix: &str, suffix: &str) -> Option<String> {
    let start = if prefix.is_empty() {
        0
    } else {
        rfind_ascii_case_insensitive(line, prefix)? + prefix.len()
    };
    let rest = line.get(start..)?.trim_start();
    let raw = if suffix.is_empty() {
        terminal_duration_prefix(rest).unwrap_or_else(|| terminal_timeish_prefix(rest))
    } else {
        let end = find_ascii_case_insensitive(rest, suffix)?;
        &rest[..end]
    };
    let value = raw
        .trim()
        .trim_matches(|character: char| {
            matches!(character, '[' | ']' | '(' | ')' | '。' | '.' | ',' | '，' | ';' | '；')
        })
        .trim();
    if looks_like_terminal_reset_time(value)
        || super::auto_continue_cron::parse_terminal_reset_duration_secs(value).is_some()
    {
        Some(normalize_terminal_error_text(value))
    } else {
        None
    }
}

fn terminal_timeish_prefix(value: &str) -> &str {
    let mut end = 0;
    for (index, character) in value.char_indices() {
        if character.is_ascii_digit()
            || matches!(character, '-' | '/' | ':' | ' ' | 'T' | 't' | 'Z' | 'z' | '+' | '.')
        {
            end = index + character.len_utf8();
            continue;
        }
        break;
    }
    &value[..end]
}

fn looks_like_terminal_reset_time(value: &str) -> bool {
    let digit_count = value
        .chars()
        .filter(|character| character.is_ascii_digit())
        .count();
    digit_count >= 8 && (value.contains(':') || value.contains('-') || value.contains('/'))
}

#[cfg_attr(test, allow(dead_code))]
pub(in crate::terminal) fn is_terminal_continue_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed == "继续"
        || trimmed.starts_with("› 继续")
        || trimmed.starts_with("↳ 继续")
        || terminal_shell_prompt_continue_line(trimmed)
}

fn terminal_shell_prompt_continue_line(line: &str) -> bool {
    ["# ", "$ ", "% ", "> "]
        .iter()
        .filter_map(|marker| line.rsplit_once(marker).map(|(_, command)| command.trim()))
        .any(is_repeated_continue_command)
}

fn is_repeated_continue_command(command: &str) -> bool {
    !command.is_empty()
        && command.len().is_multiple_of("继续".len())
        && command
            .as_bytes()
            .chunks("继续".len())
            .all(|chunk| chunk == "继续".as_bytes())
}

fn normalized_terminal_error_keywords(keywords: &[String]) -> Vec<String> {
    keywords
        .iter()
        .map(|keyword| normalize_terminal_error_text(keyword))
        .filter(|keyword| !keyword.is_empty())
        .collect()
}

fn normalize_terminal_error_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn indexed_compact_terminal_error_text(text: &str) -> IndexedCompactText {
    let mut compact = String::new();
    let mut line_indexes = Vec::new();
    for (line_index, line) in text.lines().enumerate() {
        for token in line.split_whitespace() {
            if !compact.is_empty() {
                compact.push(' ');
                line_indexes.push(line_index);
            }
            compact.push_str(token);
            line_indexes.extend(std::iter::repeat_n(line_index, token.len()));
        }
    }
    IndexedCompactText {
        text: compact,
        line_indexes,
    }
}

fn indexed_squashed_terminal_error_text(text: &str) -> IndexedCompactText {
    let mut compact = String::new();
    let mut line_indexes = Vec::new();
    for (line_index, line) in text.lines().enumerate() {
        for character in line.chars().filter(|character| !character.is_whitespace()) {
            compact.push(character);
            line_indexes.extend(std::iter::repeat_n(line_index, character.len_utf8()));
        }
    }
    IndexedCompactText {
        text: compact,
        line_indexes,
    }
}

fn squash_terminal_error_text(text: &str) -> String {
    text.chars()
        .filter(|character| !character.is_whitespace())
        .collect()
}

fn compact_terminal_error_context(text: &str, offset: usize, needle_len: usize) -> String {
    const CONTEXT_BYTES: usize = 120;
    let start = offset.saturating_sub(CONTEXT_BYTES);
    let end = (offset + needle_len + CONTEXT_BYTES).min(text.len());
    text.get(start..end).unwrap_or(text).to_string()
}

fn terminal_tail_lines(text: &str, line_limit: u32) -> String {
    let limit = usize::try_from(line_limit.max(1)).unwrap_or(1);
    // capture-pane includes the unused rows below a TUI. They must not push
    // its actual status/footer out of the bounded tail.
    let lines = text.trim_end().lines().collect::<Vec<_>>();
    let start = lines.len().saturating_sub(limit);
    lines[start..].join("\n")
}

pub(in crate::terminal) fn count_non_overlapping_matches(haystack: &str, needle: &str) -> usize {
    if needle.is_empty() {
        return 0;
    }

    let mut count = 0;
    let mut cursor = 0;
    while let Some(offset) = haystack[cursor..].find(needle) {
        count += 1;
        cursor += offset + needle.len();
    }
    count
}

pub(in crate::terminal) fn compact_terminal_search_line(line: &str) -> String {
    const MAX_CHARS: usize = 220;
    let mut compact = line.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.is_empty() {
        compact = line.trim().to_string();
    }
    if compact.chars().count() <= MAX_CHARS {
        return compact;
    }
    let mut truncated = compact.chars().take(MAX_CHARS).collect::<String>();
    truncated.push_str("...");
    truncated
}

#[cfg(test)]
mod tests {
    use super::terminal_error_keyword_match_from_snapshot;

    #[test]
    fn codex_model_change_preserves_completion_until_new_activity() {
        let history = "Worked for 6m 50s • 9:26 PM\n\n• Model changed to gpt-6.3-astra low";
        for (next, active) in [("", false), ("• Ran git status", true), ("› 继续", true)] {
            let pane = format!(
                "{history}\n{next}\n────────\n› Ask Codex to do anything\n────────\n  GPT-6.3-Astra low · Context 19% used · Standard\n  ← for agents · ? for shortcuts"
            );
            assert_eq!(
                super::terminal_tail_has_worked_status(&pane),
                !active,
                "{next}"
            );
            assert_eq!(
                super::terminal_tail_is_codex_turn_in_progress(&pane, true),
                active,
                "{next}"
            );
        }
    }

    #[test]
    fn codebuddy_forbidden_uses_loaded_mark_only_rule_instead_of_old_quota_error() {
        struct SettingsFixture(std::path::PathBuf);
        impl Drop for SettingsFixture {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
        let fixture = SettingsFixture(std::env::temp_dir().join(format!(
            "webclx-codebuddy-forbidden-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        )));
        std::fs::create_dir_all(&fixture.0).unwrap();
        let settings = settings_core::SettingsManager::load(&fixture.0).unwrap();
        for error in ["403 request illegal", "403 request\n    illegal"] {
            let snapshot = format!(
                "● REPL\n  └ 429 您的使用量已超出频率限制\n> 继续\n● REPL\n  └ {error}\n────────────────────\n> \n────────────────────"
            );
            let matched = terminal_error_keyword_match_from_snapshot(
                snapshot.as_bytes(),
                12,
                &settings.terminal_error_keywords(),
                &[],
                true,
            )
            .expect("native forbidden error must not appear completed or remain a quota error");
            assert_eq!(matched.keyword, "403 request illegal");
            assert!(!matched.continue_sent);
            assert_eq!(
                super::super::resolve_terminal_error_keyword_action(
                    &matched.keyword,
                    &settings.terminal_error_keyword_actions(),
                ),
                settings_core::TERMINAL_ERROR_KEYWORD_ACTION_MARK_ONLY,
            );
            assert!(!super::super::account_rotation::exhaustion_keyword(&matched.keyword));
            assert!(
                terminal_error_keyword_match_from_snapshot(
                    format!("{snapshot}\n• Working (12s • esc to interrupt)").as_bytes(),
                    12,
                    &settings.terminal_error_keywords(),
                    &[],
                    true,
                )
                .is_none()
            );
        }
    }

    #[test]
    fn terminal_error_snapshot_does_not_retry_while_agent_is_working() {
        let keywords = vec!["sending request for url".to_string()];
        for status in ["Working (9m 20s • esc to interrupt)", "✻ Thinking… (31s)"] {
            let snapshot = format!(
                "error sending request for url (https://example.test)\n{status}\n\n› Ask Codex to do anything\n\n \n"
            );
            // The status guard uses the same 10-line window as the activity
            // list even when the configured error window is much larger.
            assert!(
                terminal_error_keyword_match_from_snapshot(
                    snapshot.as_bytes(),
                    20,
                    &keywords,
                    &[],
                    true,
                )
                .is_none(),
                "active status must suppress retries: {status}"
            );
        }

        // Once the active status disappears, a real failure remains eligible.
        assert!(
            terminal_error_keyword_match_from_snapshot(
                b"error sending request for url (https://example.test)\n\n> ",
                20,
                &keywords,
                &[],
                true,
            )
            .is_some()
        );
    }

    #[test]
    fn terminal_error_snapshot_ignores_unused_pane_rows_and_stale_errors() {
        let keywords = vec!["last status: 429".to_string()];
        let padding = "\n \n".repeat(30);
        let snapshot = format!("last status: 429\n> {padding}");
        assert!(
            terminal_error_keyword_match_from_snapshot(
                snapshot.as_bytes(),
                12,
                &keywords,
                &[],
                true,
            )
            .is_some()
        );

        for newer_status in ["✔ Worked for 8m 15s", "MCP startup incomplete"] {
            let snapshot = format!("last status: 429\n{newer_status}\n> {padding}");
            assert!(
                terminal_error_keyword_match_from_snapshot(
                    snapshot.as_bytes(),
                    12,
                    &keywords,
                    &[],
                    true,
                )
                .is_none()
            );
        }
    }
}
