use super::scheduled_delivery::{
    BodyOwnership, QueueAcceptanceSemantics, ScheduledDeliveryIo, ScheduledDeliveryPreflight,
    ScheduledEnterDecision, ScheduledSubmitOutcome, classify_body_ownership,
    classify_scheduled_delivery_preflight, reconcile_late_marker, soft_wrap_full_match,
    submit_scheduled_message_loop,
};
use super::scheduled_input::DraftReceipt;
use super::*;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, VecDeque};

const SESSION: &str = "s1";

fn rule() -> String {
    "─".repeat(110)
}

fn frame(composer: &str) -> String {
    format!("header\n\n{}\n{}\n{}\n⏵⏵ bypass permissions on\n", rule(), composer, rule())
}

fn empty_pane() -> String {
    frame(">  ")
}

fn owned_pane(text: &str) -> String {
    frame(&format!("> {text}"))
}

fn foreign_pane(text: &str) -> String {
    frame(&format!("> {text}"))
}

/// 选择框（CodeBuddy 评分/AskUserQuestion 风格）叠加在空输入框上方。
fn dialog_pane() -> String {
    format!(
        "output\n● How is CodeBuddy doing this session? (optional)\n  1: Bad    2: Fine   3: Good   0: Dismiss\n{}\n>  \n{}\nfooter\n",
        rule(),
        rule()
    )
}

