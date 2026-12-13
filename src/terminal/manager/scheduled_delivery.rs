//! 终端定时消息投递流水线：界面预检、草稿隔离归档与恢复、受控归属核验及生产/离线统一 runner。

use std::{thread, time::Duration};

use anyhow::{Context, Result};
use sha2::{Digest, Sha256};
use tracing::warn;

use super::super::{
    TerminalManager, TerminalScheduledInputTask,
    tmux::{
        capture_tmux_visible_styled_pane_snapshot, capture_tmux_visible_text_pane_snapshot,
        send_tmux_buffer,
    },
};
use super::{
    COMPOSER_DRAFT_CLEAR_SETTLE, ComposerDraftIsolation, ComposerDraftStash,
    composer_draft::{self, ComposerAgent, ComposerScan, composer_clear_keystrokes},
    error_detection, prepare_terminal_message_body,
    scheduled_input::{self, DraftReceipt},
    terminal_message_delivery_count, terminal_message_paste_settle_delay,
};

/// Return false when a live queue banner makes a retry unsafe.
pub(in crate::terminal) fn submit_message_enter_unless_queued(
    snapshot: &str,
    mut enter: impl FnMut() -> Result<()>,
) -> Result<bool> {
    if snapshot
        .lines()
        .any(error_detection::is_terminal_queued_input_line)
    {
        return Ok(false);
    }
    enter()?;
    Ok(true)
}

/// Build the byte sequence written to the PTY for a scheduled paste.
///
/// Must stay byte-for-byte aligned with the frontend `prepareTerminalPasteText`
/// + `wrapBracketedTerminalPaste` path used by an immediate paste-and-send.
/// Codex/Claude are raw-mode TUIs: inside a bracketed paste region they treat
/// CR as the line separator, while a lone LF is left in the input buffer and
/// never advances the cursor / submits. The previous implementation normalized
/// internal line breaks to LF, so a scheduled multi-line paste produced only a
/// newline and was never submitted (only the trailing CR submit key worked for
/// single-line input). Internal breaks are now collapsed to CR, matching the
/// frontend, and the submit CR is emitted after the bracket end marker.
/// Submission is separate from body delivery: retries can never paste twice.
/// Native queue acceptance or rollout evidence confirms delivery, never a draft.
///
/// 父版本兼容提交路径：仅既有调用方/回归测试使用；生产 fire 走
/// run_scheduled_delivery 的同一 runner。
///
/// 边界：此路径把任意队列横幅当已收，是父版本 76171a46 继承语义，不是本
/// 任务新增，也不作为本任务原生收条证据。不新增测试固化该行为；runner 用
/// QueueAcceptanceSemantics::StopRetriesOnly，两者分列。
#[cfg(test)]
pub(in crate::terminal) fn submit_scheduled_message(
    queued: impl FnMut() -> Result<bool>,
    enter: impl FnMut() -> Result<()>,
    confirmed: impl FnMut() -> Result<bool>,
    wait: impl FnMut(),
) -> Result<&'static str> {
    match submit_scheduled_message_loop(
        QueueAcceptanceSemantics::LegacyAsReceipt,
        // legacy 兼容路径不做归属判定：父版本继承语义，单列、不扩生产。
        || Ok(ScheduledEnterDecision::Proceed),
        queued,
        enter,
        confirmed,
        wait,
    )? {
        ScheduledSubmitOutcome::Confirmed | ScheduledSubmitOutcome::QueuedAwaitingReceipt => {
            Ok("confirmed")
        }
        ScheduledSubmitOutcome::Pending => Ok("pending_confirmation"),
        ScheduledSubmitOutcome::Blocked { .. } => {
            unreachable!("an always-proceed decision never blocks a legacy submit")
        }
    }
}

/// 队列横幅语义：与原生 marker 收条分列。
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum QueueAcceptanceSemantics {
    /// 父版本继承：任意队列横幅即视为已收。仅用于兼容旧调用/测试，不作为
    /// 本任务关联证据，也不新增测试固化。
    LegacyAsReceipt,
    /// 本任务：队列横幅只停止多余 Enter，保留 pending；无本任务 marker
    /// 关联证据时绝不冒充原生 receipt（confirmed）。
    StopRetriesOnly,
}

/// 迟到 marker 只读核对的候选状态：仍保留的 agent_message 且状态未定，或
/// 被界面预检阻断（正文可能已写入、人工代提交）。历史定位失败绝不解释成
/// 「未投递」，只是本次不产生确认证据。
pub(super) fn scheduled_input_reconcile_candidate(task_type: &str, status: &str) -> bool {
    task_type == "agent_message"
        && matches!(
            status,
            "pending_confirmation" | "unknown" | "blocked_manual_action" | "unverified"
        )
}

/// 定时投递预检结果：Empty 与 OwnedBody 是不同状态，不能都叫「Clear」。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ScheduledDeliveryPreflight {
    /// 输入框为空（占位符/空白/ghost suggestion），无文本。正文写入前要求此态。
    Empty,
    /// 输入框文本与本次实际发送正文的受控身份完整一致（软换行/样式可解释）。
    /// 仅在正文写入之后允许，用于 Enter 前确认「本任务刚写入的正文」。
    OwnedBody,
    /// 画面里出现 AskUserQuestion/审批等选择框。
    SelectionDialog,
    /// 画面无法识别为已知 Agent 输入框，或 agent 身份与周期建立时不一致。
    Unrecognized,
    /// 输入框含非本任务文本（同 marker 前缀/后缀/中插、其它任务 marker、
    /// 外来夹字均归此类）。
    ForeignDraft,
    /// 无法证明完整归属：可见内容被截断/仅见尾部、比对不确定、或期望态失配
    /// （人工或其它自动写入介入）。一律停且可恢复。
    Uncertain,
}

