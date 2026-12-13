//! 终端消息与用户未提交草稿的输入框隔离。
//!
//! PTY 只有一条输入通道：注入的正文和用户键入落在同一个输入框里。终端消息
//! 到达时如果用户正停在某个未提交草稿上，直接写入会把两者拼成一条，并随
//! 第一个 Enter 一起提交。这里只做两件事：从可见画面识别草稿，以及生成清空
//! 草稿所需的按键序列。真正的暂存/还原由 manager 执行。
//!
//! 识别按各 CLI 真实渲染的输入框样式来，不使用“底部若干行”这类猜测：
//! - Codex：`› ` 输入行固定在状态脚���（`· Context N% used · Fast …`）上方两行，
//!   空输入框显示占位符 `Ask Codex to do anything`（可能夹带动画盲文字符）。
//! - Claude Code / CodeBuddy：`❯ ` / `> ` 输入行被上下两条横线框住。
//! 多行草稿（含自动换行产生的续行）以 2 空格渲染缩进，按行还原。
//! 认不出输入框时返回 `Unrecognized`，调用方保持原有投递行为，避免因解析
//! 失败卡住投递。

use super::super::activity::TerminalAgentActivity;

const CODEX_PLACEHOLDER: &str = "Ask Codex to do anything";
/// 横线框至少要这么多字符，避免把聊天正文里的短横线当成输入框边框。
const RULE_MIN_CHARS: usize = 10;
/// 输入行与边框/状态行之间允许的空行数量上限。
const FRAME_SEARCH_LINES: usize = 4;
/// 输入框最多向上补齐的续行数量，避免误吞上方的正文缩进行。
const MAX_COMPOSER_ROWS: usize = 24;
/// Ctrl+U：删除光标到行首。
const CLEAR_LINE_KEY: char = '\u{15}';
/// DEL：行首退格，把当前行并回上一行。
const JOIN_LINE_KEY: char = '\u{7f}';

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(in crate::terminal) enum ComposerAgent {
    Codex,
    Claude,
    CodeBuddy,
    Agy,
    Qoder,
}

impl ComposerAgent {
    pub(in crate::terminal) fn from_activity(activity: &TerminalAgentActivity) -> Option<Self> {
        activity.agents.iter().find_map(|agent| {
            if agent.eq_ignore_ascii_case("Codex") {
                Some(Self::Codex)
            } else if agent.eq_ignore_ascii_case("Claude") {
                Some(Self::Claude)
            } else if agent.eq_ignore_ascii_case("CodeBuddy") {
                Some(Self::CodeBuddy)
            } else if agent.eq_ignore_ascii_case("AGY") {
                Some(Self::Agy)
            } else if agent.eq_ignore_ascii_case("Qoder") {
                Some(Self::Qoder)
            } else {
                None
            }
        })
    }

    fn prompt_marker(self) -> char {
        match self {
            Self::Codex => '›',
            Self::Claude => '❯',
            Self::CodeBuddy | Self::Agy | Self::Qoder => '>',
        }
    }