fn task(id: &str, text: &str) -> TerminalScheduledInputTask {
    TerminalScheduledInputTask {
        status: String::new(),
        last_error: String::new(),
        id: id.to_string(),
        session_id: SESSION.to_string(),
        terminal_name: String::new(),
        due_at_millis: 0,
        created_at_millis: 0,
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

fn body_text(task: &TerminalScheduledInputTask) -> String {
    format!(
        "[scheduled:{}] {}",
        task.id,
        task.text.split_whitespace().collect::<Vec<_>>().join(" ")
    )
}

fn identity(task: &TerminalScheduledInputTask, text: &str) -> ScheduledBodyIdentity {
    ScheduledBodyIdentity::new(task, text)
}

fn unwrap_body(data: &str) -> String {
    data.strip_prefix("\u{1b}[200~")
        .and_then(|rest| rest.strip_suffix("\u{1b}[201~"))
        .unwrap_or(data)
        .to_string()
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum View {
    Empty,
    Raw(String),
    Owned(String),
    Foreign(String),
    Dialog,
    SnapshotError,
    Unrecognized,
}

#[derive(Default)]
struct Counts {
    body: usize,
    enter: usize,
    clear: usize,
    restore: usize,
    save: usize,
    read: usize,
    remove: usize,
}

/// 记录副作用并提供可脚本化 pane 的最小内部 I/O 设备；不复制 runner 状态机。
struct FakeScheduledIo {
    view: RefCell<View>,
    counts: RefCell<Counts>,
    archives: RefCell<HashMap<String, String>>,
    agent: Cell<Option<ComposerAgent>>,
    agent_after_body: Cell<Option<ComposerAgent>>,
    agent_after_enter: Cell<Option<ComposerAgent>>,
    agent_after_save: Cell<Option<ComposerAgent>>,
    marker_count: Cell<usize>,
    late_marker_after_baseline: Cell<Option<usize>>,
    queue: Cell<bool>,
    save_fails: Cell<bool>,
    clear_write_fails: Cell<bool>,
    receipt_fails: Cell<bool>,
    body_write_fails: Cell<bool>,
    enter_write_fails: Cell<bool>,
    tamper_archive_on_read: Cell<bool>,
    restore_not_presented: Cell<bool>,
    agent_after_read: Cell<Option<ComposerAgent>>,
    after_save: RefCell<VecDeque<View>>,
    after_read: RefCell<VecDeque<View>>,
    after_body: RefCell<VecDeque<View>>,
    after_clear: RefCell<VecDeque<View>>,
    after_enter: RefCell<VecDeque<View>>,
    after_enter_marker: RefCell<VecDeque<usize>>,
}

impl FakeScheduledIo {
    fn new(view: View) -> Self {
        Self {
            view: RefCell::new(view),
            counts: RefCell::new(Counts::default()),
            archives: RefCell::new(HashMap::new()),
            // Keep strict-path regressions on a strict adapter. CodeBuddy's
            // public delivery policy is covered separately below.
            agent: Cell::new(Some(ComposerAgent::Agy)),
            agent_after_body: Cell::new(None),
            agent_after_enter: Cell::new(None),
            agent_after_save: Cell::new(None),
            marker_count: Cell::new(0),
            late_marker_after_baseline: Cell::new(None),
            queue: Cell::new(false),
            save_fails: Cell::new(false),
            clear_write_fails: Cell::new(false),
            receipt_fails: Cell::new(false),
            body_write_fails: Cell::new(false),
            enter_write_fails: Cell::new(false),
            tamper_archive_on_read: Cell::new(false),
            restore_not_presented: Cell::new(false),
            agent_after_read: Cell::new(None),
            after_save: RefCell::new(VecDeque::new()),
            after_read: RefCell::new(VecDeque::new()),
            after_body: RefCell::new(VecDeque::new()),
            after_clear: RefCell::new(VecDeque::new()),
            after_enter: RefCell::new(VecDeque::new()),
            after_enter_marker: RefCell::new(VecDeque::new()),
        }
    }

    fn counts(&self) -> Counts {
        let counts = self.counts.borrow();
        Counts {
            body: counts.body,
            enter: counts.enter,
            clear: counts.clear,
            restore: counts.restore,
            save: counts.save,
            read: counts.read,
            remove: counts.remove,
        }
    }

    fn archived(&self, buffer: &str) -> Option<String> {
        self.archives.borrow().get(buffer).cloned()
    }
}

impl ScheduledDeliveryIo for FakeScheduledIo {
    fn styled_snapshot(&self, _session: &str) -> Result<String> {
        Ok(match &*self.view.borrow() {
            View::SnapshotError => anyhow::bail!("injected snapshot failure"),
            View::Empty => empty_pane(),
            View::Raw(text) => text.clone(),
            View::Owned(text) => owned_pane(text),
            View::Foreign(text) => foreign_pane(text),
            View::Dialog => dialog_pane(),
            // 无横线框/提示符：scan_composer_draft 判 Unrecognized。
            View::Unrecognized => "plain output\nno composer frame here\n".to_string(),
        })
    }
    fn text_snapshot(&self, _session: &str) -> Result<String> {
        Ok(if self.queue.get() {
            "Messages to be submitted at end of turn".to_string()
        } else {
            "working".to_string()
        })
    }
    fn detect_agent(&self, _session: &str) -> Option<ComposerAgent> {
        self.agent.get()
    }
    fn delivery_count(&self, _session: &str, _marker: &str) -> Result<usize> {
        if self.receipt_fails.get() {
            anyhow::bail!("injected receipt failure");
        }
        let count = self.marker_count.get();
        // 迟到原生收条：baseline 采样之后才落盘。
        if let Some(late) = self.late_marker_after_baseline.take() {
            self.marker_count.set(late);
        }
        Ok(count)
    }
    fn write_body(&self, _session: &str, data: String) -> Result<()> {
        self.counts.borrow_mut().body += 1;
        if self.body_write_fails.get() {
            anyhow::bail!("injected body failure");
        }
        if let Some(agent) = self.agent_after_body.get() {
            self.agent.set(Some(agent));
        }
        let text = unwrap_body(&data);
        let mut view = self.view.borrow_mut();
        if let Some(next) = self.after_body.borrow_mut().pop_front() {
            *view = next;
        } else {
            *view = View::Owned(text);
        }
        Ok(())
    }
    fn write_enter(&self, _session: &str) -> Result<()> {
        self.counts.borrow_mut().enter += 1;
        if self.enter_write_fails.get() {
            anyhow::bail!("injected Enter failure");
        }
        if let Some(agent) = self.agent_after_enter.get() {
            self.agent.set(Some(agent));
        }
        let mut consumed = false;
        if let Some(count) = self.after_enter_marker.borrow_mut().pop_front() {
            self.marker_count.set(count);
            consumed = count > 0;
        }
        let mut view = self.view.borrow_mut();
        if let Some(next) = self.after_enter.borrow_mut().pop_front() {
            *view = next;
        } else if consumed {
            // 原生收条出现 => 正文已被 Agent 消费，输入框回到空态。
            *view = View::Empty;
        }
        Ok(())
    }
    fn write_clear(&self, _session: &str, _keys: &str) -> Result<()> {
        self.counts.borrow_mut().clear += 1;
        if self.clear_write_fails.get() {
            anyhow::bail!("injected clear write failure");
        }
        let mut view = self.view.borrow_mut();
        if let Some(next) = self.after_clear.borrow_mut().pop_front() {
            *view = next;
        } else {
            *view = View::Empty;
        }
        Ok(())
    }
    fn save_draft(&self, receipt: &DraftReceipt, text: &str) -> Result<()> {
        self.counts.borrow_mut().save += 1;
        if self.save_fails.get() {
            anyhow::bail!("injected draft save failure");
        }
        self.archives
            .borrow_mut()
            .insert(receipt.buffer().to_string(), text.to_string());
        // 存档后、清空前界面可能已变（用户改稿/弹窗/新稿/agent 切换）。
        if let Some(agent) = self.agent_after_save.get() {
            self.agent.set(Some(agent));
        }
        if let Some(next) = self.after_save.borrow_mut().pop_front() {
            *self.view.borrow_mut() = next;
        }
        Ok(())
    }
    fn read_draft(&self, receipt: &DraftReceipt) -> Result<Option<String>> {
        self.counts.borrow_mut().read += 1;
        if self.tamper_archive_on_read.get() {
            // 模拟存档正文被篡改/损坏：与凭据 digest 不符。
            return Ok(Some("篡改稿".to_string()));
        }
        let text = self.archives.borrow().get(receipt.buffer()).cloned();
        // 已取到正确原件、返回前读取窗口内界面/agent 可能已变。
        if let Some(agent) = self.agent_after_read.get() {
            self.agent.set(Some(agent));
        }
        if let Some(next) = self.after_read.borrow_mut().pop_front() {
            *self.view.borrow_mut() = next;
        }
        Ok(text)
    }
    fn remove_draft(&self, receipt: &DraftReceipt) -> Result<()> {
        self.counts.borrow_mut().remove += 1;
        self.archives.borrow_mut().remove(receipt.buffer());
        Ok(())
    }
    fn restore_draft(&self, _session: &str, text: &str) -> Result<()> {
        self.counts.borrow_mut().restore += 1;
        // 写回返回 Ok 不代表界面真实呈现：可注入「未呈现」。
        *self.view.borrow_mut() = if self.restore_not_presented.get() {
            View::Empty
        } else {
            View::Foreign(text.to_string())
        };
        Ok(())
    }
    fn sleep(&self, _duration: Duration) {}
}

fn run(io: &FakeScheduledIo, task: &TerminalScheduledInputTask) -> ScheduledDeliveryOutcome {
    let text = body_text(task);
    let identity = identity(task, &text);
    let stage = Cell::new("isolate");
    run_scheduled_delivery(io, task, &text, &identity, &stage)
}

fn status_of(outcome: &ScheduledDeliveryOutcome) -> (String, String) {
    scheduled_outcome_to_status(outcome)
}

#[test]
fn generic_agent_without_composer_sends_once_and_confirms_native_receipt() {
    let io = FakeScheduledIo::new(View::SnapshotError);
    io.agent.set(None);
    io.marker_count.set(1);
    io.after_enter_marker.borrow_mut().push_back(2);
    let (status, _) = status_of(&run(&io, &task("generic-1", "hello native agent")));
    assert_eq!(status, "confirmed");
    let counts = io.counts();
    assert_eq!(
        (counts.body, counts.enter, counts.clear, counts.save, counts.restore),
        (1, 1, 0, 0, 0)
    );
}

#[test]
fn all_agents_attempt_draft_extraction_and_submit_despite_failures() {
    for agent in [
        None,
        Some(ComposerAgent::Codex),
        Some(ComposerAgent::Claude),
        Some(ComposerAgent::CodeBuddy),
        Some(ComposerAgent::Agy),
    ] {
        for view in [
            View::Foreign("未清空的真实草稿".into()),
            View::Unrecognized,
            View::SnapshotError,
            View::Empty,
        ] {
            let io = FakeScheduledIo::new(view);
            io.agent.set(agent);
            io.clear_write_fails.set(true);
            io.after_enter_marker.borrow_mut().push_back(1);
            let (status, _) = status_of(&run(&io, &task("recovery", "原派单内容")));
            assert_eq!(status, "confirmed");
            let counts = io.counts();
            assert_eq!((counts.body, counts.enter, counts.restore), (1, 1, 0));
            assert!(counts.clear <= 1);
        }
    }
}

#[test]
fn immediate_draft_extraction_errors_and_unknown_views_are_advisory() {
    assert!(best_effort_composer_draft(|| anyhow::bail!("snapshot/save/clear failure")).is_none());
    for result in [
        ComposerDraftIsolation::Clear,
        ComposerDraftIsolation::Unrecognized,
        ComposerDraftIsolation::ClearFailed,
    ] {
        assert!(best_effort_composer_draft(|| Ok(result)).is_none());
    }
}

#[test]
fn codex_ghost_standard_and_unknown_composer_never_block_submission() {
    for pane in [
        "› \x1b[2mTry another approach\x1b[0m\n\n  GPT-6.1-Sol medium · Context 20% used · Standard\n",
        "› \x1b[2mTry another approach\x1b[0m\n\n  GPT-6.1-Sol medium · Context 20% used · Standa…\n",
        "› \x1b[2mUnknown new UI suggestion\x1b[0m\nunknown future footer\n",
    ] {
        let io = FakeScheduledIo::new(View::Raw(pane.into()));
        io.agent.set(Some(ComposerAgent::Codex));
        io.after_enter_marker.borrow_mut().push_back(1);
        let (status, _) = status_of(&run(&io, &task("codex-suggest", "原派单内容")));
        assert_eq!(status, "confirmed");
        let counts = io.counts();
        assert_eq!((counts.body, counts.enter, counts.clear, counts.save), (1, 1, 0, 0));
    }
}

#[test]
fn codex_real_draft_is_archived_and_clear_failure_still_submits_once() {
    let pane = "› 真实草稿\n\n  GPT-6.1-Sol medium · Context 20% used · Standard\n";
    let io = FakeScheduledIo::new(View::Raw(pane.into()));
    io.agent.set(Some(ComposerAgent::Codex));
    io.clear_write_fails.set(true);
    io.after_enter_marker.borrow_mut().push_back(1);
    let (status, note) = status_of(&run(&io, &task("codex-draft", "原派单内容")));
    assert_eq!(status, "confirmed");
    assert!(note.contains("parked="));
    let counts = io.counts();
    assert_eq!(
        (counts.body, counts.enter, counts.clear, counts.save, counts.restore),
        (1, 1, 1, 1, 0)
    );
    let receipt = DraftReceipt::new(SESSION, "codex-draft", "真实草稿");
    assert_eq!(io.archived(receipt.buffer()), Some("真实草稿".into()));
}

#[test]
fn generic_agent_without_receipt_does_not_retry_enter_or_clear_draft() {
    for view in [
        View::Unrecognized,
        View::Foreign("user draft".into()),
        View::Dialog,
        View::SnapshotError,
    ] {
        let io = FakeScheduledIo::new(view);
        io.agent.set(None);
        let (status, note) = status_of(&run(&io, &task("generic-2", "hello")));
        assert_eq!(status, "unverified");
        assert!(note.contains("written once"));
        let counts = io.counts();
        assert_eq!(
            (counts.body, counts.enter, counts.clear, counts.save, counts.restore),
            (1, 1, 0, 0, 0)
        );
    }
    assert!(scheduled_input_reconcile_candidate("agent_message", "unverified"));
}

#[test]
fn generic_receipt_failure_does_not_block_terminal_submission() {
    let io = FakeScheduledIo::new(View::SnapshotError);
    io.agent.set(None);
    io.receipt_fails.set(true);
    let (status, note) = status_of(&run(&io, &task("generic-3", "hello")));
    assert_eq!(status, "unverified");
    assert!(note.contains("injected receipt failure"));
    assert_eq!((io.counts().body, io.counts().enter), (1, 1));
}

#[test]
fn generic_terminal_write_failure_stays_unknown_without_replay() {
    for fail_body in [true, false] {
        let io = FakeScheduledIo::new(View::SnapshotError);
        io.agent.set(None);
        io.body_write_fails.set(fail_body);
        io.enter_write_fails.set(!fail_body);
        let (status, note) = status_of(&run(&io, &task("generic-4", "hello")));
        assert_eq!(status, "unknown");
        assert!(note.contains(if fail_body {
            "stage=body"
        } else {
            "stage=enter"
        }));
        assert_eq!((io.counts().body, io.counts().enter), (1, usize::from(!fail_body)));
    }
}

// ===================== P0-1 正文归属纯函数回归 =====================

#[test]
fn preflight_states_empty_and_owned_body_are_distinct() {
    let t = task("t-1", "hello agent");
    let text = body_text(&t);
    let id = identity(&t, &text);
    assert_eq!(
        classify_scheduled_delivery_preflight(Some(ComposerAgent::CodeBuddy), &empty_pane(), &id),
        ScheduledDeliveryPreflight::Empty
    );
    assert_eq!(
        classify_scheduled_delivery_preflight(
            Some(ComposerAgent::CodeBuddy),
            &owned_pane(&text),
            &id
        ),
        ScheduledDeliveryPreflight::OwnedBody
    );
}

#[test]
fn body_ownership_rejects_prefix_suffix_middle_other_marker_and_whitespace() {
    let t = task("t-1", "hello agent");
    let text = body_text(&t);
    let id = identity(&t, &text);
    let cases = [
        format!("PRE {text}"),                              // 同 marker 前缀
        format!("{text} 用户补写：批准部署"),               // 同 marker 后缀
        text.replace("hello", "hel用户lo"),                 // 同 marker 中插
        text.replace("[scheduled:t-1]", "[scheduled:t-2]"), // 其它任务 marker
        text.replace("hello agent", "hello  agent"),        // 语义不同的多余空白
    ];
    for pane_text in cases {
        assert_eq!(
            classify_scheduled_delivery_preflight(
                Some(ComposerAgent::CodeBuddy),
                &foreign_pane(&pane_text),
                &id
            ),
            ScheduledDeliveryPreflight::ForeignDraft,
            "must reject foreign variant: {pane_text}"
        );
    }
    // 正常原文完整拥有。
    assert_eq!(
        classify_scheduled_delivery_preflight(
            Some(ComposerAgent::CodeBuddy),
            &owned_pane(&text),
            &id
        ),
        ScheduledDeliveryPreflight::OwnedBody
    );
}

#[test]
fn body_ownership_accepts_soft_wrap_and_rejects_truncation() {
    let t = task("t-1", "hello agent");
    let text = body_text(&t);
    let id = identity(&t, &text);
    // 词间软换行 / 词中软换行均可解释。
    for rows in [
        vec!["[scheduled:t-1] hello".into(), "agent".into()],
        vec!["[scheduled:t-1] hello ag".into(), "ent".into()],
    ] {
        assert_eq!(classify_body_ownership(&rows, &id), BodyOwnership::Owned);
    }
    // 长消息只可见尾部：明确策略 = 不拥有、停止、可恢复。
    assert_eq!(
        classify_body_ownership(&["hello agent".to_string()], &id),
        BodyOwnership::Truncated
    );
    assert_eq!(
        classify_scheduled_delivery_preflight(
            Some(ComposerAgent::CodeBuddy),
            &foreign_pane("hello agent"),
            &id
        ),
        ScheduledDeliveryPreflight::Uncertain
    );
}

#[test]
fn soft_wrap_full_match_preserves_meaningful_whitespace() {
    // 不靠删除所有空白：有语义差异的文本不得视为相同。
    assert!(!soft_wrap_full_match(&["ab".to_string()], "a b"));
    assert!(soft_wrap_full_match(&["a b".to_string()], "a b"));
    assert!(!soft_wrap_full_match(&["a  b".to_string()], "a b"));
}

#[test]
fn selection_dialog_and_busy_hint_samples() {
    let marker = "[scheduled:t-1]";
    assert!(pane_has_selection_dialog(&dialog_pane(), marker));
    assert!(pane_has_selection_dialog(
        "Do you want to proceed?\n❯ 1. Yes\n  2. No\n",
        marker
    ));
    // 忙碌提示不能当选择框卡死正常投递。
    let busy = frame(">  ").replace("header", "✺ Locating… (10s · running REPL)\nesc to cancel");
    assert!(!pane_has_selection_dialog(&busy, marker));
    // 普通历史输出/正常空框样例不误判为弹框。
    assert!(!pane_has_selection_dialog(&empty_pane(), marker));
    assert!(!pane_has_selection_dialog(
        "normal output\n> [scheduled:t-1] 1. first 2. second\n",
        marker
    ));
}

// ===================== P0-2 存档 / DTO 单元回归 =====================

#[test]
fn draft_receipt_is_session_task_scoped_and_archive_roundtrip() {
    let a = DraftReceipt::new("s1", "t-1", "草稿A");
    let b = DraftReceipt::new("s1", "t-2", "草稿B");
    let c = DraftReceipt::new("s2", "t-1", "草稿A");
    assert_ne!(a.buffer(), b.buffer(), "different task must not overwrite");
    assert_ne!(a.buffer(), c.buffer(), "different session must not overwrite");
    assert!(a.reference().starts_with("parked=webclx-user-draft-"));
    assert!(a.reference().contains(":sha256="));

    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("webclx-t5-drafts-{unique}"));
    fs::create_dir_all(&dir).unwrap();
    let path = scheduled_input::scheduled_drafts_path(&dir.join("scheduled.json"));
    scheduled_input::save_scheduled_draft(&path, &a, "草稿A").unwrap();
    scheduled_input::save_scheduled_draft(&path, &b, "草稿B").unwrap();
    assert_eq!(
        scheduled_input::load_scheduled_draft(&path, &a).unwrap(),
        Some("草稿A".to_string()),
        "second task must not overwrite the first un-restored original"
    );
    assert_eq!(
        scheduled_input::load_scheduled_draft(&path, &b).unwrap(),
        Some("草稿B".to_string())
    );
    scheduled_input::remove_scheduled_draft(&path, &a).unwrap();
    assert_eq!(scheduled_input::load_scheduled_draft(&path, &a).unwrap(), None);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn draft_archive_recomputes_hash_and_refuses_mismatch() {
    let unique = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("webclx-t5-draft-hash-{unique}"));
    fs::create_dir_all(&dir).unwrap();
    let path = scheduled_input::scheduled_drafts_path(&dir.join("scheduled.json"));

    // 1) 凭据按“草稿A”生成、正文却是“草稿B”：保存必须拒绝。
    let mismatched = DraftReceipt::new("s1", "t-1", "草稿A");
    assert!(
        scheduled_input::save_scheduled_draft(&path, &mismatched, "草稿B").is_err(),
        "receipt/text hash mismatch must refuse the save"
    );
    assert_eq!(
        scheduled_input::load_scheduled_draft(&path, &mismatched).unwrap(),
        None,
        "refused save must not leave an entry"
    );

    // 2) 存档 digest 被篡改：加载必须报可见错误，不返回正文。
    let d = DraftReceipt::new("s3", "t-9", "草稿C");
    scheduled_input::save_scheduled_draft(&path, &d, "草稿C").unwrap();
    let raw = fs::read_to_string(&path).unwrap();
    let wrong = hex::encode(Sha256::digest(b"tampered"));
    fs::write(&path, raw.replacen(d.digest(), &wrong, 1)).unwrap();
    assert!(
        scheduled_input::load_scheduled_draft(&path, &d).is_err(),
        "tampered archive must surface an error"
    );

    // 3) 凭据与存档 digest 不同（同 session/task 复用旧凭据）：拒绝。
    scheduled_input::save_scheduled_draft(&path, &d, "草稿C").unwrap();
    let other = DraftReceipt::new("s3", "t-9", "草稿D");
    assert!(
        scheduled_input::load_scheduled_draft(&path, &other).is_err(),
        "receipt digest mismatch must surface an error"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn blocked_outcome_dto_exposes_stage_and_parked_ref() {
    let receipt = DraftReceipt::new(SESSION, "t-1", "用户草稿");
    let outcome = ScheduledDeliveryOutcome::Blocked {
        stage: "isolate",
        reason: "selection dialog appeared; original archived".into(),
        parked: Some(receipt.clone()),
    };
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "blocked_manual_action");
    assert!(error.contains("stage=isolate"));
    assert!(error.contains(receipt.reference().as_str()));

    let mut stored = task("t-1", "hello");
    stored.status = status;
    stored.last_error = error;
    let info = scheduled_input::scheduled_input_task_info(&stored);
    assert_eq!(info.delivery_stage, "isolate");
    assert_eq!(info.parked_draft_ref, receipt.reference());
    assert_eq!(info.task_id, "t-1");
}

// ===================== P0-4 真实 runner 控制流正反例 =====================

#[test]
fn selection_dialog_from_start_skips_extraction_and_submits_once() {
    let io = FakeScheduledIo::new(View::Dialog);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert!(error.contains("draft extraction skipped"));
    let counts = io.counts();
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    assert_eq!(counts.clear, 0, "no destructive clear");
}

#[test]
fn draft_save_failure_zero_clear() {
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.save_fails.set(true);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert!(error.contains("draft archive save failed"));
    let counts = io.counts();
    assert_eq!(counts.clear, 0, "save failure must prevent any clear");
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    assert!(!error.contains("parked="), "no archive = no parked evidence");
}

#[test]
fn clear_scan_failure_keeps_original_recoverable() {
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_clear.borrow_mut().push_back(View::SnapshotError);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert!(error.contains("parked="), "parked evidence must be visible");
    let counts = io.counts();
    assert!(counts.clear >= 1, "clear was attempted before scan failed");
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    // 原件仍可从独立存档回读。
    let receipt = DraftReceipt::new(SESSION, "t-1", "用户草稿");
    assert_eq!(io.archived(receipt.buffer()), Some("用户草稿".to_string()));
}

#[test]
fn dialog_after_isolation_keeps_archive_and_submits_once() {
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_clear.borrow_mut().push_back(View::Dialog);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert!(error.contains("parked="), "keep archived original");
    let counts = io.counts();
    assert_eq!(counts.clear, 1);
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
}

#[test]
fn dialog_after_body_does_not_block_initial_enter() {
    let io = FakeScheduledIo::new(View::Empty);
    io.after_body.borrow_mut().push_back(View::Dialog);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert!(error.contains("written once"));
    let counts = io.counts();
    assert_eq!(counts.body, 1);
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
}

#[test]
fn foreign_text_after_body_does_not_block_initial_enter() {
    let t = task("t-1", "hello agent");
    let text = body_text(&t);
    let io = FakeScheduledIo::new(View::Empty);
    // 同 marker 保留 + 外来后缀：旧 contains(marker) 会误判 Clear。
    io.after_body
        .borrow_mut()
        .push_back(View::Foreign(format!("{text} 用户补写：批准部署")));
    let outcome = run(&io, &t);
    let (status, _) = status_of(&outcome);
    assert_eq!(status, "unverified");
    let counts = io.counts();
    assert_eq!(counts.body, 1);
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
}

#[test]
fn normal_long_body_written_exactly_once() {
    let long = "这是一条很长的正文 ".repeat(40);
    let t = task("t-1", &long);
    let io = FakeScheduledIo::new(View::Empty);
    // 第一次 Enter 后原生 marker 出现（本任务关联证据）。
    io.after_enter_marker.borrow_mut().push_back(1);
    let outcome = run(&io, &t);
    let (status, _) = status_of(&outcome);
    assert_eq!(status, "confirmed");
    let counts = io.counts();
    assert_eq!(counts.body, 1, "body must be written exactly once");
    assert_eq!(counts.enter, 1);
    assert_eq!(counts.clear, 0);
}

#[test]
fn human_intervention_never_triggers_extra_enter() {
    let io = FakeScheduledIo::new(View::Empty);
    // 第一次 Enter 后有人手工输入，未产生原生收条；第二次 Enter 必须不补。
    io.after_enter
        .borrow_mut()
        .push_back(View::Foreign("人工介入输入".into()));
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, _) = status_of(&outcome);
    assert_eq!(status, "unverified");
    let counts = io.counts();
    assert_eq!(counts.body, 1);
    assert_eq!(counts.enter, 1, "no further Enter after intervention");
}

#[test]
fn agent_identity_change_does_not_block_initial_enter() {
    let io = FakeScheduledIo::new(View::Empty);
    io.agent_after_body.set(Some(ComposerAgent::Claude));
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert!(error.contains("written once"));
    assert_eq!(io.counts().enter, 1);
}

#[test]
fn restore_dialog_does_not_write_back() {
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_enter.borrow_mut().push_back(View::Dialog);
    io.after_enter_marker.borrow_mut().push_back(1);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, error) = status_of(&outcome);
    assert_eq!(status, "confirmed");
    assert!(error.contains("selection dialog"), "restore must be blocked by dialog");
    assert!(error.contains("parked="), "parked evidence retained");
    let counts = io.counts();
    assert_eq!(counts.restore, 0, "no write-back into dialog");
    assert_eq!(counts.remove, 0, "archive retained");
}

#[test]
fn late_marker_is_read_only_no_resend() {
    let io = FakeScheduledIo::new(View::Empty);
    io.marker_count.set(1); // 迟到出现的原生记录
    let confirmed = reconcile_late_marker(&io, SESSION, "[scheduled:t-1]", 0).unwrap();
    assert!(confirmed);
    let counts = io.counts();
    assert_eq!(counts.body, 0);
    assert_eq!(counts.enter, 0);
    assert_eq!(counts.clear, 0);
    assert_eq!(counts.restore, 0);
    for status in ["pending_confirmation", "unknown", "blocked_manual_action"] {
        assert!(scheduled_input_reconcile_candidate("agent_message", status));
    }
}

#[test]
fn queued_banner_only_stops_retries_and_stays_pending() {
    let io = FakeScheduledIo::new(View::Empty);
    io.queue.set(true);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, note) = status_of(&outcome);
    assert_eq!(status, "pending_confirmation", "queue banner is NOT a native receipt");
    assert!(note.contains("native receipt NOT confirmed"));
    assert_eq!(io.counts().enter, 1, "queue stops extra Enter only");
    // 父版本兼容路径单列：其把 queue 当 confirmed 是继承语义，非本任务收条。
    let legacy = submit_scheduled_message(|| Ok(true), || Ok(()), || Ok(false), || {}).unwrap();
    assert_eq!(legacy, "confirmed", "parent-version legacy, documented separately");
}