impl ScheduledDeliveryPreflight {
    pub(super) fn reason(self) -> &'static str {
        match self {
            Self::Empty => "composer empty",
            Self::OwnedBody => "composer holds this task's exact body",
            Self::SelectionDialog => "selection dialog or approval prompt visible",
            Self::Unrecognized => "composer UI not recognizable or agent identity changed",
            Self::ForeignDraft => "composer holds text not written by this task",
            Self::Uncertain => {
                "composer ownership unproven (truncated, ambiguous, or cycle invalidated)"
            }
        }
    }
}

/// 带界面预检的提交结果。
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ScheduledSubmitOutcome {
    /// 原生 marker 计数超过基线：本任务关联证据。
    Confirmed,
    /// 队列横幅出现：只停止多余 Enter，保留 pending，不冒充原生收条。
    QueuedAwaitingReceipt,
    /// 有界 Enter 用尽仍无原生证据。
    Pending,
    /// 某次 Enter 前预检失败，后续 Enter 已停止。
    Blocked {
        preflight: ScheduledDeliveryPreflight,
    },
}

/// 一次投递周期的受控身份：不靠 contains(marker) 判断拥有，而是携带全文、
/// 唯一 marker 与 sha256，供可解释的完整内容比对。
#[derive(Debug, Clone)]
pub(super) struct ScheduledBodyIdentity {
    text: String,
    marker: String,
    digest: String,
}

impl ScheduledBodyIdentity {
    pub(super) fn new(task: &TerminalScheduledInputTask, text: &str) -> Self {
        let marker = if text.contains(&format!("[delivery:{}]", task.id)) {
            format!("[delivery:{}]", task.id)
        } else {
            format!("[scheduled:{}]", task.id)
        };
        Self {
            text: text.to_string(),
            marker,
            digest: hex::encode(Sha256::digest(text.as_bytes())),
        }
    }
    pub(super) fn text(&self) -> &str {
        &self.text
    }
    pub(super) fn marker(&self) -> &str {
        &self.marker
    }
    pub(super) fn digest(&self) -> &str {
        &self.digest
    }
}

/// 正文归属比对结果：解释为什么归/不归本任务。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum BodyOwnership {
    /// 完整内容一致（含软换行解释）。
    Owned,
    /// 只可见正文尾部/被截断：明确策略 = 不拥有、停止、可恢复。
    Truncated,
    /// 含外来文本或语义差异（前缀/后缀/中插、其它任务 marker、空白差异）。
    Foreign,
}

/// 软换行感知的完整内容比对。
///
/// 终端软换行不引入字符，但行尾/行首空白会被渲染裁剪（scan_composer_draft
/// 已剥离 SGR/ghost 样式并把续行收成纯文本行）。因此只允许行边界处
/// expected 中的单个空白字符被跳过；其余字符必须逐字相同，且 expected
/// 必须被完全消费。前缀/后缀/中插其它文字、其它任务 marker、多余空白都会
/// 导致不匹配。刻意不删除任何非边界空白，避免把语义不同的文本视为相同。
pub(super) fn soft_wrap_full_match(rows: &[String], expected: &str) -> bool {
    let expected_chars: Vec<char> = expected.chars().collect();
    let mut index = 0usize;
    for (row_index, row) in rows.iter().enumerate() {
        for ch in row.chars() {
            if index >= expected_chars.len() || expected_chars[index] != ch {
                return false;
            }
            index += 1;
        }
        if row_index + 1 < rows.len() {
            // 行边界：最多跳过 expected 中的 1 个空白（软换行裁剪）。
            if index < expected_chars.len() && expected_chars[index].is_whitespace() {
                index += 1;
                if index < expected_chars.len() && expected_chars[index].is_whitespace() {
                    return false;
                }
            }
        }
    }
    index == expected_chars.len()
}

/// 把 composer 草稿行与本次正文受控身份比对；不靠删空白、不靠 contains。
pub(super) fn classify_body_ownership(
    lines: &[String],
    identity: &ScheduledBodyIdentity,
) -> BodyOwnership {
    if soft_wrap_full_match(lines, identity.text()) {
        return BodyOwnership::Owned;
    }
    // 长消息只可见尾部时，明确判定为「无法证明完整归属」，不默认拥有。
    let visible = lines.concat();
    let visible_trimmed = visible.trim();
    let expected_trimmed = identity.text().trim();
    if !visible_trimmed.is_empty()
        && visible_trimmed.chars().count() < expected_trimmed.chars().count()
        && expected_trimmed.ends_with(visible_trimmed)
    {
        return BodyOwnership::Truncated;
    }
    BodyOwnership::Foreign
}

