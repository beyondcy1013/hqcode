use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use super::super::{
    ScheduledInputUpdate, StoredTerminalScheduledInputRegistry, TerminalManager,
    TerminalScheduledInputTask,
};
use super::scheduled_input::{
    claim_and_persist_due_scheduled_input_tasks, claim_due_scheduled_input_tasks,
    coalesce_mergeable_scheduled_inputs, compose_scheduled_delivery_body,
    load_terminal_scheduled_input_tasks, persist_terminal_scheduled_input_registry,
    prune_completed_scheduled_input_tasks, scheduled_input_task_info,
    validate_scheduled_input_repeat_interval,
};
use crate::terminal::tests::stored_test_terminal_session;

fn repeat_test_manager() -> (TerminalManager, PathBuf) {
    let unique = format!(
        "webclx-scheduled-repeat-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let base_dir = std::env::temp_dir().join(unique);
    std::fs::create_dir_all(&base_dir).expect("temp base dir");
    let manager = TerminalManager::new(base_dir.join("terminal-state.json"));
    (manager, base_dir)
}

fn blocked_registry_file(manager: &mut TerminalManager, base_dir: &PathBuf) {
    let blocker = base_dir.join("blocker");
    std::fs::write(&blocker, b"not-a-directory").unwrap();
    manager.scheduled_input_file = Arc::new(blocker.join("scheduled-inputs.json"));
}

fn repeat_test_task(
    id: &str,
    due_at_millis: u64,
    repeat_interval_millis: u64,
) -> TerminalScheduledInputTask {
    TerminalScheduledInputTask {
        status: String::new(),
        last_error: String::new(),
        id: id.to_string(),
        session_id: "s1".to_string(),
        terminal_name: String::new(),
        due_at_millis,
        created_at_millis: 1,
        label: String::new(),
        text: format!("body-{id}"),
        send_enter: false,
        task_type: String::new(),
        working_dir: String::new(),
        repeat_interval_millis,
        repeat_mode: if repeat_interval_millis > 0 {
            "interval".to_string()
        } else {
            String::new()
        },
        repeat_time: String::new(),
        repeat_weekdays: Vec::new(),
        parent_task_id: String::new(),
    }
}

#[test]
fn repeat_interval_validation_bounds() {
    for ok in [0, 1_000, 60_000, 9_007_199_254_740_991] {
        validate_scheduled_input_repeat_interval(ok)
            .unwrap_or_else(|error| panic!("interval {ok} must be accepted: {error}"));
    }
    for bad in [1, 999, 9_007_199_254_740_992, u64::MAX] {
        assert!(
            validate_scheduled_input_repeat_interval(bad).is_err(),
            "interval {bad} must be rejected"
        );
    }
}

#[test]
fn create_scheduled_input_validates_repeat_before_session_lookup() {
    let (manager, base_dir) = repeat_test_manager();
    let now = terminal_core::current_timestamp_millis();
    let error = manager
        .create_scheduled_input(
            "missing-session",
            "body".to_string(),
            now + 60_000,
            String::new(),
            false,
            "paste".to_string(),
            String::new(),
            500,
        )
        .expect_err("sub-second repeat must be rejected before touching sessions");
    assert!(error.to_string().contains("repeat interval"), "unexpected error: {error}");
    let error = manager
        .create_scheduled_input(
            "missing-session",
            "body".to_string(),
            now + 60_000,
            String::new(),
            false,
            "paste".to_string(),
            String::new(),
            9_007_199_254_740_992,
        )
        .expect_err("above-max repeat must be rejected");
    assert!(error.to_string().contains("repeat interval"));
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn recurring_task_persists_and_survives_reload() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().expect("state lock");
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }
    let now = terminal_core::current_timestamp_millis();
    let created = manager
        .create_scheduled_input(
            "s1",
            "body".to_string(),
            now + 60_000,
            String::new(),
            false,
            "paste".to_string(),
            String::new(),
            300_000,
        )
        .expect("recurring scheduled input should be created");
    assert_eq!(created.repeat_interval_millis, 300_000);
    assert_eq!(created.parent_task_id, "");

    let reloaded = TerminalManager::new(base_dir.join("terminal-state.json"));
    let tasks = reloaded.list_scheduled_inputs();
    assert_eq!(tasks.len(), 1);
    assert_eq!(tasks[0].task_id, created.task_id);
    assert_eq!(tasks[0].repeat_interval_millis, 300_000);
    assert_eq!(tasks[0].parent_task_id, "");
    assert_eq!(tasks[0].status, "queued");
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn update_scheduled_input_sets_and_clears_repeat() {
    let (manager, base_dir) = repeat_test_manager();
    let parent = repeat_test_task("parent", terminal_core::current_timestamp_millis() + 60_000, 0);
    manager
        .scheduled_input_tasks
        .lock()
        .unwrap()
        .insert(parent.id.clone(), parent);

    let error = manager
        .update_scheduled_input(
            "parent",
            ScheduledInputUpdate {
                repeat_interval_millis: Some(500),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect_err("sub-second repeat update must be rejected");
    assert!(error.to_string().contains("repeat interval"));

    let updated = manager
        .update_scheduled_input(
            "parent",
            ScheduledInputUpdate {
                repeat_interval_millis: Some(120_000),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect("repeat update should succeed");
    assert_eq!(updated.repeat_interval_millis, 120_000);

    let cleared = manager
        .update_scheduled_input(
            "parent",
            ScheduledInputUpdate {
                repeat_interval_millis: Some(0),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect("repeat=0 must disable recurrence");
    assert_eq!(cleared.repeat_interval_millis, 0);
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn update_and_cancel_fail_closed_when_registry_write_fails() {
    let (mut manager, base_dir) = repeat_test_manager();
    let parent =
        repeat_test_task("parent", terminal_core::current_timestamp_millis() + 60_000, 60_000);
    manager
        .scheduled_input_tasks
        .lock()
        .unwrap()
        .insert(parent.id.clone(), parent);
    blocked_registry_file(&mut manager, &base_dir);

    let error = manager
        .update_scheduled_input(
            "parent",
            ScheduledInputUpdate {
                repeat_interval_millis: Some(120_000),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect_err("update must fail when the registry cannot be written");
    assert!(
        error.downcast_ref::<std::io::Error>().is_some(),
        "expected an io error from the blocked registry path, got {error:#}"
    );
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks["parent"].repeat_interval_millis, 60_000);
        assert_eq!(tasks["parent"].status, "");
    }

    let error = manager
        .cancel_scheduled_input("parent")
        .expect_err("cancel must fail when the registry cannot be written");
    assert!(
        error.downcast_ref::<std::io::Error>().is_some(),
        "expected an io error from the blocked registry path, got {error:#}"
    );
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert!(tasks.contains_key("parent"));
        assert_eq!(tasks["parent"].repeat_interval_millis, 60_000);
    }
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn cancelled_parent_does_not_resurrect_after_reload() {
    let (manager, base_dir) = repeat_test_manager();
    let parent =
        repeat_test_task("parent", terminal_core::current_timestamp_millis() + 60_000, 60_000);
    {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        tasks.insert(parent.id.clone(), parent);
        persist_terminal_scheduled_input_registry(
            manager.scheduled_input_file.as_path(),
            &StoredTerminalScheduledInputRegistry {
                tasks: tasks.values().cloned().collect(),
            },
        )
        .expect("seed registry write");
    }

    let removed = manager
        .cancel_scheduled_input("parent")
        .expect("cancel should succeed");
    assert!(removed);

    let tasks = load_terminal_scheduled_input_tasks(manager.scheduled_input_file.as_path());
    assert!(
        !tasks.contains_key("parent"),
        "cancelled recurring parent must not survive a reload"
    );
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn old_registry_without_repeat_fields_defaults_to_one_shot() {
    let (manager, base_dir) = repeat_test_manager();
    let legacy_json = serde_json::json!({
        "tasks": [{
            "status": "",
            "last_error": "",
            "id": "legacy-1",
            "session_id": "s1",
            "terminal_name": "",
            "due_at_millis": 1000,
            "created_at_millis": 1,
            "label": "",
            "text": "legacy",
            "send_enter": false,
            "task_type": "",
            "working_dir": ""
        }]
    });
    std::fs::write(
        manager.scheduled_input_file.as_ref(),
        serde_json::to_vec(&legacy_json).unwrap(),
    )
    .unwrap();
    let tasks = load_terminal_scheduled_input_tasks(manager.scheduled_input_file.as_path());
    let legacy = &tasks["legacy-1"];
    assert_eq!(legacy.repeat_interval_millis, 0);
    assert_eq!(legacy.parent_task_id, "");
    assert_eq!(legacy.status, "");
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn claim_dispatches_one_shot_unchanged() {
    let mut tasks = HashMap::new();
    let now = terminal_core::current_timestamp_millis();
    tasks.insert("once".to_string(), repeat_test_task("once", now - 1000, 0));
    let due = claim_due_scheduled_input_tasks(&mut tasks, now, None).expect("claim should succeed");
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].id, "once");
    assert_eq!(due[0].repeat_interval_millis, 0);
    assert_eq!(tasks["once"].status, "dispatching");
    assert_eq!(tasks.len(), 1, "one-shot claim must not create occurrences");
}

#[test]
fn claim_recurring_parent_spawns_child_and_advances() {
    let mut tasks = HashMap::new();
    let now = terminal_core::current_timestamp_millis();
    let due_at = now - 1000;
    tasks.insert("parent".to_string(), repeat_test_task("parent", due_at, 60_000));
    let due = claim_due_scheduled_input_tasks(&mut tasks, now, None).expect("claim should succeed");
    assert_eq!(due.len(), 1);
    let child = &due[0];
    assert_ne!(child.id, "parent");
    assert_eq!(child.parent_task_id, "parent");
    assert_eq!(child.repeat_interval_millis, 0);
    assert_eq!(child.status, "dispatching");
    assert_eq!(child.due_at_millis, due_at);
    assert_eq!(child.text, "body-parent");
    let parent = &tasks["parent"];
    assert_eq!(parent.status, "", "parent must stay queued, never dispatching");
    assert_eq!(parent.due_at_millis, due_at + 60_000);
    assert!(parent.due_at_millis > now);
    assert!(tasks.contains_key(&child.id));
    let info = scheduled_input_task_info(child);
    assert_eq!(info.parent_task_id, "parent");
    assert_eq!(info.repeat_interval_millis, 0);
}

#[test]
fn consecutive_firings_get_distinct_child_ids_and_markers() {
    let mut tasks = HashMap::new();
    let start = terminal_core::current_timestamp_millis();
    tasks.insert("parent".to_string(), repeat_test_task("parent", start, 60_000));

    let first = claim_due_scheduled_input_tasks(&mut tasks, start, None)
        .expect("first claim should succeed");
    assert_eq!(first.len(), 1);

    let second_now = tasks["parent"].due_at_millis;
    let second = claim_due_scheduled_input_tasks(&mut tasks, second_now, None)
        .expect("second claim should succeed");
    assert_eq!(second.len(), 1);
    assert_ne!(first[0].id, second[0].id);
    assert_eq!(second[0].parent_task_id, "parent");
    assert_ne!(
        format!("[scheduled:{}]", first[0].id),
        format!("[scheduled:{}]", second[0].id),
        "each occurrence must carry a distinct delivery marker"
    );
}

#[test]
fn reloaded_occurrence_id_is_never_reused() {
    let (manager, base_dir) = repeat_test_manager();
    let parent = repeat_test_task("parent", 1000, 60_000);
    let mut old_child = repeat_test_task("parent-fire-aaaabbbb", 1000, 0);
    old_child.status = "confirmed".into();
    old_child.parent_task_id = "parent".into();
    let registry = StoredTerminalScheduledInputRegistry {
        tasks: vec![parent, old_child],
    };
    std::fs::write(manager.scheduled_input_file.as_ref(), serde_json::to_vec(&registry).unwrap())
        .unwrap();

    let mut tasks = load_terminal_scheduled_input_tasks(manager.scheduled_input_file.as_path());
    assert!(tasks.contains_key("parent-fire-aaaabbbb"));
    let due = claim_due_scheduled_input_tasks(&mut tasks, 1000, None).expect("claim after reload");
    assert_eq!(due.len(), 1);
    assert_ne!(due[0].id, "parent-fire-aaaabbbb");
    assert_eq!(due[0].parent_task_id, "parent");
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn missed_periods_produce_single_occurrence_and_next_due_beyond_now() {
    let mut tasks = HashMap::new();
    let start = 1_000_000_000u64;
    let interval = 60_000u64;
    tasks.insert("parent".to_string(), repeat_test_task("parent", start, interval));
    let now = start + 5 * interval + 500;
    let due = claim_due_scheduled_input_tasks(&mut tasks, now, None).expect("claim should succeed");
    assert_eq!(due.len(), 1, "missed periods must not burst catchup deliveries");
    assert_eq!(due[0].due_at_millis, start);
    let parent = &tasks["parent"];
    assert_eq!(parent.due_at_millis, start + 6 * interval);
    assert!(parent.due_at_millis > now);
    assert_eq!(parent.status, "");
}

#[test]
fn malformed_stored_repeat_interval_fails_claim_closed() {
    let mut tasks = HashMap::new();
    let now = terminal_core::current_timestamp_millis();
    tasks.insert("corrupt".to_string(), repeat_test_task("corrupt", now - 1000, 500));
    tasks.insert("once".to_string(), repeat_test_task("once", now - 500, 0));
    let snapshot = tasks.clone();
    let error = claim_due_scheduled_input_tasks(&mut tasks, now, None)
        .expect_err("malformed stored repeat interval must fail the claim");
    assert!(error.to_string().contains("repeat interval"));
    assert_eq!(tasks.len(), snapshot.len());
    for (id, before) in &snapshot {
        let after = &tasks[id];
        assert_eq!(after.status, before.status, "{id} status must be unchanged");
        assert_eq!(after.due_at_millis, before.due_at_millis);
    }
    assert_eq!(tasks["once"].status, "", "sibling one-shot must not be dispatched");
}

#[test]
fn claim_overflow_leaves_every_task_unchanged() {
    let mut tasks = HashMap::new();
    tasks.insert(
        "parent".to_string(),
        repeat_test_task("parent", u64::MAX - 10, 9_007_199_254_740_991),
    );
    tasks.insert("once".to_string(), repeat_test_task("once", u64::MAX - 20, 0));
    let snapshot = tasks.clone();
    let error = claim_due_scheduled_input_tasks(&mut tasks, u64::MAX, None)
        .expect_err("overflowing next due must fail the claim");
    assert!(error.to_string().contains("repeat"));
    assert_eq!(tasks.len(), snapshot.len());
    for (id, before) in &snapshot {
        let after = &tasks[id];
        assert_eq!(after.status, before.status, "{id} status must be restored");
        assert_eq!(after.due_at_millis, before.due_at_millis, "{id} due_at must be unchanged");
        assert_eq!(after.text, before.text);
    }
}

#[test]
fn persist_failure_rolls_back_claim_without_touching_terminals() {
    let mut tasks = HashMap::new();
    let now = terminal_core::current_timestamp_millis();
    tasks.insert("parent".to_string(), repeat_test_task("parent", now - 1000, 60_000));
    tasks.insert("once".to_string(), repeat_test_task("once", now - 500, 0));
    let snapshot = tasks.clone();

    let persisted = Arc::new(AtomicBool::new(false));
    let persisted_flag = persisted.clone();
    let error =
        claim_and_persist_due_scheduled_input_tasks(&mut tasks, now, None, move |_snapshot| {
            persisted_flag.store(true, Ordering::SeqCst);
            anyhow::bail!("injected registry write failure")
        })
        .expect_err("failed persist must surface as an error");
    assert!(persisted.load(Ordering::SeqCst));
    assert!(error.to_string().contains("injected"));
    assert_eq!(tasks.len(), snapshot.len());
    for (id, before) in &snapshot {
        let after = &tasks[id];
        assert_eq!(after.status, before.status, "{id} must keep its status");
        assert_eq!(after.due_at_millis, before.due_at_millis);
        assert_eq!(after.parent_task_id, before.parent_task_id);
    }
}

#[test]
fn claim_respects_avoid_window_agent_bypass() {
    let mut tasks = HashMap::new();
    let now = terminal_core::current_timestamp_millis();
    let mut agent_parent = repeat_test_task("agent-parent", now - 1000, 60_000);
    agent_parent.task_type = "agent_message".into();
    let mut normal = repeat_test_task("normal", now - 1000, 0);
    normal.task_type = "paste".into();
    tasks.insert(agent_parent.id.clone(), agent_parent);
    tasks.insert(normal.id.clone(), normal);
    let due = claim_due_scheduled_input_tasks(&mut tasks, now, Some(now + 3_600_000))
        .expect("claim should succeed");
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].parent_task_id, "agent-parent");
    assert_eq!(due[0].task_type, "agent_message");
    assert_eq!(tasks["normal"].status, "", "deferred tasks stay queued");
    let due_unrestricted = claim_due_scheduled_input_tasks(&mut tasks, now, None).expect("claim");
    assert_eq!(due_unrestricted.len(), 1);
    assert_eq!(due_unrestricted[0].id, "normal");
}

#[test]
fn parent_edit_and_cancel_only_affect_future_occurrences() {
    let (manager, base_dir) = repeat_test_manager();
    let start = terminal_core::current_timestamp_millis();
    let parent = repeat_test_task("parent", start, 60_000);
    {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        tasks.insert(parent.id.clone(), parent);
    }
    let first_child = {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        let due = claim_due_scheduled_input_tasks(&mut tasks, start, None).expect("first claim");
        assert_eq!(due.len(), 1);
        due[0].id.clone()
    };

    manager
        .update_scheduled_input(
            "parent",
            ScheduledInputUpdate {
                text: Some("edited-body".to_string()),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect("parent edit should succeed");

    let second_now = {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        tasks["parent"].due_at_millis
    };
    {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        let due =
            claim_due_scheduled_input_tasks(&mut tasks, second_now, None).expect("second claim");
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].text, "edited-body", "edit must shape future occurrences");
        assert_ne!(due[0].id, first_child);
        assert_eq!(tasks[&first_child].text, "body-parent");
        assert_eq!(tasks[&first_child].status, "dispatching");
    }

    let removed = manager
        .cancel_scheduled_input("parent")
        .expect("cancel should succeed");
    assert!(removed);
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert!(!tasks.contains_key("parent"));
        assert!(tasks.contains_key(&first_child), "in-flight child is independent");
        let due = claim_due_scheduled_input_tasks(&mut tasks.clone(), second_now + 60_000, None)
            .expect("claim after cancel");
        assert!(due.is_empty(), "cancelled parent must not produce more occurrences");
    }
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn restart_marks_dispatching_child_unknown_without_replay_and_keeps_parent() {
    let (manager, base_dir) = repeat_test_manager();
    let mut parent = repeat_test_task("parent", 1000, 60_000);
    parent.status = String::new();
    let mut child = repeat_test_task("parent-fire-0123", 1000, 0);
    child.status = "dispatching".into();
    child.parent_task_id = "parent".into();
    let registry = StoredTerminalScheduledInputRegistry {
        tasks: vec![parent, child],
    };
    std::fs::write(manager.scheduled_input_file.as_ref(), serde_json::to_vec(&registry).unwrap())
        .unwrap();

    let tasks = load_terminal_scheduled_input_tasks(manager.scheduled_input_file.as_path());
    assert_eq!(tasks["parent"].status, "");
    assert_eq!(tasks["parent"].repeat_interval_millis, 60_000);
    let child = &tasks["parent-fire-0123"];
    assert_eq!(child.status, "unknown");
    assert!(child.last_error.contains("restarted"));
    assert_eq!(child.parent_task_id, "parent");

    let mut claimed = tasks.clone();
    let due =
        claim_due_scheduled_input_tasks(&mut claimed, 1000, None).expect("claim after restart");
    assert_eq!(
        due.len(),
        1,
        "unknown child must never replay; only the parent's next planned occurrence fires"
    );
    assert_ne!(due[0].id, "parent-fire-0123");
    assert_eq!(due[0].parent_task_id, "parent");
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn pruning_completed_occurrences_keeps_queued_parent() {
    let mut tasks = HashMap::new();
    tasks.insert("parent".to_string(), repeat_test_task("parent", 500, 60_000));
    for index in 0..35 {
        let mut child = repeat_test_task(&format!("child-{index}"), 1000 + index, 0);
        child.status = "confirmed".into();
        child.parent_task_id = "parent".into();
        tasks.insert(child.id.clone(), child);
    }
    prune_completed_scheduled_input_tasks(&mut tasks);
    assert!(tasks.contains_key("parent"), "queued recurring parent is never pruned");
    assert_eq!(tasks["parent"].status, "");
    assert!(tasks.len() <= 31);
}

#[test]
fn test_create_scheduled_input_debounces_and_merges_reports() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }
    manager.update_report_debounce_seconds(120);

    let now = crate::terminal::manager::current_timestamp_millis();
    let task1 = manager
        .create_scheduled_input(
            "s1",
            "[from 65] kind=progress 进度汇报1".to_string(),
            now + 1000,
            "report 1".to_string(),
            true,
            "agent_message".to_string(),
            "".to_string(),
            0,
        )
        .expect("task1 created");
    assert!(task1.due_at >= now + 119_000);

    let task2 = manager
        .create_scheduled_input(
            "s1",
            "[from 66] kind=progress 进度汇报2".to_string(),
            now + 2000,
            "report 2".to_string(),
            true,
            "agent_message".to_string(),
            "".to_string(),
            0,
        )
        .expect("task2 created");

    // 排队期不合并：两条汇报各自保留 id 与到期时间。
    assert_ne!(task1.id, task2.id, "queueing must keep reports independent");
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks.len(), 2);
        assert!(tasks[&task1.id].text.contains("进度汇报1"));
        assert!(tasks[&task2.id].text.contains("进度汇报2"));
    }

    // 到点派发时才合并为一次投递，且两条 id 各自可归属。
    let (groups, absorbed) = {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        let due = vec![tasks[&task1.id].clone()];
        coalesce_mergeable_scheduled_inputs(&mut tasks, due)
    };
    assert_eq!(absorbed, 1, "second report joins the delivery");
    assert_eq!(groups.len(), 1);
    assert_eq!(
        groups[0].iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        vec![task1.id.as_str(), task2.id.as_str()]
    );

    let task3 = manager
        .create_scheduled_input(
            "s1",
            "[from 65] kind=escalation 发现严重矛盾".to_string(),
            now + 1000,
            "escalation".to_string(),
            true,
            "agent_message".to_string(),
            "".to_string(),
            0,
        )
        .expect("task3 created");
    assert_ne!(task1.id, task3.id);
    // 紧急消息不进入 2 分钟汇报防抖，但仍受 agent_message 默认 8 秒排队约束。
    assert!(task3.due_at < now + 120_000);
    assert!(task3.due_at >= now + 8_000);

    let tasks = manager.scheduled_input_tasks.lock().unwrap();
    assert_eq!(tasks.len(), 3);
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn test_queue_agent_messages_stay_independent_until_delivery() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }

    let now = crate::terminal::manager::current_timestamp_millis();
    let first = manager
        .create_scheduled_input(
            "s1",
            "[from 10] 排队消息一".to_string(),
            now + 1000,
            "q1".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("first queue message");
    let second = manager
        .create_scheduled_input(
            "s1",
            "[from 11] 排队消息二".to_string(),
            now + 60_000,
            "q2".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("second queue message merged");

    assert_ne!(first.id, second.id, "queueing must keep messages independent");
    assert_ne!(first.due_at, second.due_at);
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[&first.id].text, "[from 10] 排队消息一");
        assert_eq!(tasks[&second.id].text, "[from 11] 排队消息二");
    }

    // 到期派发时才合并：锚点是最早到期的任务，吸收仍排队的普通消息。
    let (groups, absorbed) = {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        let due = vec![tasks[&first.id].clone()];
        coalesce_mergeable_scheduled_inputs(&mut tasks, due)
    };
    assert_eq!(absorbed, 1, "queued message is claimed at delivery time");
    assert_eq!(groups.len(), 1);
    assert_eq!(
        groups[0].iter().map(|t| t.id.as_str()).collect::<Vec<_>>(),
        vec![first.id.as_str(), second.id.as_str()]
    );
    let body = compose_scheduled_delivery_body(&groups[0]);
    assert!(body.contains(&format!("[delivery:{}]", first.id)));
    assert!(body.contains(&format!("[delivery:{}]", second.id)));
    let tasks = manager.scheduled_input_tasks.lock().unwrap();
    assert_eq!(tasks[&second.id].status, "dispatching");
    assert_eq!(tasks[&second.id].parent_task_id, first.id);
    drop(tasks);
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn test_delivery_coalescing_merges_window_and_skips_urgent_wake_and_far_future() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }

    let now = crate::terminal::manager::current_timestamp_millis();
    let queued = manager
        .create_scheduled_input(
            "s1",
            "[from 10] 排队消息".to_string(),
            now + 1000,
            "q".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("queue message");
    let dispatch = manager
        .create_scheduled_input(
            "s1",
            "[派单] 新任务".to_string(),
            now + 1000,
            "p".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("dispatch message stays queued independently");
    assert_ne!(queued.id, dispatch.id);

    let urgent = manager
        .create_scheduled_input(
            "s1",
            "kind=escalation 紧急中断".to_string(),
            now + 1000,
            "u".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("urgent message stays independent");
    assert_ne!(queued.id, urgent.id);

    let scheduled = manager
        .create_scheduled_input(
            "s1",
            "定时粘贴内容".to_string(),
            now + 120_000,
            "s".to_string(),
            true,
            "paste".to_string(),
            String::new(),
            0,
        )
        .expect("scheduled paste stays independent");
    assert_ne!(queued.id, scheduled.id);
    assert_eq!(scheduled.due_at, now + 120_000);

    let wake = manager
        .create_scheduled_input(
            "s1",
            "[from 10] 自唤醒检查".to_string(),
            now + 1000,
            "webclx-wake-v1:abc".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("wake stays independent");
    assert_ne!(queued.id, wake.id);
    assert_eq!(wake.due_at, now + 1000, "wake keeps explicit due_at");

    let far_future = manager
        .create_scheduled_input(
            "s1",
            "[from 12] 超出3分钟窗口消息".to_string(),
            now + 240_000,
            "far".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("far future message stays independent");

    let later = manager
        .create_scheduled_input(
            "s1",
            "[from 11] 后续普通消息".to_string(),
            now + 1000,
            "q2".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("later queue message stays independent while queued");
    assert_ne!(later.id, queued.id, "queueing must not merge");
    assert_ne!(later.id, wake.id);

    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks.len(), 7);
        assert!(tasks[&queued.id].text.contains("排队消息"));
        assert!(!tasks[&queued.id].text.contains("后续普通消息"));
    }

    // 投递期合并按时间窗吸收普通与派单 agent 消息；紧急中断、wake、定时粘贴与超窗远期任务独立投递。
    let (groups, _) = {
        let mut tasks = manager.scheduled_input_tasks.lock().unwrap();
        let due = vec![tasks[&queued.id].clone()];
        coalesce_mergeable_scheduled_inputs(&mut tasks, due)
    };
    assert_eq!(groups.len(), 1);
    let merged_ids: std::collections::HashSet<&str> =
        groups[0].iter().map(|t| t.id.as_str()).collect();
    assert_eq!(groups[0].len(), 3, "queued + dispatch + later merge within 3m window");
    assert!(merged_ids.contains(queued.id.as_str()));
    assert!(merged_ids.contains(dispatch.id.as_str()));
    assert!(merged_ids.contains(later.id.as_str()));

    let tasks = manager.scheduled_input_tasks.lock().unwrap();
    for id in [&urgent.id, &wake.id, &scheduled.id, &far_future.id] {
        assert!(tasks[id].status.is_empty(), "excluded/out-of-window tasks stay queued");
        assert!(tasks[id].parent_task_id.is_empty());
    }
    drop(tasks);
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn report_debounce_does_not_merge_into_confirmed_history() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }
    manager.update_report_debounce_seconds(120);

    let now = crate::terminal::manager::current_timestamp_millis();
    let previous = manager
        .create_scheduled_input(
            "s1",
            "[from 74] kind=completed 旧报告 evidence=/tmp/old.md".to_string(),
            now + 1000,
            "old report".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("previous report created");
    manager
        .scheduled_input_tasks
        .lock()
        .unwrap()
        .get_mut(&previous.id)
        .expect("previous task remains stored")
        .status = "confirmed".into();

    let next = manager
        .create_scheduled_input(
            "s1",
            "[from 59] kind=completed 新报告 evidence=/tmp/new.md".to_string(),
            now + 2000,
            "new report".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("new report created independently");

    assert_ne!(previous.id, next.id);
    assert_eq!(next.status, "queued");
    let tasks = manager.scheduled_input_tasks.lock().unwrap();
    assert_eq!(tasks.len(), 2);
    assert_eq!(tasks[&previous.id].status, "confirmed");
    assert!(tasks[&previous.id].text.contains("旧报告"));
    assert!(!tasks[&previous.id].text.contains("新报告"));
    assert!(tasks[&next.id].text.contains("新报告"));
    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn test_scheduled_input_message_queue_and_three_minute_interval() {
    let base_dir = std::env::temp_dir().join(format!(
        "webclx-test-msg-queue-{}",
        crate::terminal::manager::current_timestamp_millis()
    ));
    let _ = std::fs::create_dir_all(&base_dir);
    let state_file = base_dir.join("state.json");
    let manager = TerminalManager::new(state_file);
    let mut session = stored_test_terminal_session("s1");
    session.name = "test-session".to_string();
    {
        let mut state = manager.state.write().unwrap();
        state.sessions_by_id.insert("s1".to_string(), session);
    }

    // 1. 默认 queue 时间为 8 秒
    assert_eq!(manager.message_queue_seconds(), 8);
    let now = crate::terminal::manager::current_timestamp_millis();
    let task1 = manager
        .create_scheduled_input(
            "s1",
            "[from 10] task 1".to_string(),
            now + 1000,
            "t1".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("task1 created");
    // 未接收过消息时，agent_message 默认排队至少 8 秒
    assert!(task1.due_at >= now + 8_000);

    // 2. 模拟终端刚接收到消息（10 秒前）
    let received_at = now - 10_000;
    manager.record_session_message_received("s1", received_at);
    assert_eq!(manager.session_last_message_received_at("s1"), received_at);

    // 3. 收到新消息且距上次收信低于 3 分钟时，对齐到上次收信后的 3 分钟窗口终点（received_at + 180s），
    //    而不是每次按当前时刻重推 3 分钟；紧急中断消息不受 3 分钟冷却限制。
    let now2 = crate::terminal::manager::current_timestamp_millis();
    let expected_window_end = received_at + 180_000;
    let task2 = manager
        .create_scheduled_input(
            "s1",
            "[派单] task 2".to_string(),
            now2 + 1000,
            "t2".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("task2 created");
    assert_eq!(task2.due_at, expected_window_end);

    let urgent_task = manager
        .create_scheduled_input(
            "s1",
            "kind=escalation 紧急任务".to_string(),
            now2 + 1000,
            "urgent".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("urgent task created");
    assert!(urgent_task.due_at >= now2 + 8_000);
    assert!(urgent_task.due_at < expected_window_end);

    // 4. 模拟接收时间已过 4 分钟（240 秒前）
    manager.record_session_message_received("s1", now2 - 240_000);
    let now3 = crate::terminal::manager::current_timestamp_millis();
    let task3 = manager
        .create_scheduled_input(
            "s1",
            "[派单] task 3".to_string(),
            now3 + 8_000,
            "t3".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("task3 created");
    // 间隔 >= 3 分钟，不被强制延后 3 分钟
    assert!(task3.due_at < now3 + 180_000);
    assert!(task3.due_at >= now3 + 8_000);

    let _ = std::fs::remove_dir_all(base_dir);
}

fn repeat_test_session_info(
    id: &str,
    busy: bool,
    idle: bool,
    activity_state: &str,
) -> crate::terminal::TerminalSessionInfo {
    crate::terminal::TerminalSessionInfo {
        id: id.to_string(),
        name: id.to_string(),
        previous_names: Vec::new(),
        title: None,
        user_name: "root".to_string(),
        codex_api_preset_name: String::new(),
        codex_api_base_url: String::new(),
        origin: crate::terminal::TerminalSessionOrigin::Normal,
        owner_key: String::new(),
        path: "/tmp".to_string(),
        icon_project_path: "/tmp".to_string(),
        display_path: "/tmp".to_string(),
        alive: true,
        connected: true,
        busy,
        activity_state: activity_state.to_string(),
        activity_label: String::new(),
        activity_agent: Some("Codex".to_string()),
        model_family: String::new(),
        activity_error_keyword: None,
        activity_error_signature: None,
        activity_error_continue_sent: false,
        activity_error_input_queued: false,
        activity_error_auto_continue_at: None,
        last_output_at: 1,
        idle,
        hidden: false,
        auto_compact_disabled: false,
        created_at: 1,
        last_opened_at: 1,
        group_token: String::new(),
        group_color: String::new(),
        group_name: String::new(),
        group_role: String::new(),
        group_order: 0,
        group_fixed_order: false,
    }
}

#[test]
fn test_idle_session_early_flush_and_urgent_pull_forward() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }

    let now = crate::terminal::manager::current_timestamp_millis();
    manager.record_session_message_received("s1", now - 10_000);

    let msg_a = manager
        .create_scheduled_input(
            "s1",
            "[from 19] [派单] sub1".to_string(),
            now + 3_000,
            "a".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("msg_a created");
    let msg_b = manager
        .create_scheduled_input(
            "s1",
            "[from 19] 补充约束".to_string(),
            now + 5_000,
            "b".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("msg_b created");
    let far_future = manager
        .create_scheduled_input(
            "s1",
            "[from 19] 远期检查".to_string(),
            now + 600_000,
            "far".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("far_future created");

    // 忙碌中不提前刷新
    let busy_sessions = vec![repeat_test_session_info("s1", true, false, "working")];
    assert_eq!(manager.flush_idle_coalesced_scheduled_inputs(&busy_sessions, now + 10_000), 0);

    // 空闲且停留满 min_quiet_millis 后，窗内两条可合并消息立刻提前至 flush_at；远期保留
    let idle_sessions = vec![repeat_test_session_info("s1", false, true, "completed")];
    let flush_at = now + 10_000;
    let promoted = manager.flush_idle_coalesced_scheduled_inputs(&idle_sessions, flush_at);
    assert_eq!(promoted, 2);
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks[&msg_a.id].due_at_millis, flush_at);
        assert_eq!(tasks[&msg_b.id].due_at_millis, flush_at);
        assert_eq!(tasks[&far_future.id].due_at_millis, now + 600_000);
    }

    // 再入队一条窗内普通消息后发送紧急升级消息，应把窗内积压消息一并拉前到紧急时间点
    let msg_c = manager
        .create_scheduled_input(
            "s1",
            "[from 19] 后续补充".to_string(),
            now + 3_000,
            "c".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("msg_c created");
    let urgent = manager
        .create_scheduled_input(
            "s1",
            "[from 19] [紧急中断] 立即停工".to_string(),
            now + 1_000,
            "urgent".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("urgent created");
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks[&msg_c.id].due_at_millis, urgent.due_at);
        assert_eq!(tasks[&far_future.id].due_at_millis, now + 600_000);
    }

    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn repeat_spec_validation_daily_weekly_and_invalid_inputs() {
    use super::scheduled_input::{NormalizedRepeatSpec, normalize_scheduled_input_repeat_spec};

    assert_eq!(
        normalize_scheduled_input_repeat_spec("", 0, "", &[]).unwrap(),
        NormalizedRepeatSpec::default()
    );
    assert_eq!(
        normalize_scheduled_input_repeat_spec("none", 0, "09:00", &[1]).unwrap(),
        NormalizedRepeatSpec::default()
    );
    assert_eq!(
        normalize_scheduled_input_repeat_spec("daily", 86_400_000, "09:30", &[1, 2]).unwrap(),
        NormalizedRepeatSpec {
            repeat_mode: "daily".to_string(),
            repeat_interval_millis: 0,
            repeat_time: "09:30".to_string(),
            repeat_weekdays: Vec::new(),
        }
    );
    assert_eq!(
        normalize_scheduled_input_repeat_spec("weekly", 604_800_000, "08:05", &[5, 1, 5, 3])
            .unwrap(),
        NormalizedRepeatSpec {
            repeat_mode: "weekly".to_string(),
            repeat_interval_millis: 0,
            repeat_time: "08:05".to_string(),
            repeat_weekdays: vec![1, 3, 5],
        }
    );

    for bad in [
        ("daily", 0, "9:30", vec![]),
        ("daily", 0, "24:00", vec![]),
        ("daily", 0, "12:60", vec![]),
        ("weekly", 0, "09:00", vec![]),
        ("weekly", 0, "09:00", vec![7]),
        ("interval", 0, "", vec![]),
        ("monthly", 0, "09:00", vec![]),
    ] {
        assert!(
            normalize_scheduled_input_repeat_spec(bad.0, bad.1, bad.2, &bad.3).is_err(),
            "spec {bad:?} must be rejected"
        );
    }
}

#[test]
fn daily_and_weekly_fire_times_use_local_timezone() {
    use super::scheduled_input::{next_daily_fire_millis, next_weekly_fire_millis};
    use runtime_paths_core::local_time::{local_calendar_to_epoch_secs, unix_epoch_to_local_parts};

    let base_secs = local_calendar_to_epoch_secs(2026, 11, 19, 9, 0, 0).expect("local epoch");
    let base_ms = u64::try_from(base_secs).unwrap() * 1000;

    let same_day = next_daily_fire_millis(base_ms, 9, 30).unwrap();
    let same_parts = unix_epoch_to_local_parts(i64::try_from(same_day / 1000).unwrap()).unwrap();
    assert_eq!(
        (
            same_parts.year,
            same_parts.month,
            same_parts.day,
            same_parts.hour,
            same_parts.minute
        ),
        (2026, 11, 19, 9, 30)
    );

    let next_day = next_daily_fire_millis(base_ms, 9, 0).unwrap();
    let next_parts = unix_epoch_to_local_parts(i64::try_from(next_day / 1000).unwrap()).unwrap();
    assert_eq!(
        (
            next_parts.year,
            next_parts.month,
            next_parts.day,
            next_parts.hour,
            next_parts.minute
        ),
        (2026, 11, 20, 9, 0)
    );

    // 2026-11-19 is Thursday; selecting Monday(1) and Friday(5) at 08:00 picks Friday 2026-11-20.
    let fri = next_weekly_fire_millis(base_ms, &[1, 5], 8, 0).unwrap();
    let fri_parts = unix_epoch_to_local_parts(i64::try_from(fri / 1000).unwrap()).unwrap();
    assert_eq!(
        (fri_parts.year, fri_parts.month, fri_parts.day, fri_parts.hour, fri_parts.minute),
        (2026, 11, 20, 8, 0)
    );
}

#[test]
fn daily_and_weekly_recurring_claim_spawns_oneshot_child_and_advances_without_backfill() {
    use runtime_paths_core::local_time::local_calendar_to_epoch_secs;

    let mut daily_parent = repeat_test_task("daily-1", 1, 0);
    daily_parent.repeat_mode = "daily".to_string();
    daily_parent.repeat_time = "09:30".to_string();

    let mut weekly_parent = repeat_test_task("weekly-1", 1, 0);
    weekly_parent.repeat_mode = "weekly".to_string();
    weekly_parent.repeat_time = "08:00".to_string();
    weekly_parent.repeat_weekdays = vec![1, 5];

    let mut tasks = HashMap::new();
    tasks.insert(daily_parent.id.clone(), daily_parent);
    tasks.insert(weekly_parent.id.clone(), weekly_parent);

    let now_secs = local_calendar_to_epoch_secs(2026, 11, 19, 10, 0, 0).unwrap();
    let now_ms = u64::try_from(now_secs).unwrap() * 1000;
    let due = claim_due_scheduled_input_tasks(&mut tasks, now_ms, None).unwrap();

    assert_eq!(due.len(), 2, "missed cycles must coalesce into one child per parent");
    for child in &due {
        assert_eq!(child.status, "dispatching");
        assert_eq!(child.repeat_interval_millis, 0);
        assert!(child.repeat_mode.is_empty());
        assert!(child.repeat_time.is_empty());
        assert!(child.repeat_weekdays.is_empty());
        assert!(child.parent_task_id == "daily-1" || child.parent_task_id == "weekly-1");
    }

    let expected_daily_secs = local_calendar_to_epoch_secs(2026, 11, 20, 9, 30, 0).unwrap();
    let expected_weekly_secs = local_calendar_to_epoch_secs(2026, 11, 20, 8, 0, 0).unwrap();
    assert_eq!(tasks["daily-1"].status, "");
    assert_eq!(
        tasks["daily-1"].due_at_millis,
        u64::try_from(expected_daily_secs).unwrap() * 1000
    );
    assert_eq!(tasks["weekly-1"].status, "");
    assert_eq!(
        tasks["weekly-1"].due_at_millis,
        u64::try_from(expected_weekly_secs).unwrap() * 1000
    );
}

#[test]
fn create_persist_reload_and_update_daily_weekly_tasks() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().expect("state lock");
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }

    let created = manager
        .create_scheduled_input_with_repeat(
            "s1",
            "daily ping".to_string(),
            0,
            "每天 09:30".to_string(),
            true,
            "paste".to_string(),
            String::new(),
            86_400_000,
            "daily".to_string(),
            "09:30".to_string(),
            Vec::new(),
        )
        .expect("daily task creation must succeed with due_at=0");
    assert_eq!(created.repeat_mode, "daily");
    assert_eq!(created.repeat_interval_millis, 0);
    assert_eq!(created.repeat_time, "09:30");
    assert!(created.repeat_weekdays.is_empty());
    assert!(created.due_at_millis > terminal_core::current_timestamp_millis());

    let reloaded = load_terminal_scheduled_input_tasks(&manager.scheduled_input_file);
    assert_eq!(reloaded[&created.id].repeat_mode, "daily");
    assert_eq!(reloaded[&created.id].repeat_time, "09:30");

    let updated = manager
        .update_scheduled_input(
            &created.id,
            ScheduledInputUpdate {
                repeat_mode: Some("weekly".to_string()),
                repeat_time: Some("10:15".to_string()),
                repeat_weekdays: Some(vec![5, 1, 3]),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect("updating daily -> weekly without due_at must compute next weekly fire");
    assert_eq!(updated.repeat_mode, "weekly");
    assert_eq!(updated.repeat_time, "10:15");
    assert_eq!(updated.repeat_weekdays, vec![1, 3, 5]);
    assert_eq!(updated.repeat_interval_millis, 0);

    let cleared = manager
        .update_scheduled_input(
            &created.id,
            ScheduledInputUpdate {
                repeat_mode: Some("none".to_string()),
                ..ScheduledInputUpdate::default()
            },
        )
        .expect("switching repeat_mode to none must clear recurrence");
    assert_eq!(cleared.repeat_mode, "");
    assert_eq!(cleared.repeat_time, "");
    assert!(cleared.repeat_weekdays.is_empty());
    assert_eq!(cleared.repeat_interval_millis, 0);

    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn test_idle_agent_state_flushes_coalesced_scheduled_inputs_and_ignores_future_timestamp() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }
    manager.update_report_debounce_seconds(120);

    let now = crate::terminal::manager::current_timestamp_millis();
    // 模拟一次历史收信（已过 10s，处于 3 分钟汇聚窗内）
    manager.record_session_message_received("s1", now - 10_000);

    let cooldown_msg = manager
        .create_scheduled_input(
            "s1",
            "[from 19] [派单] 普通任务".to_string(),
            now + 8_000,
            "cooldown".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("cooldown msg created");
    assert!(cooldown_msg.due_at >= now + 169_000);

    let report_msg = manager
        .create_scheduled_input(
            "s1",
            "[from 19] kind=progress 阶段汇报".to_string(),
            now + 8_000,
            "report".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("report msg created");
    assert!(report_msg.due_at >= now + 119_000);

    // 忙碌中不提前刷新
    let busy_sessions = vec![repeat_test_session_info("s1", true, false, "working")];
    assert_eq!(manager.flush_idle_coalesced_scheduled_inputs(&busy_sessions, now + 10_000), 0);

    // Agent 空闲提示符（activity_state="agent" 且 session.idle=false）在超过 min_quiet_millis 后应立即刷新
    let agent_idle_sessions = vec![repeat_test_session_info("s1", false, false, "agent")];
    let flush_at = now + 10_000;
    let promoted = manager.flush_idle_coalesced_scheduled_inputs(&agent_idle_sessions, flush_at);
    assert_eq!(promoted, 2);
    {
        let tasks = manager.scheduled_input_tasks.lock().unwrap();
        assert_eq!(tasks[&cooldown_msg.id].due_at_millis, flush_at);
        assert_eq!(tasks[&report_msg.id].due_at_millis, flush_at);
    }

    // 未来时间戳（时钟回拨/异常）不得触发 3 分钟冷却，也不得阻断空闲刷新
    let now2 = crate::terminal::manager::current_timestamp_millis();
    manager.record_session_message_received("s1", now2 + 60_000);
    let after_skew = manager
        .create_scheduled_input(
            "s1",
            "[from 19] [派单] 时钟异常后消息".to_string(),
            now2 + 8_000,
            "skew".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("skew msg created");
    assert!(
        after_skew.due_at < now2 + 120_000,
        "future last_received_at must not trigger 3-minute cooldown"
    );
    let report_after_skew = manager
        .create_scheduled_input(
            "s1",
            "[from 19] kind=progress 时钟异常后汇报".to_string(),
            now2 + 8_000,
            "skew-report".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("skew report created");
    assert!(report_after_skew.due_at >= now2 + 119_000);
    let flush_skew_at = now2 + 10_000;
    let promoted_after_skew =
        manager.flush_idle_coalesced_scheduled_inputs(&agent_idle_sessions, flush_skew_at);
    assert_eq!(promoted_after_skew, 1);
    assert_eq!(
        manager.scheduled_input_tasks.lock().unwrap()[&report_after_skew.id].due_at_millis,
        flush_skew_at
    );

    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn test_failed_wake_and_paste_delivery_do_not_trigger_cooldown() {
    let (manager, base_dir) = repeat_test_manager();
    {
        let mut state = manager.state.write().unwrap();
        state
            .sessions_by_id
            .insert("s1".to_string(), stored_test_terminal_session("s1"));
    }

    let now = crate::terminal::manager::current_timestamp_millis();
    let wake_task = TerminalScheduledInputTask {
        status: "dispatching".to_string(),
        last_error: String::new(),
        id: "wake-1".to_string(),
        session_id: "s1".to_string(),
        terminal_name: "s1".to_string(),
        due_at_millis: now,
        created_at_millis: now,
        label: "webclx-wake-v1:test".to_string(),
        text: "[from s1] 自唤醒".to_string(),
        send_enter: true,
        task_type: "agent_message".to_string(),
        working_dir: String::new(),
        repeat_interval_millis: 0,
        repeat_mode: String::new(),
        repeat_time: String::new(),
        repeat_weekdays: Vec::new(),
        parent_task_id: String::new(),
    };
    let paste_task = TerminalScheduledInputTask {
        id: "paste-1".to_string(),
        label: "paste".to_string(),
        text: "echo hi".to_string(),
        task_type: "paste".to_string(),
        ..wake_task.clone()
    };
    let failed_agent_task = TerminalScheduledInputTask {
        id: "msg-fail-1".to_string(),
        label: "agent".to_string(),
        text: "[from s2] 正常任务".to_string(),
        task_type: "agent_message".to_string(),
        ..wake_task.clone()
    };

    for task in [&wake_task, &paste_task, &failed_agent_task] {
        manager
            .scheduled_input_tasks
            .lock()
            .unwrap()
            .insert(task.id.clone(), task.clone());
        let _ = manager.fire_scheduled_input_task_group(std::slice::from_ref(task));
    }

    assert_eq!(manager.session_last_message_received_at("s1"), 0);
    let now2 = crate::terminal::manager::current_timestamp_millis();
    let next = manager
        .create_scheduled_input(
            "s1",
            "[from 19] [派单] 新任务".to_string(),
            now2 + 8_000,
            "next".to_string(),
            true,
            "agent_message".to_string(),
            String::new(),
            0,
        )
        .expect("next msg created");
    assert!(
        next.due_at < now2 + 120_000,
        "wake/paste/failed deliveries must not enter 3-minute cooldown"
    );

    let _ = std::fs::remove_dir_all(base_dir);
}

#[test]
fn test_prune_last_message_received_at_drops_closed_expired_and_future_entries() {
    let (manager, base_dir) = repeat_test_manager();
    let now = crate::terminal::manager::current_timestamp_millis();
    manager.record_session_message_received("active_recent", now - 30_000);
    manager.record_session_message_received("active_expired", now - 200_000);
    manager.record_session_message_received("active_future", now + 60_000);
    manager.record_session_message_received("closed_recent", now - 10_000);

    let sessions = vec![
        repeat_test_session_info("active_recent", false, false, "agent"),
        repeat_test_session_info("active_expired", false, false, "agent"),
        repeat_test_session_info("active_future", false, false, "agent"),
    ];
    manager.prune_last_message_received_at(&sessions);

    assert!(manager.session_last_message_received_at("active_recent") > 0);
    assert_eq!(manager.session_last_message_received_at("active_expired"), 0);
    assert_eq!(manager.session_last_message_received_at("active_future"), 0);
    assert_eq!(manager.session_last_message_received_at("closed_recent"), 0);

    let _ = std::fs::remove_dir_all(base_dir);
}