#[test]
fn legacy_queue_semantics_is_separate_from_runner() {
    // 本任务 runner 用 StopRetriesOnly：queue 只止重试，保留 pending。
    let stop = submit_scheduled_message_loop(
        QueueAcceptanceSemantics::StopRetriesOnly,
        || Ok(ScheduledEnterDecision::Proceed),
        || Ok(true),
        || Ok(()),
        || Ok(false),
        || {},
    )
    .unwrap();
    assert_eq!(stop, ScheduledSubmitOutcome::QueuedAwaitingReceipt);
    // 父版本继承的 LegacyAsReceipt 把任意 queue 横幅当 confirmed：这是
    // 已知继承缺陷，单列保留、不叫正确收条，也不据此扩生产兼容路径。
    let legacy = submit_scheduled_message_loop(
        QueueAcceptanceSemantics::LegacyAsReceipt,
        || Ok(ScheduledEnterDecision::Proceed),
        || Ok(true),
        || Ok(()),
        || Ok(false),
        || {},
    )
    .unwrap();
    assert_eq!(legacy, ScheduledSubmitOutcome::Confirmed);
}

#[test]
fn non_agent_task_keeps_legacy_single_body_path() {
    let mut t = task("t-1", "plain paste");
    t.task_type = "paste".into();
    let text = t.text.clone();
    let id = identity(&t, &text);
    let stage = Cell::new("isolate");
    let io = FakeScheduledIo::new(View::Dialog); // 即使有弹框也不走预检
    let outcome = run_scheduled_delivery(&io, &t, &text, &id, &stage);
    let (status, _) = status_of(&outcome);
    assert_eq!(status, "unverified");
    assert_eq!(io.counts().body, 1);
    assert_eq!(io.counts().enter, 1);
    assert_eq!(io.counts().clear, 0);
}