/// fire_scheduled_input_task 的内部结果：既有状态字符串、可见阻断或未知。
pub(super) enum ScheduledDeliveryOutcome {
    /// 正常终态；note 记录非收条语义（如队列横幅只停重试）或存档引用。
    Status { status: &'static str, note: String },
    /// 界面/归属预检阻断：任务保留、可见、可恢复。
    Blocked {
        stage: &'static str,
        reason: String,
        parked: Option<DraftReceipt>,
    },
    /// 副作用错误（部分写入可能已发生）：不自动重发，保留 parked 证据。
    Unknown {
        stage: &'static str,
        reason: String,
        parked: Option<DraftReceipt>,
    },
}

/// 去掉 CSI（含 SGR）转义序列，供选择框结构识别使用；输入框归属判定仍用
/// 带样式的原始画面（ghost suggestion 只能靠样式区分）。
fn strip_csi_sequences(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for next in chars.by_ref() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// 文本是否以编号选项开头（"1." / "2:" / "3)"），编号限 1-2 位数字。
fn line_starts_with_numbered_option(text: &str) -> bool {
    let trimmed = text.trim_start();
    let digit_len = trimmed.chars().take_while(|ch| ch.is_ascii_digit()).count();
    if digit_len == 0 || digit_len > 2 {
        return false;
    }
    let rest = &trimmed[digit_len..];
    matches!(rest.chars().next(), Some('.') | Some(':') | Some(')'))
}

/// 单行里 `\d{1,2}:` 后随空白符的选项 token 数；CodeBuddy 的评分/提问框
/// 把多个选项渲染在同一行（"1: Bad    2: Fine   3: Good   0: Dismiss"）。
fn colon_option_token_count(line: &str) -> usize {
    let chars: Vec<char> = line.chars().collect();
    let mut count = 0;
    let mut index = 0;
    while index < chars.len() {
        if chars[index].is_ascii_digit() {
            let start = index;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            if index - start <= 2
                && index + 1 < chars.len()
                && chars[index] == ':'
                && chars[index + 1].is_whitespace()
            {
                count += 1;
            }
        } else {
            index += 1;
        }
    }
    count
}

/// AskUserQuestion/审批选择框的结构化识别，只用于让自动投递“停”。
///
/// 覆盖三类真实渲染：
/// - 锚点短语（Claude Code/AGY 权限框、各 TUI 的选择提示）；
/// - 单行横向编号菜单（CodeBuddy 评分框："1: Bad  2: Fine  3: Good"）；
/// - 纵向编号菜单：带 ❯/> 光标的编号选中行 + 至少另一行编号选项。
///
/// 选择框可以叠加在看似正常的空输入框上方（真实事件即如此），所以本检查
/// 必须先于输入框归属判定执行。误判方向只能是“停”：宁可把罕见的编号
/// 列表草稿误判为选择框（任务可见、可人工恢复），也不能漏判后误 Enter。
/// "esc to cancel" 之类的忙碌提示不能作为锚点，否则正常忙碌期投递会被卡死。
pub(in crate::terminal) fn pane_has_selection_dialog(pane: &str, marker: &str) -> bool {
    const ANCHORS: &[&str] = &[
        "Do you want to proceed?",
        "Yes, and don't ask again",
        "Enter to select",
        "enter to select",
    ];
    let plain = strip_csi_sequences(pane);
    // 本任务刚写入的正文行不参与菜单结构判定：正文里的编号内容是数据，
    // 不是待用户选择的选项。选择框行不含 marker，依旧能被识别。
    let menu_lines: Vec<&str> = plain
        .lines()
        .filter(|line| !line.contains(marker))
        .collect();
    if menu_lines
        .iter()
        .any(|line| ANCHORS.iter().any(|anchor| line.contains(anchor)))
    {
        return true;
    }
    if menu_lines
        .iter()
        .any(|line| colon_option_token_count(line) >= 2)
    {
        return true;
    }
    let has_cursor_option = menu_lines.iter().any(|line| {
        let trimmed = line.trim_start();
        trimmed
            .strip_prefix('❯')
            .or_else(|| trimmed.strip_prefix('>'))
            .is_some_and(line_starts_with_numbered_option)
    });
    has_cursor_option
        && menu_lines
            .iter()
            .any(|line| line_starts_with_numbered_option(line))
}

/// 预检分类（纯函数，便于离线验收）：先看选择框，再看输入框归属。
/// 预检分类（纯函数，便于离线验收）：先看选择框，再看输入框归属。
/// 归属用受控身份的完整内容比对，不再用 squashed.contains(marker)。
pub(super) fn classify_scheduled_delivery_preflight(
    agent: Option<ComposerAgent>,
    pane: &str,
    identity: &ScheduledBodyIdentity,
) -> ScheduledDeliveryPreflight {
    if pane_has_selection_dialog(pane, identity.marker()) {
        return ScheduledDeliveryPreflight::SelectionDialog;
    }
    let Some(agent) = agent else {
        return ScheduledDeliveryPreflight::Unrecognized;
    };
    match composer_draft::scan_composer_draft(agent, pane) {
        ComposerScan::Empty => ScheduledDeliveryPreflight::Empty,
        ComposerScan::Unrecognized => ScheduledDeliveryPreflight::Unrecognized,
        ComposerScan::Draft(lines) => match classify_body_ownership(&lines, identity) {
            BodyOwnership::Owned => ScheduledDeliveryPreflight::OwnedBody,
            BodyOwnership::Truncated => ScheduledDeliveryPreflight::Uncertain,
            BodyOwnership::Foreign => ScheduledDeliveryPreflight::ForeignDraft,
        },
    }
}

/// Enter 前判定：只有完整 OwnedBody 可作为发送本次 Enter 的依据。
/// Empty 不是所有权证明——正文可能被消费但收条未落盘、被用户清掉或粘贴
/// 未呈现；此时只能只读查原生收条/queue，无收条即停止后续 Enter。
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ScheduledEnterDecision {
    /// 完整 OwnedBody（生产）或 legacy 无条件兼容：允许本次 Enter。
    Proceed,
    /// 只读发现本任务原生收条：结束，不再 Enter。
    Confirmed,
    /// 通用 queue 横幅：只停止多余 Enter，保留 pending。
    QueuedAwaitingReceipt,
    /// 归属/界面不成立或无收条的 Empty：停止后续 Enter。
    Blocked {
        preflight: ScheduledDeliveryPreflight,
    },
}

/// 有界提交循环（legacy 兼容路径与生产 runner 共用）。
/// 每次 Enter 前重新判定；队列横幅按 semantics 分列，不冒充原生收条。
#[cfg(test)]
pub(super) fn submit_scheduled_message_loop(
    semantics: QueueAcceptanceSemantics,
    mut decide: impl FnMut() -> Result<ScheduledEnterDecision>,
    mut queued: impl FnMut() -> Result<bool>,
    mut enter: impl FnMut() -> Result<()>,
    mut confirmed: impl FnMut() -> Result<bool>,
    mut wait: impl FnMut(),
) -> Result<ScheduledSubmitOutcome> {
    for attempt in 0..3 {
        if confirmed()? {
            return Ok(ScheduledSubmitOutcome::Confirmed);
        }
        match decide()? {
            ScheduledEnterDecision::Proceed => {}
            ScheduledEnterDecision::Confirmed => return Ok(ScheduledSubmitOutcome::Confirmed),
            ScheduledEnterDecision::QueuedAwaitingReceipt => {
                return Ok(queue_acceptance_outcome(semantics));
            }
            ScheduledEnterDecision::Blocked { preflight } => {
                return Ok(ScheduledSubmitOutcome::Blocked { preflight });
            }
        }
        // An older queued message cannot prove this new body was submitted;
        // only retries may be suppressed by its banner.
        if attempt > 0 && queued()? {
            return Ok(queue_acceptance_outcome(semantics));
        }
        enter()?;
        for _ in 0..20 {
            wait();
            if queued()? {
                return Ok(queue_acceptance_outcome(semantics));
            }
            if confirmed()? {
                return Ok(ScheduledSubmitOutcome::Confirmed);
            }
        }
    }
    Ok(ScheduledSubmitOutcome::Pending)
}

#[cfg(test)]
fn queue_acceptance_outcome(semantics: QueueAcceptanceSemantics) -> ScheduledSubmitOutcome {
    match semantics {
        QueueAcceptanceSemantics::LegacyAsReceipt => ScheduledSubmitOutcome::Confirmed,
        QueueAcceptanceSemantics::StopRetriesOnly => ScheduledSubmitOutcome::QueuedAwaitingReceipt,
    }
}

/// 迟到 marker 只读核对：只查询历史，不写正文/Enter/清空。
/// 历史定位失败返回 Err，绝不解释成「未投递」。
pub(super) fn reconcile_late_marker(
    io: &dyn ScheduledDeliveryIo,
    session_id: &str,
    marker: &str,
    baseline: usize,
) -> Result<bool> {
    Ok(io.delivery_count(session_id, marker)? > baseline)
}

pub(super) fn best_effort_composer_draft(
    isolate: impl FnOnce() -> Result<ComposerDraftIsolation>,
) -> Option<ComposerDraftStash> {
    match isolate() {
        Ok(ComposerDraftIsolation::Stashed(stash)) => Some(stash),
        Ok(ComposerDraftIsolation::Clear | ComposerDraftIsolation::Unrecognized) => None,
        Ok(ComposerDraftIsolation::ClearFailed) => {
            warn!("composer draft extraction incomplete; sending message once without restore");
            None
        }
        Err(error) => {
            warn!("composer draft extraction failed; sending message once: {error}");
            None
        }
    }
}

// ===================== 内部 I/O 适配：生产 / 离线唯一 runner =====================

/// 把 fire 路径上所有会触碰终端/历史/草稿的操作收敛到一处。生产
/// `ProductionScheduledIo` 与离线 fake 共用 `run_scheduled_delivery`；
/// 不复制状态机、不新增对外 API、不改鉴权/前端/历史数据。
pub(super) trait ScheduledDeliveryIo {
    /// 带样式可见 pane（composer 归属与选择框识别）。
    fn styled_snapshot(&self, session: &str) -> Result<String>;
    /// 纯文本可见 pane（队列横幅识别）。
    fn text_snapshot(&self, session: &str) -> Result<String>;
    /// 当前会话的 composer agent 身份。
    fn detect_agent(&self, session: &str) -> Option<ComposerAgent>;
    /// rollout 中该 marker 出现次数；定位失败必须 Err，不得当 0 解释成未投递。
    fn delivery_count(&self, session: &str, marker: &str) -> Result<usize>;
    /// 写正文（一次）。
    fn write_body(&self, session: &str, data: String) -> Result<()>;
    /// 语义 Enter（一次）。
    fn write_enter(&self, session: &str) -> Result<()>;
    /// 破坏性清空按键。
    fn write_clear(&self, session: &str, keys: &str) -> Result<()>;
    /// 破坏性清空前的原子存档（写入 + 回读核验）。失败必须零清空。
    fn save_draft(&self, receipt: &DraftReceipt, text: &str) -> Result<()>;
    /// 回读存档，用于恢复与核验。
    fn read_draft(&self, receipt: &DraftReceipt) -> Result<Option<String>>;
    /// 确认安全写回后移除存档；blocked/unknown 不调用以保留证据。
    fn remove_draft(&self, receipt: &DraftReceipt) -> Result<()>;
    /// 把草稿写回输入框，绝不带 Enter。
    fn restore_draft(&self, session: &str, text: &str) -> Result<()>;
    /// 等待（离线 fake 可 no-op）。
    fn sleep(&self, duration: Duration);
}

/// 生产实现：直接复用 TerminalManager 既有 I/O，不新增终端能力。
/// 调用方（`fire_scheduled_input_task_group`）在进入 `run_scheduled_delivery`
/// 前持有 `session_send_lock`，把整个 `isolate -> body -> settle -> enter ->
/// confirm -> restore` 周期与立即消息、斜杠命令、continue 及自动续发串行化；
/// `ProductionScheduledIo` 通过 `_send_guard` 借用确保该锁在整个周期内持续持有。
/// 未经该锁的 `TerminalManager::send_session_input` 等底层写入及用户手工打字
/// 仍不在锁内，因此不作绝对原子保证——见 `DeliveryCycle` 注释。
pub(super) struct ProductionScheduledIo<'a> {
    pub(super) manager: &'a TerminalManager,
    pub(super) _send_guard: &'a std::sync::MutexGuard<'a, ()>,
}

impl ScheduledDeliveryIo for ProductionScheduledIo<'_> {
    fn styled_snapshot(&self, session: &str) -> Result<String> {
        Ok(String::from_utf8_lossy(&capture_tmux_visible_styled_pane_snapshot(session)?)
            .into_owned())
    }
    fn text_snapshot(&self, session: &str) -> Result<String> {
        Ok(
            String::from_utf8_lossy(&capture_tmux_visible_text_pane_snapshot(session)?)
                .into_owned(),
        )
    }
    fn detect_agent(&self, session: &str) -> Option<ComposerAgent> {
        self.manager.session_composer_agent(session)
    }
    fn delivery_count(&self, session: &str, marker: &str) -> Result<usize> {
        let entries = self.manager.session_agent_rollout_history(session)?;
        Ok(entries
            .as_deref()
            .map(|entries| terminal_message_delivery_count(entries, marker))
            .unwrap_or(0))
    }
    fn write_body(&self, session: &str, data: String) -> Result<()> {
        self.manager.send_session_input(session, data)
    }
    fn write_enter(&self, session: &str) -> Result<()> {
        self.manager.send_session_enter_key(session)
    }
    fn write_clear(&self, session: &str, keys: &str) -> Result<()> {
        self.manager
            .write_session_input_inner(session, keys.to_string(), false)
    }
    fn save_draft(&self, receipt: &DraftReceipt, text: &str) -> Result<()> {
        let path = scheduled_input::scheduled_drafts_path(&self.manager.scheduled_input_file);
        scheduled_input::save_scheduled_draft(&path, receipt, text)?;
        // 同时保留用户可手工粘贴的 tmux buffer（task/session 隔离名）；
        // 错误不吞，失败即视为存档失败、调用方零清空。
        send_tmux_buffer(receipt.session_id(), receipt.buffer(), text)
            .with_context(|| format!("park draft into tmux buffer {} failed", receipt.buffer()))?;
        Ok(())
    }
    fn read_draft(&self, receipt: &DraftReceipt) -> Result<Option<String>> {
        let path = scheduled_input::scheduled_drafts_path(&self.manager.scheduled_input_file);
        scheduled_input::load_scheduled_draft(&path, receipt)
    }
    fn remove_draft(&self, receipt: &DraftReceipt) -> Result<()> {
        let path = scheduled_input::scheduled_drafts_path(&self.manager.scheduled_input_file);
        scheduled_input::remove_scheduled_draft(&path, receipt)
    }
    fn restore_draft(&self, session: &str, text: &str) -> Result<()> {
        let body = prepare_terminal_message_body(text, true);
        self.manager.write_session_input_inner(session, body, false)
    }
    fn sleep(&self, duration: Duration) {
        thread::sleep(duration);
    }
}