    /// Claude Code 与 CodeBuddy 的输入框始终夹在两条横线之间，横线是可靠锚点。
    fn requires_rule_frame(self) -> bool {
        !matches!(self, Self::Codex)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(in crate::terminal) enum ComposerScan {
    /// 输入框为空（或只剩占位符/空白），没有用户草稿。
    Empty,
    /// 用户草稿，按渲染行拆分，第一行不含提示符。
    Draft(Vec<String>),
    /// 画面里找不到可信的输入框，无法判断草稿状态。
    Unrecognized,
}

pub(in crate::terminal) fn scan_composer_draft(agent: ComposerAgent, pane: &str) -> ComposerScan {
    let pane = composer_text_without_suggestions(agent, pane);
    let lines: Vec<&str> = pane.lines().collect();
    let Some((prompt_index, frame_end)) = composer_frame(agent, &lines) else {
        return ComposerScan::Unrecognized;
    };

    let mut draft: Vec<String> = Vec::new();
    let head = draft_head(agent, lines[prompt_index]);
    if !head.is_empty() {
        draft.push(head);
    }
    for line in &lines[prompt_index + 1..frame_end] {
        let text = continuation_text(line);
        if !text.is_empty() {
            draft.push(text);
        }
    }

    if draft.is_empty() {
        return ComposerScan::Empty;
    }
    ComposerScan::Draft(draft)
}

fn parse_styled_rows(pane: &str) -> Vec<Vec<(char, bool, bool)>> {
    let mut dim = false;
    let mut bright_black_fg = false;
    let mut inverse = false;
    let mut chars = pane.chars().peekable();
    let mut rows: Vec<Vec<(char, bool, bool)>> = vec![Vec::new()];
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            let mut params = String::new();
            for next in chars.by_ref() {
                if ('@'..='~').contains(&next) {
                    if next == 'm' {
                        let codes: Vec<u16> = params
                            .split(';')
                            .map(|code| code.parse().unwrap_or(0))
                            .collect();
                        let mut index = 0;
                        while index < codes.len() {
                            match codes[index] {
                                0 => {
                                    dim = false;
                                    bright_black_fg = false;
                                    inverse = false;
                                }
                                2 => dim = true,
                                7 => inverse = true,
                                22 => dim = false,
                                27 => inverse = false,
                                90 => bright_black_fg = true,
                                30..=37 | 39 | 91..=97 => bright_black_fg = false,
                                // Color components such as 38;5;2 are not SGR 2.
                                38 => {
                                    bright_black_fg = false;
                                    index += match codes.get(index + 1) {
                                        Some(5) => 2,
                                        Some(2) => 4,
                                        _ => 0,
                                    };
                                }
                                48 | 58 => {
                                    index += match codes.get(index + 1) {
                                        Some(5) => 2,
                                        Some(2) => 4,
                                        _ => 0,
                                    };
                                }
                                _ => {}
                            }
                            index += 1;
                        }
                    }
                    break;
                }
                params.push(next);
            }
        } else if ch == '\n' {
            rows.push(Vec::new());
        } else {
            rows.last_mut()
                .unwrap()
                .push((ch, dim || bright_black_fg, inverse));
        }
    }
    rows
}

/// AGY 在出现额度提示或部分回合后可能暂时用体验问卷替换底部 `──── / > / ────` 输入框：
/// `How's the CLI experience so far? Help us improve:`
/// `[1] Good  [2] Fine  [3] Bad  [0] Skip`
/// 此时没有可保留的用户草稿，只在未出现更靠后的规则框/输入提示符时判定为问卷界面。
pub(in crate::terminal) fn agy_has_feedback_prompt(pane: &str) -> bool {
    let plain_rows: Vec<String> = parse_styled_rows(pane)
        .into_iter()
        .map(|row| row.into_iter().map(|glyph| glyph.0).collect())
        .collect();
    let tail_start = plain_rows
        .iter()
        .rposition(|line| is_rule_line(line))
        .map_or(0, |index| index + 1);
    let mut non_empty: Vec<&str> = plain_rows[tail_start..]
        .iter()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .collect();
    if non_empty
        .last()
        .is_some_and(|line| line.contains("? for shortcuts") || line.contains("esc to cancel"))
    {
        non_empty.pop();
    }
    let window_start = non_empty.len().saturating_sub(8);
    let tail = &non_empty[window_start..];
    let after_prompt_start = tail
        .iter()
        .rposition(|line| line.starts_with('>'))
        .map_or(0, |index| index + 1);
    let joined = tail[after_prompt_start..].join(" ").to_ascii_lowercase();
    joined.contains("how's the cli experience so far?")
        && joined.contains("[1] good")
        && joined.contains("[0] skip")
}