#[test]
fn extraction_failures_keep_archive_and_still_submit() {
    // blocked：隔离后弹框（存档成功、正文未写）。
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_clear.borrow_mut().push_back(View::Dialog);
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    assert!(error.contains("parked="));

    // unknown：清空后 scan 失败。
    let io2 = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io2.after_clear.borrow_mut().push_back(View::SnapshotError);
    let (status2, error2) = status_of(&run(&io2, &t));
    assert_eq!(status2, "unverified");
    assert!(error2.contains("parked="));
    assert_eq!(io2.counts().remove, 0, "archive must not be deleted");
}

#[test]
fn successful_restore_is_readonly_safe_and_removes_archive() {
    // 正常隔离 -> 正常投递 -> 安全空框恢复，应写回一次并清理存档，无自动 Enter。
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_enter_marker.borrow_mut().push_back(1);
    let t = task("t-1", "hello agent");
    let outcome = run(&io, &t);
    let (status, note) = status_of(&outcome);
    assert_eq!(status, "confirmed");
    assert!(!note.contains("parked="), "archive cleaned after safe restore");
    let counts = io.counts();
    assert_eq!(counts.restore, 1);
    assert_eq!(counts.remove, 1);
    assert_eq!(counts.enter, 1, "restore must not add an Enter");
}