/// 本周期输入操作的期望态序列（Initial/ClearedEmpty/OwnedBody）。这不是
/// 外部输入代际或序列号：只有外部写入导致下一次实时预检观测与期望失配
/// 时本周期才失效；与期望态一致的外部写入无法被该机制识别。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExpectedComposer {
    Initial,
    ClearedEmpty,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PreflightPhase {
    BeforeIsolate,
    BeforeRestore,
}

/// 一次投递周期：受控身份 + agent 类别（ComposerAgent）比对 + 期望态序列
/// + parked 证据。agent 比对只识别类别变化，不识别同类别下的进程重启或
/// 会话代际切换。
struct DeliveryCycle<'a> {
    io: &'a dyn ScheduledDeliveryIo,
    session_id: &'a str,
    task_id: &'a str,
    identity: &'a ScheduledBodyIdentity,
    stage: &'a std::cell::Cell<&'static str>,
    agent: std::cell::Cell<Option<ComposerAgent>>,
    expected: std::cell::Cell<ExpectedComposer>,
    parked: std::cell::RefCell<Option<DraftReceipt>>,
}

impl<'a> DeliveryCycle<'a> {
    /// Native/unknown TUIs use ordinary terminal input. Composer parsing and
    /// receipt availability must not gate their first submission.
    fn run_generic(&self, text: &str) -> Result<ScheduledDeliveryOutcome> {
        let baseline = self
            .io
            .delivery_count(self.session_id, self.identity.marker());
        self.stage.set("body");
        self.io
            .write_body(self.session_id, prepare_terminal_message_body(text, true))?;
        self.io
            .sleep(terminal_message_paste_settle_delay(text, true));
        if let Ok(baseline) = &baseline {
            if matches!(
                reconcile_late_marker(self.io, self.session_id, self.identity.marker(), *baseline),
                Ok(true)
            ) {
                return Ok(ScheduledDeliveryOutcome::Status {
                    status: "confirmed",
                    note: String::new(),
                });
            }
        }
        self.stage.set("enter");
        self.io.write_enter(self.session_id)?;
        self.stage.set("confirm");
        let mut note =
            "generic terminal delivery: body and Enter written once; native receipt not observed"
                .to_string();
        match baseline {
            Ok(baseline) => {
                for _ in 0..5 {
                    self.io.sleep(Duration::from_millis(100));
                    match reconcile_late_marker(
                        self.io,
                        self.session_id,
                        self.identity.marker(),
                        baseline,
                    ) {
                        Ok(true) => {
                            return Ok(ScheduledDeliveryOutcome::Status {
                                status: "confirmed",
                                note: String::new(),
                            });
                        }
                        Ok(false) => {}
                        Err(error) => {
                            note.push_str(&format!("; receipt lookup failed: {error}"));
                            break;
                        }
                    }
                }
            }
            Err(error) => note.push_str(&format!("; receipt baseline unavailable: {error}")),
        }
        let status = if self.queue_banner().unwrap_or(false) {
            note.push_str("; queue banner observed; native receipt NOT confirmed");
            "pending_confirmation"
        } else {
            "unverified"
        };
        Ok(ScheduledDeliveryOutcome::Status { status, note })
    }