/// tmux -e preserves SGR. CodeBuddy/Claude/Codex render ghost suggestions dim
/// (SGR 2, except for the first glyph under an inverse cursor), while AGY
/// renders its mode placeholder in bright black (SGR 90). Only rows inside the
/// located composer frame participate so muted rule borders and status footers
/// stay intact; genuine input has normal glyphs. Never classify a suggestion by
/// its wording (which may also be a real draft).
fn composer_text_without_suggestions(agent: ComposerAgent, pane: &str) -> String {
    let rows = parse_styled_rows(pane);
    let plain_rows: Vec<String> = rows
        .iter()
        .map(|row| row.iter().map(|g| g.0).collect())
        .collect();
    let plain_lines: Vec<&str> = plain_rows.iter().map(String::as_str).collect();
    let active_frame = composer_frame(agent, &plain_lines);
    rows.into_iter()
        .enumerate()
        .map(|(index, row)| {
            let plain: String = row.iter().map(|glyph| glyph.0).collect();
            if !active_frame.is_some_and(|(start, end)| (start..end).contains(&index)) {
                return plain;
            }
            let start = row.iter().position(|glyph| !glyph.0.is_whitespace());
            let prompt = start.filter(|&index| row[index].0 == agent.prompt_marker());
            let body = &row[prompt.map_or(0, |index| index + 1)..];
            let is_ghost = body.iter().any(|glyph| !glyph.0.is_whitespace() && glyph.1)
                && body
                    .iter()
                    .filter(|glyph| !glyph.0.is_whitespace())
                    .all(|glyph| glyph.1 || glyph.2);
            if is_ghost {
                if prompt.is_some() {
                    return format!("{} ", agent.prompt_marker());
                } else {
                    return String::new();
                }
            }
            plain
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 清空草稿的按键序列：每多一行先删掉本行正文再并回上一行，最后清空首行。
pub(in crate::terminal) fn composer_clear_keystrokes(line_count: usize) -> String {
    let line_count = line_count.max(1);
    let mut keys = String::new();
    for index in 0..line_count {
        keys.push(CLEAR_LINE_KEY);
        if index + 1 < line_count {
            keys.push(JOIN_LINE_KEY);
        }
    }
    keys
}

/// 返回 (输入行下标, 输入框结束下标（不含）)。
fn composer_frame(agent: ComposerAgent, lines: &[&str]) -> Option<(usize, usize)> {
    if agent.requires_rule_frame() {
        let last = lines.len().checked_sub(1)?;
        let prompt_index = (0..=last)
            .rev()
            .find(|&index| lines[index].trim_start().starts_with(agent.prompt_marker()))?;
        let frame_end = (prompt_index + 1..=last.min(prompt_index + FRAME_SEARCH_LINES))
            .find(|&index| is_rule_line(lines[index]))?;
        let frame_start = (prompt_index.saturating_sub(FRAME_SEARCH_LINES)..prompt_index)
            .rev()
            .any(|index| is_rule_line(lines[index]));
        return frame_start.then_some((prompt_index, frame_end));
    }

    let footer_index = lines
        .iter()
        .rposition(|line| is_codex_status_footer(line))?;
    if footer_index == 0 {
        return None;
    }
    // 状态行上方可能有空行；Input 行本身可能带多行续行，因此从最后一行
    // 往上补齐缩进续行，而不是固定取状态行上方两行。
    let mut first = footer_index - 1;
    while first > 0 && lines[first].trim().is_empty() {
        first -= 1;
    }
    let mut steps = 0;
    while first > 0 && steps < MAX_COMPOSER_ROWS && is_continuation_row(lines[first]) {
        first -= 1;
        steps += 1;
    }
    lines[first]
        .trim_start()
        .starts_with(agent.prompt_marker())
        .then_some((first, footer_index))
}

fn draft_head(agent: ComposerAgent, line: &str) -> String {
    let body = line
        .trim_start()
        .strip_prefix(agent.prompt_marker())
        .unwrap_or_default();
    let body = strip_particles(body.trim_end());
    let body = body.strip_prefix(' ').unwrap_or(&body);
    let body = body.trim_end();
    if agent == ComposerAgent::Codex && body == CODEX_PLACEHOLDER {
        return String::new();
    }
    body.to_string()
}

fn is_continuation_row(line: &str) -> bool {
    !line.trim().is_empty() && line.starts_with("  ")
}

fn continuation_text(line: &str) -> String {
    let trimmed = line.trim_end();
    let body = trimmed
        .strip_prefix("  ")
        .unwrap_or_else(|| trimmed.trim_start());
    body.trim_end().to_string()
}

fn is_rule_line(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.chars().count() >= RULE_MIN_CHARS && trimmed.chars().all(|ch| ch == '─' || ch == '━')
}

/// Match the native context meter; Fast/Standard and clipped suffixes are UI
/// preferences, not composer ownership requirements.
fn is_codex_status_footer(line: &str) -> bool {
    line.split_once(" · Context ")
        .and_then(|(_, rest)| rest.split_once("% used · "))
        .and_then(|(percent, _)| percent.parse::<f64>().ok())
        .is_some_and(|percent| (0.0..=100.0).contains(&percent))
}

fn strip_particles(text: &str) -> String {
    text.chars()
        .filter(|ch| !matches!(ch, '⠁' | '⠂' | '⠄' | '⠈' | '⠐' | '⠠' | '⡀' | '⢀'))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codex_pane(composer: &str) -> String {
        format!(
            "\n  >_ OpenAI Codex (v0.163.0)\n     /home/codes/tools/webClx\n  permissions: YOLO mode\n\n  Tip: Start a fresh idea with /new.\n \n \n{composer}\n \n  GPT-6.1-Sol medium · Context 0% used · Fast off\n\n\n"
        )
    }

    fn claude_pane(composer: &str) -> String {
        let rule = "─".repeat(110);
        format!("header\n\n{rule}\n{composer}\n{rule}\n  ? for shortcuts\n")
    }

    fn codebuddy_pane(composer: &str) -> String {
        let rule = "─".repeat(110);
        format!("header\n\n{rule}\n{composer}\n{rule}\n⏵⏵ bypass permissions on\n")
    }

    #[test]
    fn codex_placeholder_is_empty() {
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &codex_pane("› Ask Codex to do anything")),
            ComposerScan::Empty
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &codex_pane("›⠁Ask Codex to do anything⡀ ")),
            ComposerScan::Empty
        );
    }

    #[test]
    fn codex_single_line_draft_is_captured() {
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &codex_pane("› DRAFT ONE               ")),
            ComposerScan::Draft(vec!["DRAFT ONE".to_string()])
        );
    }

    #[test]
    fn composer_codex_standard_and_clipped_footer_capture_draft() {
        for mode in ["Standard", "Standa…", "Fast off"] {
            let pane = format!(
                "history\n› 用户真实草稿\n\n  GPT-6.1-Sol xhigh · Context 70% used · {mode}\n"
            );
            assert_eq!(
                scan_composer_draft(ComposerAgent::Codex, &pane),
                ComposerScan::Draft(vec!["用户真实草稿".into()])
            );
        }
    }

    #[test]
    fn composer_codex_multiline_ghost_is_empty_but_same_wording_can_be_real() {
        let ghost = "› \x1b[7mT\x1b[27m\x1b[2mry another approach\x1b[0m\n  \x1b[2mcontinue investigating\x1b[0m";
        let footer = "\n\n\x1b[2m  GPT-6.1-Sol medium · Context 20% used · Standard\x1b[0m\n";
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &format!("{ghost}{footer}")),
            ComposerScan::Empty
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &format!("› Try another approach{footer}")),
            ComposerScan::Draft(vec!["Try another approach".into()])
        );
    }

    #[test]
    fn codex_multiline_draft_keeps_rows() {
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &codex_pane("› LINE1\n  LINE2\n  LINE3")),
            ComposerScan::Draft(vec![
                "LINE1".to_string(),
                "LINE2".to_string(),
                "LINE3".to_string()
            ])
        );
    }

    #[test]
    fn codex_wrapped_draft_is_captured_as_rows() {
        let pane =
            codex_pane("› AAA BBB CCC DDD EEE FFF GGG HHH III JJJ KKK LLL MMM NNN\n  OOO PPP");
        assert_eq!(
            scan_composer_draft(ComposerAgent::Codex, &pane),
            ComposerScan::Draft(vec![
                "AAA BBB CCC DDD EEE FFF GGG HHH III JJJ KKK LLL MMM NNN".to_string(),
                "OOO PPP".to_string()
            ])
        );
    }

    #[test]
    fn codex_transcript_prompt_is_not_the_composer() {
        let pane = "› earlier submitted message\n\n  assistant reply\n\n› \n \n  GPT-6.1-Sol medium · Context 0% used · Fast off\n";
        assert_eq!(scan_composer_draft(ComposerAgent::Codex, pane), ComposerScan::Empty);
    }

    #[test]
    fn codex_without_status_footer_is_unrecognized() {
        let pane = "› LINE1\n  LINE2\n";
        assert_eq!(scan_composer_draft(ComposerAgent::Codex, pane), ComposerScan::Unrecognized);
    }

    #[test]
    fn claude_draft_and_empty_are_distinguished() {
        assert_eq!(
            scan_composer_draft(ComposerAgent::Claude, &claude_pane("❯ DRAFT_PROBE_XYZ ")),
            ComposerScan::Draft(vec!["DRAFT_PROBE_XYZ".to_string()])
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Claude, &claude_pane("❯      ")),
            ComposerScan::Empty
        );
        assert_eq!(
            scan_composer_draft(
                ComposerAgent::Claude,
                &claude_pane(
                    "❯ LINE1 \n  LINE2                                                        \n  LINE3   "
                )
            ),
            ComposerScan::Draft(vec![
                "LINE1".to_string(),
                "LINE2".to_string(),
                "LINE3".to_string()
            ])
        );
    }

    #[test]
    fn claude_without_rule_frame_is_unrecognized() {
        assert_eq!(
            scan_composer_draft(ComposerAgent::Claude, "❯ DRAFT\n"),
            ComposerScan::Unrecognized
        );
    }

    #[test]
    fn codebuddy_draft_and_empty_are_distinguished() {
        assert_eq!(
            scan_composer_draft(ComposerAgent::CodeBuddy, &codebuddy_pane("> DRAFT_PROBE_XYZ ")),
            ComposerScan::Draft(vec!["DRAFT_PROBE_XYZ".to_string()])
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::CodeBuddy, &codebuddy_pane(">  ")),
            ComposerScan::Empty
        );
        assert_eq!(
            scan_composer_draft(
                ComposerAgent::CodeBuddy,
                &codebuddy_pane("> LINE1\n  LINE2\n  LINE3 ")
            ),
            ComposerScan::Draft(vec![
                "LINE1".to_string(),
                "LINE2".to_string(),
                "LINE3".to_string()
            ])
        );
    }

    #[test]
    fn composer_codebuddy_live_suggestion_is_empty() {
        // s11390: the first suggested glyph is the inverse cursor, the rest dim.
        let pane = codebuddy_pane(
            "\x1b[38;5;188m>\x1b[39m \x1b[7m验\x1b[0;2m证回信已被对端确认收到\x1b[0m\n                 \x1b[2m↵ send\x1b[0m",
        );
        assert_eq!(scan_composer_draft(ComposerAgent::CodeBuddy, &pane), ComposerScan::Empty);
    }

    #[test]
    fn composer_codebuddy_multiline_live_suggestion_is_empty() {
        // s12455: CodeBuddy suggestion wraps across multiple lines; continuation rows are also dim.
        let pane = codebuddy_pane(
            "\x1b[38;5;188m>\x1b[39m \x1b[7m4\x1b[0;2m3-51 执行前重点核对 unwind 与 \x1b[0m        \x1b[2m↵ send\x1b[0m\n\x1b[0m  \x1b[2minsert_poison\x1b[0m",
        );
        assert_eq!(scan_composer_draft(ComposerAgent::CodeBuddy, &pane), ComposerScan::Empty);
    }

    #[test]
    fn composer_claude_multiline_live_suggestion_is_empty() {
        let pane = claude_pane(
            "❯ \x1b[2mfirst line of ghost suggestion\x1b[0m\n  \x1b[2msecond line of ghost suggestion\x1b[0m",
        );
        assert_eq!(scan_composer_draft(ComposerAgent::Claude, &pane), ComposerScan::Empty);
    }

    #[test]
    fn composer_suggestion_wording_can_be_real_draft() {
        for (agent, pane) in [
            (
                ComposerAgent::CodeBuddy,
                codebuddy_pane("> 保持待机等主侧日志\n                 \x1b[2m↵ send\x1b[0m"),
            ),
            (ComposerAgent::Claude, claude_pane("❯ 保持待机等主侧日志")),
        ] {
            assert_eq!(
                scan_composer_draft(agent, &pane),
                ComposerScan::Draft(vec!["保持待机等主侧日志".into()])
            );
        }
    }

    #[test]
    fn composer_styles_preserve_real_input_and_color_components() {
        for text in [
            "\x1b[38;5;2mZ\x1b[39m\x1b[7m \x1b[0m",
            "\x1b[38;2;2;7;22mZ\x1b[39m",
            "\x1b[7mZ\x1b[0m",
            "\x1b[2mghost\x1b[22mZ",
        ] {
            let pane = codebuddy_pane(&format!("> {text}"));
            let expected = if text.contains("ghost") {
                "ghostZ"
            } else {
                "Z"
            };
            assert_eq!(
                scan_composer_draft(ComposerAgent::CodeBuddy, &pane),
                ComposerScan::Draft(vec![expected.into()])
            );
        }
    }

    #[test]
    fn composer_dim_suggestion_with_cursor_and_style_reset() {
        let pane = claude_pane("❯ \x1b[2m保持待机等主侧日志\x1b[0m");
        assert_eq!(scan_composer_draft(ComposerAgent::Claude, &pane), ComposerScan::Empty);
        let pane = codebuddy_pane("> \x1b[2m建议文字\x1b[0m\n  REAL SECOND ROW");
        assert_eq!(
            scan_composer_draft(ComposerAgent::CodeBuddy, &pane),
            ComposerScan::Draft(vec!["REAL SECOND ROW".into()])
        );
    }

    #[test]
    fn clear_keystrokes_cover_every_row() {
        assert_eq!(composer_clear_keystrokes(0), "\u{15}");
        assert_eq!(composer_clear_keystrokes(1), "\u{15}");
        assert_eq!(composer_clear_keystrokes(3), "\u{15}\u{7f}\u{15}\u{7f}\u{15}");
    }

    #[test]
    fn agents_map_from_activity_labels() {
        let activity = |names: &[&str]| TerminalAgentActivity {
            agents: names.iter().map(|name| name.to_string()).collect(),
            descendant_agents: names.iter().map(|name| name.to_string()).collect(),
            orphaned_agents: Vec::new(),
        };
        assert_eq!(ComposerAgent::from_activity(&activity(&["Codex"])), Some(ComposerAgent::Codex));
        assert_eq!(
            ComposerAgent::from_activity(&activity(&["Claude"])),
            Some(ComposerAgent::Claude)
        );
        assert_eq!(
            ComposerAgent::from_activity(&activity(&["CodeBuddy"])),
            Some(ComposerAgent::CodeBuddy)
        );
        assert_eq!(ComposerAgent::from_activity(&activity(&["AGY"])), Some(ComposerAgent::Agy));
    }
}