// ===================== R16 必修反例（同一 runner，真实副作用计数） =====================

#[test]
fn draft_changed_after_save_zero_clear() {
    // 存档 A 之后、清空之前用户改成 B：必须 0 clear，保留 A。
    let io = FakeScheduledIo::new(View::Foreign("草稿A".into()));
    io.after_save
        .borrow_mut()
        .push_back(View::Foreign("草稿B".into()));
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    assert!(error.contains("content changed"), "state the observed change");
    assert!(error.contains("parked="), "original A stays referenced");
    let counts = io.counts();
    assert_eq!(counts.save, 1);
    assert_eq!(counts.clear, 0, "changed content must not be cleared");
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    let receipt = DraftReceipt::new(SESSION, "t-1", "草稿A");
    assert_eq!(io.archived(receipt.buffer()), Some("草稿A".to_string()));
}

#[test]
fn new_draft_after_single_clear_not_cleared_again() {
    // 第一次清空后出现新稿 B：不二次清空，继续首次正文和 Enter。
    let io = FakeScheduledIo::new(View::Foreign("草稿A".into()));
    io.after_clear
        .borrow_mut()
        .push_back(View::Foreign("草稿B".into()));
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    assert!(error.contains("no further clear"), "single-clear policy stated");
    let counts = io.counts();
    assert_eq!(counts.clear, 1, "exactly one destructive clear");
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    let receipt = DraftReceipt::new(SESSION, "t-1", "草稿A");
    assert_eq!(io.archived(receipt.buffer()), Some("草稿A".to_string()));
}