    fn blocked(&self, stage: &'static str, reason: impl Into<String>) -> ScheduledDeliveryOutcome {
        ScheduledDeliveryOutcome::Blocked {
            stage,
            reason: format!("body_sha256={}; {}", &self.identity.digest()[..16], reason.into()),
            parked: self.parked.borrow().clone(),
        }
    }

    fn unknown(&self, reason: String) -> ScheduledDeliveryOutcome {
        ScheduledDeliveryOutcome::Unknown {
            stage: self.stage.get(),
            reason,
            parked: self.parked.borrow().clone(),
        }
    }

    /// 实时预检：核同一 session/agent 类别 + 界面 + 归属 + 期望态。
    /// 快照检查不声称消灭所有竞争：快照在获 session_send_lock 之前取得，
    /// 等待同锁期间状态同样可能变化；除已消除的准备步骤后无检查窗口外，
    /// 快照与实际写入之间的竞争窗口始终存在。
    fn preflight(&self, phase: PreflightPhase) -> Result<ScheduledDeliveryPreflight> {
        let pane = self.io.styled_snapshot(self.session_id)?;
        let agent = self.io.detect_agent(self.session_id);
        match self.agent.get() {
            None => self.agent.set(agent),
            Some(locked) if agent != Some(locked) => {
                return Ok(ScheduledDeliveryPreflight::Unrecognized);
            }
            Some(_) => {}
        }
        let classified = classify_scheduled_delivery_preflight(agent, &pane, self.identity);
        let ok = match phase {
            PreflightPhase::BeforeIsolate => matches!(
                classified,
                ScheduledDeliveryPreflight::Empty | ScheduledDeliveryPreflight::ForeignDraft
            ),
            PreflightPhase::BeforeRestore => classified == ScheduledDeliveryPreflight::Empty,
        };
        if ok {
            Ok(classified)
        } else {
            // 期望态失配：可能是正文写入后外部介入，或正文写入前的意外状态。
            Ok(ScheduledDeliveryPreflight::Uncertain)
        }
    }