#[cfg(test)]
mod agy_composer_tests {
    use super::*;

    fn agy_styled_pane(composer: &str) -> String {
        let rule = format!("\x1b[90m{}", "─".repeat(80));
        format!(
            "\x1b[31m⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h57m27s.\x1b[39m\n\
             Error ID: 84828f28-51ad-4ca2-a15a-b5d0eea1f810-498\n\
             {rule}\n\
             {composer}\n\
             {rule}\n\
             ? for shortcuts\x1b[39m       \x1b[33mauto\x1b[2m\x1b[39m · Orchestrator · Gemini 4 Neon · high\n"
        )
    }

    #[test]
    fn agy_composer_distinguishes_native_empty_input_from_draft() {
        for (body, expected) in [
            ("", ComposerScan::Empty),
            ("保留草稿", ComposerScan::Draft(vec!["保留草稿".into()])),
        ] {
            let pane = format!(
                "⚠ Individual quota reached. Please upgrade your\nsubscription to increase your limits.\n────────────────────\n> {body}\n────────────────────\n? for shortcuts     Claude Opus 4.6 (Thinking)\n"
            );
            assert_eq!(scan_composer_draft(ComposerAgent::Agy, &pane), expected);
        }
    }

    #[test]
    fn agy_composer_treats_bright_black_placeholder_as_empty_and_preserves_normal_draft() {
        let single_line = agy_styled_pane(
            "\x1b[94m>\x1b[39m \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m",
        );
        assert_eq!(scan_composer_draft(ComposerAgent::Agy, &single_line), ComposerScan::Empty);

        let wrapped_inherited = agy_styled_pane(
            "\x1b[94m>\x1b[39m \x1b[90mAuto mode: edits & safe commands\n  auto-approved (shift+tab to cycle)\x1b[39m",
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Agy, &wrapped_inherited),
            ComposerScan::Empty
        );