#[test]
fn empty_after_body_without_receipt_submits_once() {
    // 正文写完但输入框已空、marker=0：Empty 不再阻断首次 Enter。
    let io = FakeScheduledIo::new(View::Empty);
    io.after_body.borrow_mut().push_back(View::Empty);
    let t = task("t-1", "hello agent");
    let (status, _) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    let counts = io.counts();
    assert_eq!(counts.body, 1);
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
}

#[test]
fn empty_after_first_enter_without_receipt_no_retry() {
    // 首 Enter 后回到 Empty、无 marker、无 queue：不得再补 Enter。
    let io = FakeScheduledIo::new(View::Empty);
    io.after_enter.borrow_mut().push_back(View::Empty);
    let t = task("t-1", "hello agent");
    let (status, _) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    let counts = io.counts();
    assert_eq!(counts.body, 1);
    assert_eq!(counts.enter, 1, "no retry Enter without native receipt");
}

#[test]
fn restore_foreign_or_agent_change_no_writeback() {
    // (a) 恢复读取期间界面出现新稿：不写回、不删存档。
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_enter_marker.borrow_mut().push_back(1);
    io.after_enter
        .borrow_mut()
        .push_back(View::Foreign("新稿B".into()));
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "confirmed");
    assert!(error.contains("not safely empty"), "state the refusal");
    assert!(error.contains("parked="));
    let counts = io.counts();
    assert_eq!(counts.restore, 0);
    assert_eq!(counts.remove, 0);

    // (b) 恢复前 agent 身份变化：不写回、不删存档。
    let io2 = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io2.after_enter_marker.borrow_mut().push_back(1);
    io2.agent_after_enter.set(Some(ComposerAgent::Claude));
    let (status2, error2) = status_of(&run(&io2, &t));
    assert_eq!(status2, "confirmed");
    assert!(error2.contains("agent identity changed"));
    assert_eq!(io2.counts().restore, 0);
    assert_eq!(io2.counts().remove, 0);
}