    fn queue_banner(&self) -> Result<bool> {
        let pane = self.io.text_snapshot(self.session_id)?;
        Ok(pane
            .lines()
            .any(error_detection::is_terminal_queued_input_line))
    }

    /// 破坏性清空前先安全存档；保存失败零清空；清空/scan 任何错误保留
    /// parked 证据与可见状态。成功清空后把期望态推进到 ClearedEmpty。
    ///
    /// 归属核验：存档 A 之后、每次破坏性清空之前，必须核同一 agent、无弹窗、
    /// composer 可识别，且待删字节与已持久核验的原件逐字节一致；内容已变化
    /// 或无法证明即停，保留 A、0 clear。只做单次清空：清空后非 Empty（无论
    /// 残余还是新稿 B）一律停止，不二次清空未知内容。
    fn isolate_draft(&self) -> Result<Option<ScheduledDeliveryOutcome>> {
        let pane = self.io.styled_snapshot(self.session_id)?;
        let Some(agent) = self
            .agent
            .get()
            .or_else(|| self.io.detect_agent(self.session_id))
        else {
            return Ok(Some(
                self.blocked(
                    "isolate",
                    "cannot identify composer agent for draft archive; 0 clear",
                ),
            ));
        };
        let lines = match composer_draft::scan_composer_draft(agent, &pane) {
            ComposerScan::Draft(lines) => lines,
            _ => {
                return Ok(Some(
                    self.blocked("isolate", "draft disappeared before archive; 0 clear"),
                ));
            }
        };
        let text = lines.join("\n");
        let receipt = DraftReceipt::new(self.session_id, self.task_id, &text);
        if let Err(error) = self.io.save_draft(&receipt, &text) {
            return Ok(Some(self.blocked(
                "isolate",
                format!("draft archive save failed; 0 clear / 0 body / 0 Enter: {error}"),
            )));
        }
        *self.parked.borrow_mut() = Some(receipt);

        // 破坏性清空前最终核验：存档后到清空之间界面可能已变（用户改稿、
        // 弹窗、agent 切换），待删字节必须与已存档原件一致才允许清空。
        let check = self.io.styled_snapshot(self.session_id)?;
        if self.io.detect_agent(self.session_id) != Some(agent) {
            return Ok(Some(self.blocked(
                "isolate",
                "agent identity changed before draft clear; original archived, 0 clear",
            )));
        }
        if pane_has_selection_dialog(&check, self.identity.marker()) {
            return Ok(Some(self.blocked(
                "isolate",
                "selection dialog appeared before draft clear; original archived, 0 clear",
            )));
        }
        match composer_draft::scan_composer_draft(agent, &check) {
            ComposerScan::Empty => {
                // 草稿已消失：无需破坏性清空。
                self.expected.set(ExpectedComposer::ClearedEmpty);
                return Ok(None);
            }
            ComposerScan::Draft(current) if current.join("\n") == text => {}
            _ => {
                return Ok(Some(self.blocked(
                    "isolate",
                    "composer content changed or unrecognized after archive; original archived, 0 clear / 0 body / 0 Enter",
                )));
            }
        }

        // 单次破坏性清空；清空后非 Empty 即停（残余或新稿都不二次清空）。
        let keys = composer_clear_keystrokes(lines.len());
        if let Err(error) = self.io.write_clear(self.session_id, &keys) {
            return Ok(Some(self.blocked(
                "isolate",
                format!("draft clear write failed; original archived: {error}"),
            )));
        }
        self.io.sleep(COMPOSER_DRAFT_CLEAR_SETTLE);
        // scan 错误（含 snapshot Err）保留 parked 证据并交周期兜底成 Unknown。
        let scanned = self.io.styled_snapshot(self.session_id)?;
        if self.io.detect_agent(self.session_id) != Some(agent) {
            return Ok(Some(self.blocked(
                "isolate",
                "agent identity changed during draft clear; original archived, no further clear",
            )));
        }
        if pane_has_selection_dialog(&scanned, self.identity.marker()) {
            return Ok(Some(self.blocked(
                "isolate",
                "selection dialog appeared after draft clear; original archived, no further clear / 0 body / 0 Enter",
            )));
        }
        match composer_draft::scan_composer_draft(agent, &scanned) {
            ComposerScan::Empty => {
                self.expected.set(ExpectedComposer::ClearedEmpty);
                Ok(None)
            }
            _ => Ok(Some(self.blocked(
                "isolate",
                "composer not empty after single clear; original archived, no further clear / 0 body / 0 Enter",
            ))),
        }
    }