        let inverse_cursor = agy_styled_pane(
            "\x1b[94m>\x1b[39m \x1b[7mA\x1b[27m\x1b[90muto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m",
        );
        assert_eq!(scan_composer_draft(ComposerAgent::Agy, &inverse_cursor), ComposerScan::Empty);

        let typed_same_wording = agy_styled_pane(
            "\x1b[94m>\x1b[39m Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Agy, &typed_same_wording),
            ComposerScan::Draft(vec![
                "Auto mode: edits & safe commands auto-approved (shift+tab to cycle)".into()
            ])
        );

        let real_draft = agy_styled_pane("\x1b[94m>\x1b[39m 保留草稿");
        assert_eq!(
            scan_composer_draft(ComposerAgent::Agy, &real_draft),
            ComposerScan::Draft(vec!["保留草稿".into()])
        );
    }

    #[test]
    fn agy_feedback_prompt_detected_without_breaking_composer_draft_guards() {
        let rule = format!("\x1b[90m{}", "─".repeat(80));
        let survey_pane = format!(
            "{rule}\n\
             \x1b[94m>\x1b[39m 先提交部署 其它地方可能会更改\n\
             \x1b[31m⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h42m46s.\x1b[39m\n\
             \x1b[90mError ID: 9c81bac9-e022-4fdb-a9f6-efe824a530d5-431\x1b[39m\n\
             \n\
             \x1b[39m \x1b[1mHow's the CLI experience so far? Help us improve:\x1b[39m\n\
             \x1b[0m \x1b[94m[1] Good  [2] Fine  [3] Bad  [0] Skip\x1b[39m\n\
             \n\
             \x1b[90m? for shortcuts\x1b[39m                                          \x1b[33mauto\x1b[2m\x1b[39m · Orchestrator · Gemini 4 Neon · medium\n"
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Agy, &survey_pane),
            ComposerScan::Unrecognized
        );
        assert!(agy_has_feedback_prompt(&survey_pane));

        let narrow_wrapped = "⚠ Individual quota reached. Resets in 2h.\n\
             How's the CLI experience so far? Help us improv\n\
             [1] Good  [2] Fine  [3] Bad\n\
             [0] Skip\n";
        assert!(agy_has_feedback_prompt(narrow_wrapped));

        let draft_containing_survey =
            agy_styled_pane("\x1b[94m>\x1b[39m How's the CLI experience so far? [1] Good [0] Skip");
        assert_eq!(
            scan_composer_draft(ComposerAgent::Agy, &draft_containing_survey),
            ComposerScan::Draft(vec!["How's the CLI experience so far? [1] Good [0] Skip".into()])
        );
        assert!(!agy_has_feedback_prompt(&draft_containing_survey));

        let stale_survey_above_empty_composer = format!(
            "How's the CLI experience so far? Help us improve:\n\
             [1] Good  [2] Fine  [3] Bad  [0] Skip\n\
             {}",
            agy_styled_pane("\x1b[94m>\x1b[39m ")
        );
        assert_eq!(
            scan_composer_draft(ComposerAgent::Agy, &stale_survey_above_empty_composer),
            ComposerScan::Empty
        );
        assert!(!agy_has_feedback_prompt(&stale_survey_above_empty_composer));

        let draft_after_survey = "How's the CLI experience so far? Help us improve:\n\
             [1] Good  [2] Fine  [3] Bad  [0] Skip\n\
             > user draft\n";
        assert!(!agy_has_feedback_prompt(draft_after_survey));
    }
}