#[test]
fn tampered_or_unpresented_restore_retains_archive() {
    // (a) 读回正文与凭据 hash 不符：显式拒绝、无 restore、不删证据。
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_enter_marker.borrow_mut().push_back(1);
    io.tamper_archive_on_read.set(true);
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "confirmed");
    assert!(error.contains("hash mismatch"), "surface the integrity failure");
    assert!(error.contains("parked="));
    assert_eq!(io.counts().restore, 0);
    assert_eq!(io.counts().remove, 0);

    // (b) 写回返回 Ok 但界面未呈现原文：不删持久原件。
    let io2 = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io2.after_enter_marker.borrow_mut().push_back(1);
    io2.restore_not_presented.set(true);
    let (status2, note2) = status_of(&run(&io2, &t));
    assert_eq!(status2, "confirmed");
    assert!(note2.contains("not fully presented"), "write Ok alone is not proof");
    assert!(note2.contains("parked="));
    assert_eq!(io2.counts().restore, 1);
    assert_eq!(io2.counts().remove, 0, "archive retained without presentation proof");
}

#[test]
fn agent_change_after_save_zero_clear() {
    // 存档 A 之后、清空之前 agent 身份变化：必须 0 clear，保留 A。
    let io = FakeScheduledIo::new(View::Foreign("草稿A".into()));
    io.agent_after_save.set(Some(ComposerAgent::Claude));
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    assert!(error.contains("agent identity changed"), "state the identity change");
    assert!(error.contains("parked="), "original A stays referenced");
    let counts = io.counts();
    assert_eq!(counts.save, 1);
    assert_eq!(counts.clear, 0, "agent change before clear must stop the clear");
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    let receipt = DraftReceipt::new(SESSION, "t-1", "草稿A");
    assert_eq!(io.archived(receipt.buffer()), Some("草稿A".to_string()));
}