    /// 恢复阶段：仅安全清晰的普通空框、无上方弹窗、同一身份才写回；
    /// blocked/unknown 不自动还原、保留 parked 证据；无自动 Enter。
    ///
    /// 顺序：先读并验证原件（重算正文 hash，与凭据一致才可恢复），紧邻写回
    /// 前再核 agent/界面/Empty（读取期间界面可能已变）。写回返回 Ok 不单独
    /// 触发删除：仅当可识别界面完整呈现所存原文且身份一致才移除持久原件；
    /// 截断/未知/写回未呈现/注入新稿均保留 parked 引用。
    /// 返回 Some(error) 表示尝试恢复但未完成（原件仍在存档）。
    fn maybe_restore(&self, normal: bool) -> Option<String> {
        let receipt = self.parked.borrow().clone()?;
        if !normal {
            return None; // blocked/unknown：保留证据，不写回
        }
        self.stage.set("restore");
        // 先读并验证原件；读取失败/缺失/正文 hash 与凭据不符都保留证据。
        let text = match self.io.read_draft(&receipt) {
            Ok(Some(text)) => text,
            Ok(None) => return Some("restore: archived draft missing; not written back".into()),
            Err(error) => return Some(format!("restore: draft read/verify failed: {error}")),
        };
        if hex::encode(Sha256::digest(text.as_bytes())) != receipt.digest() {
            return Some(
                "restore: archived draft hash mismatch with receipt; not written back".into(),
            );
        }
        // 紧邻写回再核 agent/界面/Empty。
        let pane = match self.io.styled_snapshot(self.session_id) {
            Ok(pane) => pane,
            Err(error) => return Some(format!("restore preflight snapshot failed: {error}")),
        };
        let agent = self.io.detect_agent(self.session_id);
        if let Some(locked) = self.agent.get() {
            if agent != Some(locked) {
                return Some("restore preflight: agent identity changed".into());
            }
        }
        // 显式核对上方 selection dialog（除 ComposerScan::Empty 之外）。
        if pane_has_selection_dialog(&pane, self.identity.marker()) {
            return Some(
                "restore preflight: selection dialog visible; draft not written back".into(),
            );
        }
        if self.preflight(PreflightPhase::BeforeRestore).ok()
            != Some(ScheduledDeliveryPreflight::Empty)
        {
            return Some(
                "restore preflight: composer not safely empty; draft not written back".into(),
            );
        }
        if let Err(error) = self.io.restore_draft(self.session_id, &text) {
            return Some(format!("restore: draft write-back failed: {error}"));
        }
        // 写回 Ok 不单独触发删除：复核界面完整呈现所存原文且身份一致。
        let presented = match self.io.styled_snapshot(self.session_id) {
            Ok(after) => {
                let current_agent = self.io.detect_agent(self.session_id);
                current_agent == agent
                    && current_agent.is_some_and(|a| {
                        match composer_draft::scan_composer_draft(a, &after) {
                            ComposerScan::Draft(lines) => soft_wrap_full_match(&lines, &text),
                            _ => false,
                        }
                    })
            }
            Err(_) => false,
        };
        if !presented {
            return Some(
                "restore verify: archived draft not fully presented or identity changed; archive retained"
                    .into(),
            );
        }
        match self.io.remove_draft(&receipt) {
            Ok(()) => {
                *self.parked.borrow_mut() = None;
                None
            }
            Err(error) => {
                Some(format!("restore: draft written back but archive cleanup failed: {error}"))
            }
        }
    }