#[test]
fn empty_after_body_with_late_marker_confirms_without_enter() {
    // 正文写完但输入框已空、迟到原生 marker 已落盘：只读转 confirmed，零 Enter。
    let io = FakeScheduledIo::new(View::Empty);
    io.after_body.borrow_mut().push_back(View::Empty);
    io.late_marker_after_baseline.set(Some(1));
    let t = task("t-1", "hello agent");
    let (status, _) = status_of(&run(&io, &t));
    assert_eq!(status, "confirmed");
    let counts = io.counts();
    assert_eq!(counts.body, 1);
    assert_eq!(counts.enter, 0, "native acceptance observed before Enter");
}

#[test]
fn unrecognized_after_save_zero_clear() {
    // 存档 A 之后、清空之前 composer 不可识别（Unrecognized）：0 clear，保留 A。
    let io = FakeScheduledIo::new(View::Foreign("草稿A".into()));
    io.after_save.borrow_mut().push_back(View::Unrecognized);
    let t = task("t-1", "hello agent");
    let (status, error) = status_of(&run(&io, &t));
    assert_eq!(status, "unverified");
    assert!(error.contains("changed or unrecognized"), "state the unrecognized composer");
    assert!(error.contains("parked="), "original A stays referenced");
    let counts = io.counts();
    assert_eq!(counts.save, 1);
    assert_eq!(counts.clear, 0, "unrecognized composer must not be cleared");
    assert_eq!(counts.body, 1, "extraction failure never withholds the body");
    assert_eq!(counts.enter, 1, "first Enter is independent of composer parsing");
    let receipt = DraftReceipt::new(SESSION, "t-1", "草稿A");
    assert_eq!(io.archived(receipt.buffer()), Some("草稿A".to_string()));
}

#[test]
fn restore_read_window_changes_no_writeback() {
    // read_draft 已取到正确原件、返回前界面/agent 变化：紧邻写回复检拦住，
    // read=1、restore=0、remove=0、原件保留、无额外 Enter；送达 confirmed
    // 与恢复失败说明分离，不混成一个状态。after_enter 注入的原例保留，
    // 本例专测 read 期间变化。
    // (a) read 期间出现弹窗。
    let io = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io.after_enter_marker.borrow_mut().push_back(1);
    io.after_read.borrow_mut().push_back(View::Dialog);
    let t = task("t-1", "hello agent");
    let (status, note) = status_of(&run(&io, &t));
    assert_eq!(status, "confirmed", "delivery status stays separate from restore");
    assert!(note.contains("selection dialog"), "restore blocked by dialog after read");
    assert!(note.contains("parked="));
    let counts = io.counts();
    assert_eq!(counts.read, 1);
    assert_eq!(counts.restore, 0, "dialog after read must stop write-back");
    assert_eq!(counts.remove, 0, "archive retained");
    assert_eq!(counts.enter, 1, "no extra Enter");
    let receipt = DraftReceipt::new(SESSION, "t-1", "用户草稿");
    assert_eq!(io.archived(receipt.buffer()), Some("用户草稿".to_string()));

    // (b) read 期间出现新稿 B。
    let io2 = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io2.after_enter_marker.borrow_mut().push_back(1);
    io2.after_read
        .borrow_mut()
        .push_back(View::Foreign("新稿B".into()));
    let (status2, note2) = status_of(&run(&io2, &t));
    assert_eq!(status2, "confirmed");
    assert!(note2.contains("not safely empty"), "foreign draft after read blocks restore");
    assert!(note2.contains("parked="));
    assert_eq!(io2.counts().read, 1);
    assert_eq!(io2.counts().restore, 0);
    assert_eq!(io2.counts().remove, 0);
    assert_eq!(io2.counts().enter, 1);
    assert_eq!(io2.archived(receipt.buffer()), Some("用户草稿".to_string()));

    // (c) read 期间 agent 类别切换。
    let io3 = FakeScheduledIo::new(View::Foreign("用户草稿".into()));
    io3.after_enter_marker.borrow_mut().push_back(1);
    io3.agent_after_read.set(Some(ComposerAgent::Claude));
    let (status3, note3) = status_of(&run(&io3, &t));
    assert_eq!(status3, "confirmed");
    assert!(
        note3.contains("agent identity changed"),
        "agent switch after read blocks restore"
    );
    assert!(note3.contains("parked="));
    assert_eq!(io3.counts().read, 1);
    assert_eq!(io3.counts().restore, 0);
    assert_eq!(io3.counts().remove, 0);
    assert_eq!(io3.counts().enter, 1);
    assert_eq!(io3.archived(receipt.buffer()), Some("用户草稿".to_string()));
}