    /// 周期主流程；返回 Err 时由 run_scheduled_delivery 兜底成 Unknown。
    fn run(
        &self,
        task: &TerminalScheduledInputTask,
        text: &str,
    ) -> Result<ScheduledDeliveryOutcome> {
        let guarded = task.task_type == "agent_message" && task.send_enter;
        if !guarded {
            // 非 agent_message / 不按 Enter：保持父版本行为，无预检、无隔离。
            self.stage.set("body");
            let body = if task.task_type == "agent_message" {
                prepare_terminal_message_body(text, true)
            } else {
                scheduled_input_body(task)
            };
            self.io.write_body(self.session_id, body)?;
            if !task.send_enter {
                return Ok(ScheduledDeliveryOutcome::Status {
                    status: "written",
                    note: String::new(),
                });
            }
            self.io
                .sleep(terminal_message_paste_settle_delay(text, true));
            self.stage.set("enter");
            self.io.write_enter(self.session_id)?;
            return Ok(ScheduledDeliveryOutcome::Status {
                status: "unverified",
                note: String::new(),
            });
        }

        // Draft isolation is advisory for every Agent, including Codex ghost
        // suggestions and unknown TUIs. Keep extraction diagnostics, but never
        // withhold the first body / Enter because parsing or clearing failed.
        self.stage.set("isolate");
        let extraction = match self.preflight(PreflightPhase::BeforeIsolate) {
            Ok(ScheduledDeliveryPreflight::Empty) => None,
            Ok(ScheduledDeliveryPreflight::ForeignDraft) => match self.isolate_draft() {
                Ok(None) => None,
                Ok(Some(outcome)) => {
                    let diagnostic = scheduled_outcome_to_status(&outcome)
                        .1
                        .replace(" / 0 body / 0 Enter", "");
                    Some(format!(
                        "draft extraction incomplete; continuing submission: {diagnostic}"
                    ))
                }
                Err(error) => Some(format!("draft extraction failed; continuing: {error}")),
            },
            Ok(other) => Some(format!("draft extraction skipped; continuing: {}", other.reason())),
            Err(error) => Some(format!("draft extraction unavailable; continuing: {error}")),
        };
        let extracted = self.expected.get() == ExpectedComposer::ClearedEmpty;
        let mut outcome = self.run_generic(text)?;
        if let ScheduledDeliveryOutcome::Status { note, .. } = &mut outcome {
            if let Some(diagnostic) = extraction {
                if !note.is_empty() {
                    note.push_str("; ");
                }
                note.push_str(&diagnostic);
            }
        }

        // 5) 恢复阶段（同一 runner 内，fake 可观测）。
        let normal = matches!(outcome, ScheduledDeliveryOutcome::Status { .. });
        let restore_error = self.maybe_restore(normal && extracted);
        if let ScheduledDeliveryOutcome::Status { note, .. } = &mut outcome {
            if let Some(error) = restore_error {
                if !note.is_empty() {
                    note.push_str("; ");
                }
                note.push_str(&error);
            }
            if let Some(receipt) = self.parked.borrow().as_ref() {
                if !note.is_empty() {
                    note.push_str("; ");
                }
                note.push_str(&receipt.reference());
            }
        }
        Ok(outcome)
    }
}

/// 生产 fire 与离线 fake 共用的唯一 runner。副作用错误统一兜底成 Unknown，
/// 保留 stage 与 parked 证据，不自动重发正文/Enter。
pub(super) fn run_scheduled_delivery(
    io: &dyn ScheduledDeliveryIo,
    task: &TerminalScheduledInputTask,
    text: &str,
    identity: &ScheduledBodyIdentity,
    stage: &std::cell::Cell<&'static str>,
) -> ScheduledDeliveryOutcome {
    let cycle = DeliveryCycle {
        io,
        session_id: &task.session_id,
        task_id: &task.id,
        identity,
        stage,
        agent: std::cell::Cell::new(None),
        expected: std::cell::Cell::new(ExpectedComposer::Initial),
        parked: std::cell::RefCell::new(None),
    };
    match cycle.run(task, text) {
        Ok(outcome) => outcome,
        Err(error) => cycle.unknown(error.to_string()),
    }
}

fn parked_suffix(parked: &Option<DraftReceipt>) -> String {
    parked
        .as_ref()
        .map(|receipt| format!("; {}", receipt.reference()))
        .unwrap_or_default()
}

/// 把 runner 结果映射成已有 status/last_error 字段契约，不改既有字段语义。
pub(super) fn scheduled_outcome_to_status(outcome: &ScheduledDeliveryOutcome) -> (String, String) {
    match outcome {
        ScheduledDeliveryOutcome::Status { status, note } => ((*status).to_string(), note.clone()),
        ScheduledDeliveryOutcome::Blocked {
            stage,
            reason,
            parked,
        } => (
            "blocked_manual_action".to_string(),
            format!("stage={stage}: {reason}{}", parked_suffix(parked)),
        ),
        ScheduledDeliveryOutcome::Unknown {
            stage,
            reason,
            parked,
        } => (
            "unknown".to_string(),
            format!("stage={stage}: {reason}{}", parked_suffix(parked)),
        ),
    }
}

pub(in crate::terminal) fn scheduled_input_body(task: &TerminalScheduledInputTask) -> String {
    let is_multiline = task.text.contains('\n') || task.text.contains('\r');
    // Mirror frontend prepareTerminalPasteText: CRLF, lone CR and lone LF
    // all collapse to a single CR so the bracketed region uses CR line breaks.
    let prepared = task.text.replace("\r\n", "\r").replace('\n', "\r");
    if is_multiline {
        format!("\u{1b}[200~{prepared}\u{1b}[201~")
    } else {
        prepared
    }
}
