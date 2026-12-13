use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use settings_core::TerminalErrorKeywordAction;
use sha2::{Digest, Sha256};
use terminal_core::*;
use tokio::sync::{Notify, broadcast};
use tracing::{debug, info, warn};

use crate::{
    atomic_file, codex_launch::prepare_codex_history_command_for_user, filesystem, runtime_paths,
    settings::SettingsManager,
};

use super::{
    SESSION_EVENT_CHANNEL_CAPACITY, ScheduledInputUpdate,
    StoredTerminalAutoContinueScheduleRegistry, StoredTerminalPendingBuildRegistry,
    StoredTerminalRegistry, StoredTerminalScheduledInputRegistry, StoredTerminalSession,
    TERMINAL_MESSAGE_DELIVERY_LEDGER_FILE_NAME, TERMINAL_PENDING_BUILD_MAX_AGE_MS,
    TERMINAL_RECENT_OUTPUT_ACTIVE_MS, TERMINAL_WORKSPACE_RESTORE_FILE_NAME,
    TerminalActivitySnapshot, TerminalAutoContinueSchedule, TerminalAutoContinueSendOutcome,
    TerminalAutoContinueTask, TerminalEnvironmentSnapshot, TerminalErrorAutoContinueRecord,
    TerminalInputHistoryCapture, TerminalInputHistoryEntry, TerminalManager, TerminalManagerEvent,
    TerminalOutputObservation, TerminalPendingBuildRequest, TerminalPresetExtractionResponse,
    TerminalResumeRestoreRecord, TerminalScheduledInputTask, TerminalScheduledInputTaskInfo,
    TerminalSessionInfo, TerminalSessionOrigin, TerminalSessionSearchMatch,
    TerminalShutdownRestoreRegistry, TerminalState, TerminalWorkspaceRestoreFailure,
    TerminalWorkspaceRestoreInfo, TerminalWorkspaceRestoreRecord, TerminalWorkspaceRestoreRegistry,
    TerminalWorkspaceRestoreResult, TerminalWorkspaceRestoreSkip,
    activity::{
        TerminalAgentActivity, TerminalAgentDetector, terminal_compact_command_blocked_agent,
    },
    agent_session::{
        DetectedResumeSession, ResumeSessionDetector, codearts_user_messages_for_terminal,
        current_resume_agent_process_ids, detect_current_resume_session,
        detect_current_resume_session_complete, session_runs_rollout_agent, tmux_pane_current_path,
    },
    default_terminal_user_name, is_compile_notification, is_terminal_inter_agent_message,
    load_terminal_shutdown_restore_registry, persist_terminal_shutdown_restore_registry,
    session::TerminalSession,
    sort_terminal_shutdown_restore_records,
    tmux::{
        TmuxSessionStatus, capture_tmux_activity_pane_snapshot, capture_tmux_recent_pane_snapshot,
        capture_tmux_text_pane_snapshot, capture_tmux_visible_styled_pane_snapshot,
        capture_tmux_visible_text_pane_snapshot, create_fresh_tmux_session, destroy_tmux_session,
        detach_tmux_clients_for_sessions, ensure_tmux_session, send_tmux_buffer,
        send_tmux_enter_key, send_tmux_input, terminate_tmux_pane_process_tree,
        tmux_session_status,
    },
};

pub(in crate::terminal) mod account_rotation;
pub(super) mod activity_probe;
mod auto_continue_cron;
pub(in crate::terminal) mod model_catalog;
pub(in crate::terminal) use auto_continue_cron::terminal_auto_continue_due_millis;
use auto_continue_cron::{
    TERMINAL_AUTO_CONTINUE_CRON_MARKER_PREFIX, avoid_window_end_epoch_millis,
    terminal_auto_continue_cron_marker, terminal_auto_continue_cron_marker_prefix,
    terminal_auto_continue_due_marker, terminal_auto_continue_due_marker_prefix,
};
#[cfg(not(test))]
use auto_continue_cron::{
    now_within_active_window, terminal_auto_continue_cron_entry, terminal_auto_continue_cron_script,
};
#[cfg(test)]
pub(in crate::terminal) use auto_continue_cron::{
    now_within_active_window, terminal_auto_continue_cron_entry,
    terminal_auto_continue_cron_script, terminal_reset_time_epoch_millis,
};
mod cleanup;
mod composer_draft;
use activity_probe::{
    PROBE_SNAPSHOT_MAX_AGE, ProbeSnapshotCache, ProbeSnapshotCacheEntry, map_activity_probes,
};
mod crontab;
mod error_detection;
mod groups;
use groups::{
    compare_session_ids, default_terminal_group_color_avoiding,
    legacy_default_terminal_group_color, session_group_order, sorted_session_ids,
    terminal_group_change_affected_ids,
};
#[cfg(test)]
pub(in crate::terminal) use groups::{
    default_terminal_group_color, hsl_terminal_group_color, normalize_stored_terminal_group_color,
    sort_session_ids_by_recent_activity, update_session_group_locked,
};
#[cfg(not(test))]
use groups::{
    default_terminal_group_color, normalize_stored_terminal_group_color,
    sort_session_ids_by_recent_activity, update_session_group_locked,
};
mod model_probe;
#[cfg(test)]
pub(in crate::terminal) use model_probe::{
    collect_terminal_auto_continue_schedules, terminal_error_keyword_is_quota_like,
    terminal_model_family_from_snapshot, terminal_quota_preflight_uses_zhipu_provider,
    terminal_recent_output_has_quota_error, terminal_recent_output_uses_glm_model,
};
#[cfg(not(test))]
use model_probe::{
    collect_terminal_auto_continue_schedules, terminal_error_keyword_is_quota_like,
    terminal_quota_preflight_uses_zhipu_provider, terminal_recent_output_has_quota_error,
};
use model_probe::{
    terminal_error_keyword_is_payload_too_large, terminal_model_family_from_snapshot_with_agent,
    terminal_quota_retry_needs_glm_plan, terminal_session_error_continue_key,
    terminal_session_is_error_state,
};
mod output_fingerprint;
#[cfg(not(test))]
use output_fingerprint::{
    arm_attach_replay_output_locked, arm_output_observations_for_restore_locked,
    arm_restore_replay_output_locked, clear_restore_replay_output_locked,
    prepare_restored_output_observation_locked, rebaseline_terminal_output_locked,
    restore_replay_ends_on_working_locked, restore_system_probe_output_observation_locked,
    should_notify_session_list_sync,
};
#[cfg(test)]
pub(in crate::terminal) use output_fingerprint::{
    arm_attach_replay_output_locked, arm_output_observations_for_restore_locked,
    arm_restore_replay_output_locked, clear_restore_replay_output_locked,
    prepare_restored_output_observation_locked, rebaseline_terminal_output_locked,
    restore_replay_ends_on_working_locked, restore_system_probe_output_observation_locked,
    should_notify_session_list_sync,
};
use output_fingerprint::{
    find_terminal_output_match, mark_session_output_viewed_locked, observe_terminal_output_locked,
};
mod state_store;
#[cfg(all(test, target_os = "linux"))]
mod shutdown_restore_tests;
use composer_draft::{ComposerAgent, ComposerScan, composer_clear_keystrokes};
use output_fingerprint::terminal_output_fingerprint;
pub(in crate::terminal) use state_store::clamp_input_history_entries;
#[cfg(test)]
pub(in crate::terminal) use state_store::{
    capture_terminal_input_history, filter_terminal_input_history_entries, load_terminal_state,
};
use state_store::{
    collect_stored_input_histories, collect_stored_output_observations, collect_stored_sessions,
    record_session_input_locked, rollout_history_entries,
};
#[cfg(not(test))]
use state_store::{filter_terminal_input_history_entries, load_terminal_state};
pub(crate) mod message_ledger;
use message_ledger::{DeliveryRecord, DeliveryState, TerminalMessageLedger};
mod scheduled_delivery;
#[cfg(not(test))]
pub(super) use scheduled_delivery::pane_has_selection_dialog;
#[cfg(not(test))]
use scheduled_delivery::submit_message_enter_unless_queued;
use scheduled_delivery::{
    ProductionScheduledIo, ScheduledBodyIdentity, ScheduledDeliveryOutcome,
    best_effort_composer_draft, run_scheduled_delivery, scheduled_input_reconcile_candidate,
    scheduled_outcome_to_status,
};
#[cfg(test)]
pub(in crate::terminal) use scheduled_delivery::{
    pane_has_selection_dialog, scheduled_input_body, submit_message_enter_unless_queued,
    submit_scheduled_message,
};
#[cfg(test)]
mod scheduled_delivery_tests;
pub(crate) mod scheduled_input;
#[cfg(test)]
mod scheduled_input_repeat_tests;
pub(in crate::terminal) use crontab::parse_auto_continue_due_epochs;

use crontab::{
    current_crontab, install_crontab, rewrite_crontab_without_markers,
    sanitize_cron_file_component, set_executable_mode, shell_quote_cron,
};

pub(crate) use scheduled_input::deduplicate_consecutive_sender_tags;
use scheduled_input::{
    claim_and_persist_due_scheduled_input_tasks, load_terminal_scheduled_input_tasks,
    normalize_scheduled_input_text, persist_terminal_scheduled_input_registry,
    prune_completed_scheduled_input_tasks, scheduled_input_task_info, scheduled_input_task_infos,
};

pub(in crate::terminal) type TerminalScheduledInputBatchSender =
    Arc<dyn Fn(&TerminalManager, Vec<Vec<TerminalScheduledInputTask>>) + Send + Sync>;

pub(in crate::terminal) type TerminalScheduledInputGroupSender =
    Arc<dyn Fn(&TerminalManager, &[TerminalScheduledInputTask]) -> Result<()> + Send + Sync>;

#[cfg_attr(not(test), allow(dead_code))]
pub(in crate::terminal) type TerminalScheduledInputOneSender =
    Arc<dyn Fn(&TerminalManager, &TerminalScheduledInputTask) -> Result<()> + Send + Sync>;

#[derive(Default)]
struct RestoreShutdownResult {
    succeeded: HashSet<String>,
    skipped: Vec<(String, String)>,
    failed: Vec<(String, String)>,
}

use error_detection::{
    TerminalErrorKeywordMatch, terminal_cline_idle_prompt_from_snapshot,
    terminal_error_keyword_match,
};

pub(super) use error_detection::{
    TERMINAL_CODEX_PRESET_LINE_LIMIT, terminal_codex_idle_prompt_from_snapshot,
    terminal_codex_turn_in_progress_from_snapshot, terminal_compacting_status_from_snapshot,
    terminal_error_keyword_match_from_snapshot,
    terminal_explicit_working_status_match_from_snapshot, terminal_snapshot_context_percent_used,
    terminal_snapshot_has_compact_completion, terminal_worked_status_match_from_snapshot,
    terminal_working_status_match_from_snapshot,
};

pub(super) use error_detection::is_terminal_continue_line;
pub(super) use error_detection::terminal_snapshot_compact_model_key;

#[cfg(test)]
pub(super) use error_detection::{
    terminal_error_has_continue_after, terminal_error_has_queued_input_after,
    terminal_error_reset_time_from_tail, terminal_tail_error_keyword,
    terminal_tail_error_keyword_with_manual_interrupt_policy, terminal_tail_has_compacting_status,
    terminal_tail_has_worked_status, terminal_tail_has_working_status,
};

const TERMINAL_AUTO_CONTINUE_CRON_FALLBACK_DELAY_MS: u64 = 5_000;
const TERMINAL_ERROR_AUTO_CONTINUE_SCAN_MS: u64 = 5_000;
/// 服务端自动压缩：待查看需要稳定多久才发送 `/compact`（8 秒倒计时）。
const TERMINAL_AUTO_COMPACT_SETTLE_MS: u64 = 8_000;
/// 服务端自动压缩：同一终端两次发送之间的最小间隔。
const TERMINAL_AUTO_COMPACT_MIN_INTERVAL_MS: u64 = 60_000;

/// 压缩完成后、用户查看该终端输出之前不再自动压缩，等价于前端的“已压缩”标记：
/// 只要查看确认仍停在压缩完成那一刻或更早，就保持抑制。
pub(super) fn idle_auto_compact_holds_after_compaction(
    compact_completed_output_at: Option<u64>,
    last_viewed_output_at: u64,
    last_output_at: u64,
) -> bool {
    compact_completed_output_at.is_some_and(|completed_at| {
        last_viewed_output_at <= completed_at && last_output_at <= completed_at
    })
}

/// 服务端自动压缩的发送判据：待查看已稳定、距上次发送足够久、且其后有新输出。
pub(super) fn idle_auto_compact_due(
    completed_since: u64,
    last_sent_at: Option<u64>,
    last_sent_output_at: u64,
    last_output_at: u64,
    now: u64,
) -> bool {
    now.saturating_sub(completed_since) >= TERMINAL_AUTO_COMPACT_SETTLE_MS
        && last_sent_at
            .is_none_or(|last| now.saturating_sub(last) >= TERMINAL_AUTO_COMPACT_MIN_INTERVAL_MS)
        && last_output_at > last_sent_output_at
}
const TERMINAL_CONTINUE_COMMAND: &str = "继续";
const TERMINAL_COMMAND_ENTER_DELAY_MS: u64 = 120;
const TERMINAL_PRESET_STATUS_TIMEOUT: Duration = Duration::from_secs(7);
const TERMINAL_PRESET_STATUS_POLL: Duration = Duration::from_millis(120);
const TERMINAL_FORCE_RESUME_EXIT_TIMEOUT: Duration = Duration::from_secs(4);
const TERMINAL_FORCE_RESUME_EXIT_POLL: Duration = Duration::from_millis(100);
const TERMINAL_FORCE_RESUME_SHELL_SETTLE: Duration = Duration::from_millis(250);
/// 清空草稿后等待 TUI 重绘再回读的间隔。
const COMPOSER_DRAFT_CLEAR_SETTLE: Duration = Duration::from_millis(120);
/// 清空草稿的最大尝试次数。
const COMPOSER_DRAFT_CLEAR_ATTEMPTS: usize = 1;
/// 正文提交后等待输入框变空的最长时间，超时则不再还原草稿。
const COMPOSER_DRAFT_RESTORE_TIMEOUT: Duration = Duration::from_millis(1_500);
const COMPOSER_DRAFT_RESTORE_POLL: Duration = Duration::from_millis(120);
/// 无法自动还原时，草稿原文落在该 tmux 粘贴缓冲区里。
const COMPOSER_DRAFT_RECOVERY_BUFFER: &str = "webclx-user-draft";
const TERMINAL_ACTIVITY_PROBE_CACHE_TTL: Duration = Duration::from_secs(1);
const TERMINAL_CHILD_REAPER_INTERVAL: Duration = Duration::from_secs(1);
/// Slash command that compacts the conversation to free context-window room.
const TERMINAL_COMPACT_COMMAND: &str = "/compact";
/// Delay between typing a slash command and the first Enter, mirroring the
/// frontend MOBILE_SLASH_COMMAND_ENTER_DELAY_MS so Codex registers the command.
pub(crate) const TERMINAL_SLASH_COMMAND_ENTER_DELAY_MS: u64 = 500;
/// Delay between the first and second Enter for a slash command, mirroring the
/// frontend MOBILE_SLASH_COMMAND_CONFIRM_DELAY_MS so Codex confirms the dialog.
pub(crate) const TERMINAL_SLASH_COMMAND_CONFIRM_DELAY_MS: u64 = 120;
/// Pane rows scanned for a live compaction progress line. The TUI renders its
/// input box and footer below that line, so the window is wider than the
/// working-status window.
const TERMINAL_COMPACTING_LINE_LIMIT: u32 = 15;
static TERMINAL_ACTIVITY_PROBE_SEQUENCE: AtomicU64 = AtomicU64::new(1);
const CODEX_COMMAND_ENV_WRAPPER_HEADER: &str = "#!/bin/sh\n# WEBCLX_CODEX_COMMAND_ENV_WRAPPER\n";
// An auto-continue cron entry is a one-shot moment (M H DoM Mo *). If its next
// calendar occurrence is more than a day in the future it means that one-shot
// moment already passed this year without firing and the entry is an orphan
// that will not re-arm within the same year. Treat it as expired so it is
// pruned and archived instead of lingering in the task list forever.
// Cap how many expired entries we keep in the history file (used in auto_continue_cron).

/// Effective cooldown for the Nth consecutive auto-continue attempt.
///
/// `base_interval_millis` is the configured flat interval and `backoff_factor`
/// is the per-attempt multiplier (e.g. 1.5). The first attempt uses the base;
/// each subsequent attempt multiplies by `backoff_factor^(attempts-1)`,
/// saturating at `backoff_max_millis`. The factor is clamped to >= 1.0 and the
/// configured cap cannot shrink the wait below the base interval.
pub(in crate::terminal) fn auto_continue_backoff_interval_millis(
    base_interval_millis: u64,
    consecutive_attempts: u32,
    backoff_factor: f64,
    backoff_max_millis: u64,
) -> u64 {
    let base = base_interval_millis.max(1);
    if consecutive_attempts <= 1 {
        return base;
    }
    // Guard against NaN / sub-unit factors that would shrink the wait.
    let factor = if backoff_factor.is_nan() || backoff_factor < 1.0 {
        1.0
    } else {
        backoff_factor
    };
    let exponent = (consecutive_attempts - 1).min(20) as i32;
    let multiplier = factor.powi(exponent);
    let grown = (base as f64 * multiplier).round();
    let effective_max = backoff_max_millis.max(base);
    grown.clamp(base as f64, effective_max as f64) as u64
}

pub(in crate::terminal) fn auto_continue_retry_at_millis(
    last_sent_at_millis: Option<u64>,
    interval_millis: u64,
    now_millis: u64,
) -> Option<u64> {
    let retry_at_millis = last_sent_at_millis?.saturating_add(interval_millis.max(1));
    (now_millis < retry_at_millis).then_some(retry_at_millis)
}

impl TerminalManager {
    #[allow(dead_code)] // 仅被测试构造路径使用（login/upstream_proxy 的 #[cfg(test)]）。
    pub fn new(state_file: PathBuf) -> Self {
        cleanup_legacy_command_env_dir(&state_file);
        let archive_file = state_file.with_file_name(RESUME_ARCHIVE_FILE_NAME);
        let scheduled_input_file =
            state_file.with_file_name(super::TERMINAL_SCHEDULED_INPUT_FILE_NAME);
        let auto_continue_file =
            state_file.with_file_name(super::TERMINAL_AUTO_CONTINUE_SCHEDULE_FILE_NAME);
        let pending_build_file = state_file.with_file_name(super::TERMINAL_PENDING_BUILD_FILE_NAME);
        let (mut state, next_ordinal, dirty) = load_terminal_state(&state_file, &HashSet::new());
        arm_output_observations_for_restore_locked(&mut state);
        let scheduled_input_tasks = load_terminal_scheduled_input_tasks(&scheduled_input_file);
        let auto_continue_schedules = load_terminal_auto_continue_tasks(&auto_continue_file);
        let pending_build_requests = load_terminal_pending_build_requests(&pending_build_file);
        let auto_compact_settings_file =
            state_file.with_file_name(super::TERMINAL_AUTO_COMPACT_SETTINGS_FILE_NAME);
        let auto_compact_settings =
            load_terminal_auto_compact_settings(&auto_compact_settings_file);
        let (event_sender, _) = broadcast::channel(SESSION_EVENT_CHANNEL_CAPACITY);
        let manager = Self {
            state: Arc::new(std::sync::RwLock::new(state)),
            state_file: Arc::new(state_file),
            registry_write_lock: Arc::new(Mutex::new(())),
            workspace_restore_write_lock: Arc::new(Mutex::new(())),
            input_persist_work: Arc::new(Mutex::new((false, false))),
            input_capture_work: Arc::new(Mutex::new((false, std::collections::VecDeque::new()))),
            archive_file: Arc::new(archive_file),
            scheduled_input_file: Arc::new(scheduled_input_file),
            auto_continue_file: Arc::new(auto_continue_file),
            pending_build_file: Arc::new(pending_build_file),
            auto_compact_settings_file: Arc::new(auto_compact_settings_file),
            auto_compact_settings: Arc::new(std::sync::RwLock::new(auto_compact_settings)),
            shutdown_restore_file: Arc::new(PathBuf::new()),
            workspace_restore_file: Arc::new(PathBuf::new()),
            env_snapshot: Arc::new(TerminalEnvironmentSnapshot {
                workspace_root: PathBuf::new(),
                display_root: PathBuf::new(),
                user_profile: runtime_paths::resolve_current_user_profile().unwrap_or_else(|| {
                    runtime_paths::resolve_user_profile(&default_terminal_user_name())
                        .expect("default terminal user should resolve")
                }),
                proxy_env: Vec::new(),
            }),
            next_id: Arc::new(AtomicU64::new(next_ordinal.max(1))),
            event_sender,
            auto_continue_schedules: Arc::new(std::sync::Mutex::new(auto_continue_schedules)),
            auto_continue_notify: Arc::new(Notify::new()),
            per_session_runtime: Arc::new(std::sync::Mutex::new(HashMap::new())),
            pending_build_requests: Arc::new(std::sync::Mutex::new(pending_build_requests)),
            auto_continue_interval_seconds: Arc::new(AtomicU64::new(u64::from(
                settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_INTERVAL_SECONDS,
            ))),
            auto_continue_backoff_factor: Arc::new(AtomicU64::new(
                (settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_BACKOFF_FACTOR * 1000.0) as u64,
            )),
            auto_continue_backoff_max_millis: Arc::new(AtomicU64::new(
                u64::from(settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_BACKOFF_MAX_MINUTES)
                    * 60
                    * 1000,
            )),
            auto_continue_respect_manual_interrupt: Arc::new(std::sync::atomic::AtomicBool::new(
                settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_RESPECT_MANUAL_INTERRUPT,
            )),
            report_debounce_seconds: Arc::new(AtomicU64::new(u64::from(
                settings_core::DEFAULT_TERMINAL_REPORT_DEBOUNCE_SECONDS,
            ))),
            message_queue_seconds: Arc::new(AtomicU64::new(u64::from(
                settings_core::DEFAULT_TERMINAL_MESSAGE_QUEUE_SECONDS,
            ))),
            last_message_received_at: Arc::new(std::sync::Mutex::new(HashMap::new())),
            quota_reset_cache: crate::quota_reset_cache::QuotaResetCache::new(),
            api_preset_snapshot: Arc::new(std::sync::RwLock::new(Vec::new())),
            scheduled_input_tasks: Arc::new(std::sync::Mutex::new(scheduled_input_tasks)),
            scheduled_input_notify: Arc::new(Notify::new()),
            activity_probe_cache: Arc::new(std::sync::Mutex::new(
                TerminalActivityProbeCache::default(),
            )),
            activity_probe_scan_lock: Arc::new(std::sync::Mutex::new(())),
            probe_snapshot_cache: Arc::new(std::sync::Mutex::new(ProbeSnapshotCache::new())),
            service_restart_pending: Arc::new(AtomicBool::new(false)),
            initial_restore_done: Arc::new(AtomicBool::new(true)),
            // 测试构造路径不持久化投递账本。
            terminal_message_ledger: Arc::new(Mutex::new(TerminalMessageLedger::in_memory())),
        };

        if dirty {
            manager.persist_state();
        }
        manager.restore_live_sessions();
        manager.spawn_auto_continue_runner();
        manager.spawn_scheduled_input_runner();

        manager
    }

    #[allow(dead_code)] // 保留同步恢复构造路径，供恢复语义测试使用。
    pub fn new_with_environment(
        state_file: PathBuf,
        env_snapshot: TerminalEnvironmentSnapshot,
        quota_reset_cache: crate::quota_reset_cache::QuotaResetCache,
    ) -> Self {
        Self::new_with_environment_restore_mode(state_file, env_snapshot, quota_reset_cache, false)
    }

    pub fn new_with_environment_deferred_restore(
        state_file: PathBuf,
        env_snapshot: TerminalEnvironmentSnapshot,
        quota_reset_cache: crate::quota_reset_cache::QuotaResetCache,
    ) -> Self {
        Self::new_with_environment_restore_mode(state_file, env_snapshot, quota_reset_cache, true)
    }

    fn new_with_environment_restore_mode(
        state_file: PathBuf,
        env_snapshot: TerminalEnvironmentSnapshot,
        quota_reset_cache: crate::quota_reset_cache::QuotaResetCache,
        defer_restore: bool,
    ) -> Self {
        cleanup_legacy_command_env_dir(&state_file);
        let archive_file = state_file.with_file_name(RESUME_ARCHIVE_FILE_NAME);
        let scheduled_input_file =
            state_file.with_file_name(super::TERMINAL_SCHEDULED_INPUT_FILE_NAME);
        let auto_continue_file =
            state_file.with_file_name(super::TERMINAL_AUTO_CONTINUE_SCHEDULE_FILE_NAME);
        let pending_build_file = state_file.with_file_name(super::TERMINAL_PENDING_BUILD_FILE_NAME);
        let shutdown_restore_file =
            state_file.with_file_name(super::TERMINAL_SHUTDOWN_RESTORE_FILE_NAME);
        let workspace_restore_file =
            state_file.with_file_name(TERMINAL_WORKSPACE_RESTORE_FILE_NAME);
        let message_ledger_file =
            state_file.with_file_name(TERMINAL_MESSAGE_DELIVERY_LEDGER_FILE_NAME);
        let shutdown_registry =
            load_terminal_shutdown_restore_registry(&shutdown_restore_file).unwrap_or_default();
        let restore_records = shutdown_registry.records;
        let restore_ids = restore_records
            .iter()
            .map(|record| record.session_id.clone())
            .collect::<HashSet<_>>();
        let (mut state, next_ordinal, dirty) = load_terminal_state(&state_file, &restore_ids);
        arm_output_observations_for_restore_locked(&mut state);
        let scheduled_input_tasks = load_terminal_scheduled_input_tasks(&scheduled_input_file);
        let auto_continue_schedules = load_terminal_auto_continue_tasks(&auto_continue_file);
        let pending_build_requests = load_terminal_pending_build_requests(&pending_build_file);
        let auto_compact_settings_file =
            state_file.with_file_name(super::TERMINAL_AUTO_COMPACT_SETTINGS_FILE_NAME);
        let auto_compact_settings =
            load_terminal_auto_compact_settings(&auto_compact_settings_file);
        let (event_sender, _) = broadcast::channel(SESSION_EVENT_CHANNEL_CAPACITY);
        let manager = Self {
            state: Arc::new(std::sync::RwLock::new(state)),
            state_file: Arc::new(state_file),
            registry_write_lock: Arc::new(Mutex::new(())),
            workspace_restore_write_lock: Arc::new(Mutex::new(())),
            input_persist_work: Arc::new(Mutex::new((false, false))),
            input_capture_work: Arc::new(Mutex::new((false, std::collections::VecDeque::new()))),
            archive_file: Arc::new(archive_file),
            scheduled_input_file: Arc::new(scheduled_input_file),
            auto_continue_file: Arc::new(auto_continue_file),
            pending_build_file: Arc::new(pending_build_file),
            auto_compact_settings_file: Arc::new(auto_compact_settings_file),
            auto_compact_settings: Arc::new(std::sync::RwLock::new(auto_compact_settings)),
            shutdown_restore_file: Arc::new(shutdown_restore_file),
            workspace_restore_file: Arc::new(workspace_restore_file),
            env_snapshot: Arc::new(env_snapshot),
            next_id: Arc::new(AtomicU64::new(next_ordinal.max(1))),
            event_sender,
            auto_continue_schedules: Arc::new(std::sync::Mutex::new(auto_continue_schedules)),
            auto_continue_notify: Arc::new(Notify::new()),
            per_session_runtime: Arc::new(std::sync::Mutex::new(HashMap::new())),
            pending_build_requests: Arc::new(std::sync::Mutex::new(pending_build_requests)),
            auto_continue_interval_seconds: Arc::new(AtomicU64::new(u64::from(
                settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_INTERVAL_SECONDS,
            ))),
            auto_continue_backoff_factor: Arc::new(AtomicU64::new(
                (settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_BACKOFF_FACTOR * 1000.0) as u64,
            )),
            auto_continue_backoff_max_millis: Arc::new(AtomicU64::new(
                u64::from(settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_BACKOFF_MAX_MINUTES)
                    * 60
                    * 1000,
            )),
            auto_continue_respect_manual_interrupt: Arc::new(std::sync::atomic::AtomicBool::new(
                settings_core::DEFAULT_TERMINAL_AUTO_CONTINUE_RESPECT_MANUAL_INTERRUPT,
            )),
            report_debounce_seconds: Arc::new(AtomicU64::new(u64::from(
                settings_core::DEFAULT_TERMINAL_REPORT_DEBOUNCE_SECONDS,
            ))),
            message_queue_seconds: Arc::new(AtomicU64::new(u64::from(
                settings_core::DEFAULT_TERMINAL_MESSAGE_QUEUE_SECONDS,
            ))),
            last_message_received_at: Arc::new(std::sync::Mutex::new(HashMap::new())),
            quota_reset_cache,
            api_preset_snapshot: Arc::new(std::sync::RwLock::new(Vec::new())),
            scheduled_input_tasks: Arc::new(std::sync::Mutex::new(scheduled_input_tasks)),
            scheduled_input_notify: Arc::new(Notify::new()),
            activity_probe_cache: Arc::new(std::sync::Mutex::new(
                TerminalActivityProbeCache::default(),
            )),
            activity_probe_scan_lock: Arc::new(std::sync::Mutex::new(())),
            probe_snapshot_cache: Arc::new(std::sync::Mutex::new(ProbeSnapshotCache::new())),
            service_restart_pending: Arc::new(AtomicBool::new(false)),
            initial_restore_done: Arc::new(AtomicBool::new(!defer_restore)),
            terminal_message_ledger: Arc::new(Mutex::new(TerminalMessageLedger::load(Some(
                message_ledger_file,
            )))),
        };

        if dirty {
            manager.persist_state();
        }
        if let Err(error) = manager.persist_all_workspace_restores() {
            warn!(
                path = %manager.workspace_restore_file.display(),
                "persist initial terminal workspace restores failed: {error}"
            );
        }
        if defer_restore {
            manager.spawn_deferred_initial_restore(restore_records);
        } else {
            manager.restore_initial_sessions(&restore_records);
            manager.spawn_runtime_runners();
        }

        manager
    }

    fn restore_initial_sessions(&self, restore_records: &[TerminalResumeRestoreRecord]) {
        if !restore_records.is_empty() {
            self.restore_shutdown_sessions(restore_records);
        }
        self.restore_live_sessions();
    }

    fn spawn_runtime_runners(&self) {
        self.spawn_auto_continue_runner();
        self.spawn_scheduled_input_runner();
        self.spawn_child_reaper_runner();
    }

    fn spawn_child_reaper_runner(&self) {
        // Synchronous test constructors do not have a Tokio runtime. The
        // production manager always starts this runner with the service.
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move {
            manager.run_child_reaper_loop().await;
        });
    }

    async fn run_child_reaper_loop(self) {
        loop {
            reap_direct_tmux_client_zombies();
            let sessions = {
                let state = crate::lock_or_recover!(self.state.read());
                state.live_sessions.values().cloned().collect::<Vec<_>>()
            };
            for session in sessions {
                session.reap_child_if_exited();
            }
            tokio::time::sleep(TERMINAL_CHILD_REAPER_INTERVAL).await;
        }
    }

    fn spawn_deferred_initial_restore(&self, restore_records: Vec<TerminalResumeRestoreRecord>) {
        let manager = self.clone();
        let persisted_session_count = {
            let state = crate::lock_or_recover!(self.state.read());
            state.sessions_by_id.len()
        };
        info!(
            persisted_session_count,
            shutdown_restore_count = restore_records.len(),
            "terminal initial restore scheduled"
        );

        tokio::spawn(async move {
            let restore_manager = manager.clone();
            let started_at = Instant::now();
            let result = tokio::task::spawn_blocking(move || {
                restore_manager.restore_initial_sessions(&restore_records);
            })
            .await;
            match result {
                Ok(()) => info!(
                    persisted_session_count,
                    elapsed_ms = started_at.elapsed().as_millis(),
                    "terminal initial restore completed"
                ),
                Err(error) => warn!(
                    persisted_session_count,
                    elapsed_ms = started_at.elapsed().as_millis(),
                    "terminal initial restore task failed: {error}"
                ),
            }
            manager.initial_restore_done.store(true, Ordering::Release);
            manager.spawn_runtime_runners();
        });
    }

    /// 等待服务启动后的终端异步恢复完成，防止重启瞬间并发到达的消息/写入因 live_sessions 尚未挂载而误判 session inactive。
    pub fn wait_for_initial_restore(&self, timeout: Duration) {
        if self.initial_restore_done.load(Ordering::Acquire) {
            return;
        }
        let start = Instant::now();
        while !self.initial_restore_done.load(Ordering::Acquire) {
            if start.elapsed() >= timeout {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    #[cfg(test)]
    pub(in crate::terminal) fn insert_test_live_session(
        &self,
        stored: StoredTerminalSession,
        live: std::sync::Arc<TerminalSession>,
    ) {
        {
            let mut state = crate::lock_or_recover!(self.state.write());
            state.sessions_by_id.insert(stored.id.clone(), stored);
            state.live_sessions.insert(live.id.clone(), live.clone());
            let session_id = live.id.clone();
            let path = state.sessions_by_id[session_id.as_str()].path.clone();
            state
                .sessions_by_path
                .entry(path)
                .or_default()
                .push(session_id);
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
        }
    }

    pub(in crate::terminal) fn session_path(&self, session_id: &str) -> Option<PathBuf> {
        let state = crate::lock_or_recover!(self.state.read());
        state
            .sessions_by_id
            .get(session_id)
            .map(|session| session.path.clone())
    }

    /// 取该会话的启动串行锁。只在 map 锁内克隆出 Arc，map 锁随本函数返回
    /// 立即释放；调用方之后再锁内层 Mutex。绝不把外层 map 锁压过
    /// 一次会话启动等待，否则所有会话的启动都会全局串行。
    fn session_start_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .start_lock
            .clone()
    }

    /// 取该会话的发送串行锁，语义同 `session_start_lock`：continue/compact
    /// 的冷却检查、tmux 写入与记账必须在同一把锁内串行，但 map 锁只在
    /// 克隆 Arc 的瞬间持有——发送路径会取 `state` 读锁，压过发送会与
    /// `state → per_session_runtime` 的持锁顺序构成 ABBA 死锁。
    pub(in crate::terminal) fn session_send_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .send_lock
            .clone()
    }

    /// 认领已预留会话的启动门，同时不违反锁序。
    ///
    /// 调用方此刻持有 `state` 写锁：直接把 `start_lock.lock()` 压进持有区
    /// 会形成 `state → start_lock` 顺序，与先持有 start_lock 再取 state
    /// 的路径（发送/删除等）构成潜在 ABBA。无竞争时先取得启动门再释放
    /// state（预约发布顺序不变）；有竞争时先放 state 再阻塞等锁，拿到锁
    /// 后以读锁复核预约未被取消或替换（id+created_at+path 一致），再把
    /// 启动门交还调用方——慢速后端启动绝不压着全局写锁等待。
    fn lock_reserved_session_start<'a>(
        &self,
        start_lock: &'a Mutex<()>,
        state: std::sync::RwLockWriteGuard<'_, TerminalState>,
        reserved: &StoredTerminalSession,
    ) -> Result<std::sync::MutexGuard<'a, ()>> {
        match start_lock.try_lock() {
            Ok(guard) => {
                drop(state);
                Ok(guard)
            }
            Err(std::sync::TryLockError::Poisoned(error)) => {
                drop(state);
                Ok(error.into_inner())
            }
            Err(std::sync::TryLockError::WouldBlock) => {
                drop(state);
                let guard = crate::lock_or_recover!(start_lock.lock());
                let state = crate::lock_or_recover!(self.state.read());
                anyhow::ensure!(
                    state
                        .sessions_by_id
                        .get(&reserved.id)
                        .is_some_and(|current| {
                            current.created_at == reserved.created_at
                                && current.path == reserved.path
                        }),
                    "终端会话创建已取消或替换。"
                );
                Ok(guard)
            }
        }
    }

    pub(in crate::terminal) fn current_working_directory(
        &self,
        session_id: &str,
    ) -> Result<PathBuf> {
        let (stored_id, stored_path) = {
            let state = crate::lock_or_recover!(self.state.read());
            let session = state
                .sessions_by_id
                .get(session_id)
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            (session.id.clone(), session.path.clone())
        };

        Ok(tmux_pane_current_path(&stored_id).unwrap_or(stored_path))
    }

    pub(crate) fn has_session(&self, session_id: &str) -> bool {
        crate::lock_or_recover!(self.state.read())
            .sessions_by_id
            .contains_key(session_id)
    }

    pub(in crate::terminal) fn session_names_by_id(&self) -> HashMap<String, String> {
        let state = crate::lock_or_recover!(self.state.read());
        state
            .sessions_by_id
            .iter()
            .map(|(id, session)| (id.clone(), session.name.clone()))
            .collect()
    }

    pub(crate) fn register_pending_build_request(&self, request_id: &str, session_id: &str) {
        let request_id = request_id.trim();
        let session_id = session_id.trim();
        if request_id.is_empty() || session_id.is_empty() {
            return;
        }

        let now = current_timestamp_millis();
        let mut requests = crate::lock_or_recover!(self.pending_build_requests.lock());
        requests.retain(|_, request| terminal_pending_build_request_is_current(request, now));
        requests.insert(
            request_id.to_string(),
            TerminalPendingBuildRequest {
                request_id: request_id.to_string(),
                session_id: session_id.to_string(),
                queued_at_millis: now,
            },
        );
        self.persist_pending_build_requests_locked(&requests);
        drop(requests);
        self.notify_session_list_changed("build_queued", session_id);
    }

    pub(crate) fn complete_pending_build_request(&self, request_id: &str) -> bool {
        let request_id = request_id.trim();
        if request_id.is_empty() {
            return false;
        }

        let mut requests = crate::lock_or_recover!(self.pending_build_requests.lock());
        let Some(request) = requests.remove(request_id) else {
            return false;
        };
        self.persist_pending_build_requests_locked(&requests);
        drop(requests);
        self.notify_session_list_changed("build_completed", request.session_id);
        true
    }

    fn pending_build_session_ids(&self) -> HashSet<String> {
        let now = current_timestamp_millis();
        let mut requests = crate::lock_or_recover!(self.pending_build_requests.lock());
        let previous_len = requests.len();
        requests.retain(|_, request| terminal_pending_build_request_is_current(request, now));
        if requests.len() != previous_len {
            self.persist_pending_build_requests_locked(&requests);
        }
        requests
            .values()
            .map(|request| request.session_id.clone())
            .collect()
    }

    pub fn list_sessions(
        &self,
        base_dir: &Path,
        display_root: &Path,
        path: &PathBuf,
        error_line_limit: u32,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
        auto_continue_interval_seconds: u32,
        auto_continue_respect_manual_interrupt: bool,
        auto_continue_backoff_factor: f64,
        auto_continue_backoff_max_minutes: u32,
        agy_auto_switch_enabled: bool,
    ) -> Vec<TerminalSessionInfo> {
        self.update_auto_continue_runtime_policy(
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
            auto_continue_backoff_factor,
            auto_continue_backoff_max_minutes,
        );
        let cleanup_dirty = self.cleanup_sessions(Some(path));
        let (session_ids, cleanup_dirty) = {
            let state = crate::lock_or_recover!(self.state.read());
            let mut session_ids = state
                .sessions_by_path
                .get(path)
                .cloned()
                .unwrap_or_default();
            sort_session_ids_by_recent_activity(&state, &mut session_ids);
            (session_ids, cleanup_dirty)
        };
        let (mut sessions, updated) = self.collect_session_infos_without_manager_lock(
            base_dir,
            display_root,
            session_ids,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            auto_continue_respect_manual_interrupt,
        );
        self.backfill_zhipu_quota_reset_times_for_sessions(&mut sessions);
        account_rotation::suppress_deferred_reset_times(&mut sessions, agy_auto_switch_enabled);
        let mut auto_continue_schedules =
            collect_terminal_auto_continue_schedules(&sessions, current_timestamp_millis());
        auto_continue_schedules.retain(|(id, _)| !account_rotation::recovering(id));
        let dirty = cleanup_dirty || updated;
        let should_notify = dirty && should_notify_session_list_sync(cleanup_dirty, updated);
        if dirty {
            self.persist_state();
        }

        if should_notify {
            self.notify_session_list_changed("synced", "");
        }
        self.cancel_auto_continue_tasks_for_working_sessions(&sessions);
        self.cancel_deferred_auto_continue_tasks(&sessions, agy_auto_switch_enabled);
        self.schedule_auto_continue_tasks(
            auto_continue_schedules,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
        );

        sessions
    }

    /// Return the stored session metadata needed by the workspace-history view.
    ///
    /// History only needs stable IDs, names, and paths to associate a
    /// conversation with a terminal. Avoid tmux probes, process-table scans,
    /// and cleanup here: those checks are useful for the live terminal view but
    /// can take longer than the HTTP task deadline when many sessions exist.
    pub fn list_sessions_lightweight(
        &self,
        base_dir: &Path,
        display_root: &Path,
        path: &PathBuf,
    ) -> Vec<TerminalSessionInfo> {
        let state = crate::lock_or_recover!(self.state.read());
        let mut session_ids = state
            .sessions_by_path
            .get(path)
            .cloned()
            .unwrap_or_default();
        sort_session_ids_by_recent_activity(&state, &mut session_ids);
        session_ids
            .into_iter()
            .filter_map(|session_id| {
                let stored = state.sessions_by_id.get(&session_id)?;
                let connected = state
                    .live_sessions
                    .get(&session_id)
                    .is_some_and(|session| session.is_alive());
                Some(stored.info(
                    base_dir,
                    display_root,
                    TerminalActivitySnapshot::idle(0),
                    connected,
                ))
            })
            .collect()
    }

    pub fn resolve_group_session_ids(&self, group: &str) -> Result<Vec<String>> {
        let group = group.trim();
        if group.is_empty() {
            anyhow::bail!("terminal group is empty");
        }
        let state = crate::lock_or_recover!(self.state.read());
        let mut ids: Vec<String> = state
            .sessions_by_id
            .values()
            .filter(|session| {
                session.group_token == group || session.group_name.eq_ignore_ascii_case(group)
            })
            .map(|session| session.id.clone())
            .collect();
        ids.sort();
        if ids.is_empty() {
            anyhow::bail!("未找到终端分组: {group}");
        }
        Ok(ids)
    }

    pub fn list_all_sessions(
        &self,
        base_dir: &Path,
        display_root: &Path,
        error_line_limit: u32,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
        auto_continue_interval_seconds: u32,
        auto_continue_respect_manual_interrupt: bool,
        auto_continue_backoff_factor: f64,
        auto_continue_backoff_max_minutes: u32,
        agy_auto_switch_enabled: bool,
    ) -> Vec<TerminalSessionInfo> {
        self.update_auto_continue_runtime_policy(
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
            auto_continue_backoff_factor,
            auto_continue_backoff_max_minutes,
        );
        let cleanup_dirty = self.cleanup_sessions(None);
        let (session_ids, cleanup_dirty) = {
            let state = crate::lock_or_recover!(self.state.read());
            let mut session_ids: Vec<String> = state.sessions_by_id.keys().cloned().collect();
            sort_session_ids_by_recent_activity(&state, &mut session_ids);
            (session_ids, cleanup_dirty)
        };
        let (mut sessions, updated) = self.collect_session_infos_without_manager_lock(
            base_dir,
            display_root,
            session_ids,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            auto_continue_respect_manual_interrupt,
        );
        self.backfill_zhipu_quota_reset_times_for_sessions(&mut sessions);
        account_rotation::suppress_deferred_reset_times(&mut sessions, agy_auto_switch_enabled);
        let mut auto_continue_schedules =
            collect_terminal_auto_continue_schedules(&sessions, current_timestamp_millis());
        auto_continue_schedules.retain(|(id, _)| !account_rotation::recovering(id));
        let dirty = cleanup_dirty || updated;
        let should_notify = dirty && should_notify_session_list_sync(cleanup_dirty, updated);
        if dirty {
            self.persist_state();
        }

        if should_notify {
            self.notify_session_list_changed("synced", "");
        }
        self.cancel_auto_continue_tasks_for_working_sessions(&sessions);
        self.cancel_deferred_auto_continue_tasks(&sessions, agy_auto_switch_enabled);
        self.schedule_auto_continue_tasks(
            auto_continue_schedules,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
        );

        sessions
    }

    pub fn list_all_sessions_lightweight(
        &self,
        base_dir: &Path,
        display_root: &Path,
    ) -> Vec<TerminalSessionInfo> {
        let state = crate::lock_or_recover!(self.state.read());
        let mut session_ids: Vec<String> = state.sessions_by_id.keys().cloned().collect();
        sort_session_ids_by_recent_activity(&state, &mut session_ids);
        session_ids
            .into_iter()
            .filter_map(|session_id| {
                let stored = state.sessions_by_id.get(&session_id)?;
                let connected = state
                    .live_sessions
                    .get(&session_id)
                    .is_some_and(|session| session.is_alive());
                Some(stored.info(
                    base_dir,
                    display_root,
                    TerminalActivitySnapshot::idle(0),
                    connected,
                ))
            })
            .collect()
    }

    fn collect_session_infos_without_manager_lock(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_ids: Vec<String>,
        error_line_limit: u32,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
        auto_continue_respect_manual_interrupt: bool,
    ) -> (Vec<TerminalSessionInfo>, bool) {
        let live_sessions = {
            let state = crate::lock_or_recover!(self.state.read());
            session_ids
                .iter()
                .filter_map(|session_id| {
                    let stored = state.sessions_by_id.get(session_id)?;
                    if stored.idle || stored.hidden {
                        return None;
                    }
                    let live_session = state
                        .live_sessions
                        .get(session_id)
                        .filter(|session| session.is_alive())
                        .cloned();
                    Some((session_id.clone(), live_session))
                })
                .collect()
        };
        let mut probes = self.collect_session_activity_probes_cached(
            live_sessions,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            auto_continue_respect_manual_interrupt,
        );
        let pending_build_session_ids = self.pending_build_session_ids();
        for probe in &mut probes {
            probe.pending_build = pending_build_session_ids.contains(&probe.session_id);
        }
        let mut state = crate::lock_or_recover!(self.state.write());
        let (probed_sessions, dirty) =
            collect_session_infos_from_probes_locked(&mut state, base_dir, display_root, probes);
        let sessions = merge_session_infos_preserving_order(
            &state,
            base_dir,
            display_root,
            &session_ids,
            probed_sessions,
        );
        (sessions, dirty)
    }

    fn collect_session_activity_probes_cached(
        &self,
        live_sessions: Vec<(String, Option<Arc<TerminalSession>>)>,
        error_line_limit: u32,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
        auto_continue_respect_manual_interrupt: bool,
    ) -> Vec<TerminalActivityProbe> {
        let key = TerminalActivityProbeCacheKey {
            session_ids: live_sessions
                .iter()
                .map(|(session_id, _)| session_id.clone())
                .collect(),
            error_line_limit,
            error_keywords: error_keywords.to_vec(),
            auto_continue_time_patterns: auto_continue_time_patterns.to_vec(),
            auto_continue_respect_manual_interrupt,
        };
        if let Some(probes) = self.cached_activity_probes(&key) {
            return probes;
        }

        let _scan_guard = crate::lock_or_recover!(self.activity_probe_scan_lock.lock());
        if let Some(probes) = self.cached_activity_probes(&key) {
            return probes;
        }

        let probes = collect_session_activity_probes(
            live_sessions,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            auto_continue_respect_manual_interrupt,
            self.probe_snapshot_cache.as_ref(),
        );
        let mut cache = crate::lock_or_recover!(self.activity_probe_cache.lock());
        cache.key = Some(key);
        cache.probes.clone_from(&probes);
        cache.completed_at = Some(Instant::now());
        probes
    }

    fn cached_activity_probes(
        &self,
        key: &TerminalActivityProbeCacheKey,
    ) -> Option<Vec<TerminalActivityProbe>> {
        let cache = crate::lock_or_recover!(self.activity_probe_cache.lock());
        (cache.key.as_ref() == Some(key)
            && cache.completed_at.is_some_and(|completed_at| {
                completed_at.elapsed() <= TERMINAL_ACTIVITY_PROBE_CACHE_TTL
            }))
        .then(|| cache.probes.clone())
    }

    pub fn search_active_session_output(
        &self,
        base_dir: &Path,
        display_root: &Path,
        needle: &str,
    ) -> Result<Vec<TerminalSessionSearchMatch>> {
        let needle = needle.trim();
        if needle.is_empty() {
            return Ok(Vec::new());
        }

        let candidates = {
            let state = crate::lock_or_recover!(self.state.read());
            let mut session_ids: Vec<String> = state
                .sessions_by_id
                .values()
                .filter(|session| !session.idle)
                .map(|session| session.id.clone())
                .collect();
            sort_session_ids_by_recent_activity(&state, &mut session_ids);

            session_ids
                .into_iter()
                .filter_map(|session_id| {
                    let stored = state.sessions_by_id.get(&session_id)?.clone();
                    let live = state.live_sessions.get(&session_id).cloned();
                    Some((stored, live))
                })
                .collect::<Vec<_>>()
        };

        let mut matches = Vec::new();
        for (stored, live_session) in candidates {
            let output = capture_tmux_text_pane_snapshot(&stored.id)
                .ok()
                .filter(|snapshot| !snapshot.is_empty())
                .or_else(|| {
                    live_session
                        .as_ref()
                        .map(|session| session.backlog_snapshot())
                        .filter(|snapshot| !snapshot.is_empty())
                });
            let Some(output) = output else {
                continue;
            };
            let text = String::from_utf8_lossy(&output);
            let Some((line_number, line, match_count)) = find_terminal_output_match(&text, needle)
            else {
                continue;
            };
            let relative = filesystem::relative_path(base_dir, &stored.path).unwrap_or_default();

            matches.push(TerminalSessionSearchMatch {
                session_id: stored.id.clone(),
                session_name: stored.name.clone(),
                title: stored.title(),
                path: relative_to_string(&relative),
                display_path: filesystem::display_path(base_dir, display_root, &stored.path),
                line_number,
                line,
                match_count,
            });
        }

        Ok(matches)
    }

    pub fn create_session(
        &self,
        base_dir: &Path,
        display_root: &Path,
        path: PathBuf,
        user_profile: runtime_paths::UserProfile,
        proxy_env: Vec<(String, String)>,
        terminal_startup_script: Option<String>,
        codex_api_preset_name: String,
        codex_api_base_url: String,
    ) -> Result<TerminalSessionInfo> {
        self.create_session_with_origin(
            base_dir,
            display_root,
            path,
            user_profile,
            proxy_env,
            terminal_startup_script,
            codex_api_preset_name,
            codex_api_base_url,
            TerminalSessionOrigin::Normal,
            String::new(),
        )
    }

    pub fn create_session_with_origin(
        &self,
        base_dir: &Path,
        display_root: &Path,
        path: PathBuf,
        user_profile: runtime_paths::UserProfile,
        proxy_env: Vec<(String, String)>,
        terminal_startup_script: Option<String>,
        codex_api_preset_name: String,
        codex_api_base_url: String,
        origin: TerminalSessionOrigin,
        owner_key: String,
    ) -> Result<TerminalSessionInfo> {
        cleanup_legacy_codex_launchers(&user_profile);
        let session = self.create_session_inner(
            path,
            user_profile,
            proxy_env,
            terminal_startup_script,
            codex_api_preset_name,
            codex_api_base_url,
            origin,
            owner_key,
        )?;
        self.persist_workspace_restores(&[session.id.clone()]);
        self.notify_session_list_changed("created", session.id.clone());
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    pub fn rename_session(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_id: &str,
        next_name: String,
    ) -> Result<TerminalSessionInfo> {
        let name = normalize_session_name(&next_name)?;

        let session = {
            let mut state = crate::lock_or_recover!(self.state.write());

            let stored = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;

            ensure_unique_session_name_locked(&state, &name, Some(session_id))?;

            let mut previous_names = stored.previous_names.clone();
            if stored.name != name && !previous_names.iter().any(|old| old == &stored.name) {
                previous_names.push(stored.name.clone());
            }
            let updated = StoredTerminalSession {
                name: name.clone(),
                previous_names,
                manually_renamed: true,
                ..stored
            };

            state
                .sessions_by_id
                .insert(session_id.to_string(), updated.clone());
            state
                .previous_terminal_names
                .insert(stored.name.clone(), session_id.to_string());

            if let Some(session) = state.live_sessions.get(session_id) {
                session.rename(name.clone());
            }

            drop(state);
            self.persist_state();
            updated
        };

        self.persist_workspace_restores(&[session.id.clone()]);
        self.notify_session_list_changed("renamed", session.id.clone());
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    /// 切换某终端的自动压缩开关。默认开启，仅记录显式关闭的终端。
    pub fn set_session_auto_compact_disabled(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_id: &str,
        disabled: bool,
    ) -> Result<TerminalSessionInfo> {
        let session = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let stored = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            let updated = StoredTerminalSession {
                auto_compact_disabled: disabled,
                ..stored
            };
            state
                .sessions_by_id
                .insert(session_id.to_string(), updated.clone());
            drop(state);
            self.persist_state();
            updated
        };
        if let Some(entry) =
            crate::lock_or_recover!(self.per_session_runtime.lock()).get_mut(session_id)
        {
            entry.auto_compact_completed_since = None;
        }
        self.notify_session_list_changed("auto_compact_updated", session.id.clone());
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    pub fn update_session_group(
        &self,
        session_id: &str,
        member_ids: &[String],
        group_roles: &[super::TerminalGroupRoleAssignment],
        fixed_order: bool,
        group_color: Option<String>,
        group_name: Option<String>,
    ) -> Result<()> {
        {
            let mut state = crate::lock_or_recover!(self.state.write());
            update_session_group_locked(
                &mut state,
                session_id,
                member_ids,
                group_roles,
                fixed_order,
                group_color,
                group_name,
            )?;
        }
        self.persist_state();
        {
            let state = crate::lock_or_recover!(self.state.read());
            let affected = terminal_group_change_affected_ids(&state, session_id, member_ids);
            drop(state);
            self.persist_workspace_restores(&affected);
        }
        self.notify_session_list_changed("group_updated", session_id.to_string());
        Ok(())
    }

    pub fn update_session_origin(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_id: &str,
        origin: TerminalSessionOrigin,
        owner_key: String,
    ) -> Result<TerminalSessionInfo> {
        self.cleanup_sessions(None);
        let session = {
            let mut state = crate::lock_or_recover!(self.state.write());

            let stored = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            let owner_key = if origin == TerminalSessionOrigin::Normal {
                String::new()
            } else {
                owner_key
            };
            let updated = StoredTerminalSession {
                origin,
                owner_key,
                ..stored
            };
            state
                .sessions_by_id
                .insert(session_id.to_string(), updated.clone());
            drop(state);
            self.persist_state();
            updated
        };

        self.notify_session_list_changed("origin_updated", session.id.clone());
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    pub fn set_session_idle(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_id: &str,
        idle: bool,
    ) -> Result<TerminalSessionInfo> {
        let (session, group_member_ids) = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let group_token = state
                .sessions_by_id
                .get_mut(session_id)
                .with_context(|| format!("会话 `{session_id}` 不存在"))?
                .group_token
                .clone();
            let target_is_hidden = state
                .sessions_by_id
                .get(session_id)
                .is_some_and(|session| session.hidden);
            let group_member_ids = if idle && !target_is_hidden && !group_token.is_empty() {
                state
                    .sessions_by_id
                    .values()
                    .filter(|session| {
                        !session.idle
                            && !session.hidden
                            && session.group_token == group_token
                    })
                    .map(|session| session.id.clone())
                    .collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            if idle && !group_member_ids.is_empty() {
                for member_id in &group_member_ids {
                    if let Some(member) = state.sessions_by_id.get_mut(member_id) {
                        member.idle = true;
                    }
                }
            } else if let Some(stored) = state.sessions_by_id.get_mut(session_id) {
                if !idle || !stored.hidden {
                    stored.idle = idle;
                    if !idle {
                        stored.hidden = false;
                    }
                }
            }
            let session = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            drop(state);
            self.persist_state();
            (session, group_member_ids)
        };

        if group_member_ids.is_empty() {
            self.notify_session_list_changed(
                if idle { "idle" } else { "restored" },
                session.id.clone(),
            );
        } else {
            self.notify_session_list_changed("idle", session.id.clone());
        }
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    /// Hide one terminal into the hidden zone without grouped idle semantics.
    /// Ending a window isolates it from active and idle terminal selectors.
    pub fn set_session_hidden(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_id: &str,
        hidden: bool,
    ) -> Result<TerminalSessionInfo> {
        let session = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let stored = state
                .sessions_by_id
                .get_mut(session_id)
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            stored.hidden = hidden;
            if hidden {
                stored.idle = false;
            }
            let session = stored.clone();
            drop(state);
            self.persist_state();
            session
        };

        self.notify_session_list_changed(
            if hidden { "hidden" } else { "restored" },
            session.id.clone(),
        );
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    pub fn delete_session(
        &self,
        base_dir: &Path,
        display_root: &Path,
        session_id: &str,
    ) -> Result<TerminalSessionInfo> {
        self.cleanup_sessions(None);
        // Serialize only this session's lifecycle. Process-tree capture, tmux
        // commands and exit waits must never run under the global state lock:
        // one pane blocked in kernel IO would otherwise stall every terminal.
        let (observed, session_id) = {
            let state = crate::lock_or_recover!(self.state.read());
            let session = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .or_else(|| {
                    state
                        .sessions_by_id
                        .values()
                        .find(|s| s.name == session_id || s.name.eq_ignore_ascii_case(session_id))
                        .cloned()
                })
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            let id = session.id.clone();
            (session, id)
        };
        let session_id = session_id.as_str();
        let session_start_lock = self.session_start_lock(session_id);
        let _session_start_guard = crate::lock_or_recover!(session_start_lock.lock());
        let stored = {
            let state = crate::lock_or_recover!(self.state.read());
            let stored = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            anyhow::ensure!(
                stored.created_at == observed.created_at,
                "会话 `{session_id}` 已被替换，请刷新后重试"
            );
            stored
        };
        self.archive_deleted_agent_session_name(base_dir, &stored);

        let fallback_user_profile = self.fallback_user_profile();
        let session_user_profile = stored_session_user_profile(&stored, &fallback_user_profile);
        terminate_tmux_pane_process_tree(&stored.id, &session_user_profile)?;

        let (session, live_session) = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let session = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            let live_session = state.live_sessions.remove(session_id);
            if let Some(session) = &live_session {
                session.mark_closed(b"\r\n[webclx] session terminated.\r\n");
            }

            state.sessions_by_id.remove(session_id);
            state.input_histories.remove(session_id);
            state.input_history_cleared_at.remove(session_id);
            remove_session_from_path_locked(&mut state, &stored.path, session_id);
            drop(state);
            self.persist_state();
            (session, live_session)
        };

        if let Some(live_session) = live_session {
            live_session.terminate_child();
        }

        {
            let _write_guard = crate::lock_or_recover!(self.workspace_restore_write_lock.lock());
            let result = self
                .load_workspace_restore_registry()
                .and_then(|mut registry| {
                    let previous_len = registry.records.len();
                    registry
                        .records
                        .retain(|record| record.session_id != session.id);
                    if registry.records.len() != previous_len {
                        self.persist_workspace_restore_registry(&registry)?;
                    }
                    Ok(())
                });
            if let Err(error) = result {
                warn!(
                    path = %self.workspace_restore_file.display(),
                    "remove deleted terminal workspace restore failed: {error}"
                );
            }
        }

        drop(_session_start_guard);
        self.purge_session_runtime_state(session_id);
        self.purge_session_persisted_tasks(session_id);
        self.release_session_start_lock_if_idle(session_id, &session_start_lock);
        self.notify_session_list_changed("deleted", session.id.clone());
        Ok(session.info(base_dir, display_root, TerminalActivitySnapshot::idle(0), false))
    }

    /// 会话被永久移除后，释放其在各内存运行时缓存中的残留项。
    /// 持久化任务注册表（auto-continue、scheduled input、pending build）
    /// 由 `purge_session_persisted_tasks` 另行清理。
    pub(in crate::terminal) fn purge_session_runtime_state(&self, session_id: &str) {
        if session_id.is_empty() {
            return;
        }
        {
            let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
            if let Some(entry) = runtime.get_mut(session_id) {
                entry.error_auto_continue = None;
                entry.auto_compact_signature = None;
                entry.auto_continue_last_sent_at = None;
                entry.canceled_signatures.clear();
                // 启动/发送锁仍被外部持有时保留条目（语义同旧实现：锁条目
                // 由 release_session_start_lock_if_idle 按引用计数移除），
                // 避免持有旧锁克隆的等待者被换到另一把锁上；无外部持有则
                // 连同条目一起移除。
                if entry.prunable() {
                    runtime.remove(session_id);
                }
            }
        }
        {
            let mut cache = crate::lock_or_recover!(self.activity_probe_cache.lock());
            if cache
                .key
                .as_ref()
                .is_some_and(|key| key.session_ids.iter().any(|id| id == session_id))
            {
                *cache = TerminalActivityProbeCache::default();
            }
        }
        crate::lock_or_recover!(self.probe_snapshot_cache.lock()).remove(session_id);
        crate::lock_or_recover!(self.terminal_message_ledger.lock()).remove_session(session_id);
    }

    /// 会话被永久移除后，取消其持久化任务注册表中的残留项：
    /// auto-continue 计划（连同该会话的 crontab 条目行与 due 注释）、
    /// scheduled input 任务、pending build 请求。任何一步失败只告警，
    /// 不阻断删除流程。
    fn purge_session_persisted_tasks(&self, session_id: &str) {
        self.purge_session_persisted_tasks_with(session_id, rewrite_crontab_without_markers);
    }

    /// `rewrite_crontab` 可注入替身，测试据此核对将清除的 marker
    /// 而不触碰真实 crontab。
    fn purge_session_persisted_tasks_with(
        &self,
        session_id: &str,
        rewrite_crontab: impl Fn(&[String]) -> Result<()>,
    ) {
        if session_id.is_empty() {
            return;
        }
        // 各持久化注册表的告警统一带上被删会话 id。
        let _span = tracing::info_span!("purge_session_persisted_tasks", %session_id).entered();

        let removed_auto_continue = {
            let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
            let removed = tasks.remove(session_id).is_some();
            if removed {
                self.persist_auto_continue_tasks_locked(&tasks);
            }
            removed
        };
        if removed_auto_continue {
            // 两个前缀分别覆盖该会话的全部 cron 条目行与 due 注释行；
            // rewrite_crontab_without_markers 按 contains/starts_with 过滤。
            let markers = [
                terminal_auto_continue_cron_marker_prefix(session_id),
                terminal_auto_continue_due_marker_prefix(session_id),
            ];
            if let Err(error) = rewrite_crontab(&markers) {
                warn!(
                    "remove deleted terminal auto-continue crontab entries for {session_id} failed: {error}"
                );
            }
            self.auto_continue_notify.notify_one();
        }

        let removed_scheduled_input = {
            let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            let previous_len = tasks.len();
            tasks.retain(|_, task| task.session_id != session_id);
            let removed = tasks.len() != previous_len;
            if removed {
                self.persist_scheduled_input_tasks_locked(&tasks);
            }
            removed
        };
        if removed_scheduled_input {
            self.scheduled_input_notify.notify_one();
        }

        {
            let mut requests = crate::lock_or_recover!(self.pending_build_requests.lock());
            let previous_len = requests.len();
            requests.retain(|_, request| request.session_id != session_id);
            if requests.len() != previous_len {
                self.persist_pending_build_requests_locked(&requests);
            }
        }
    }

    /// 会话启动锁仅当无人再持有克隆时才移除条目：map 与调用方各持一份
    /// 时 strong_count == 2；并发 start/delete 已取走克隆则保留该条目，
    /// 避免持有旧锁的等待者被换到另一把锁上。整个判断在 map 锁内完成。
    /// 条目其余字段非空或发送锁仍有外部持有时同样保留——释放只针对
    /// 已完全空闲的条目。
    fn release_session_start_lock_if_idle(&self, session_id: &str, start_lock: &Arc<Mutex<()>>) {
        let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
        let Some(entry) = runtime.get(session_id) else {
            return;
        };
        let idle = Arc::ptr_eq(&entry.start_lock, start_lock)
            && Arc::strong_count(start_lock) <= 2
            && entry.runtime_fields_cleared()
            && Arc::strong_count(&entry.send_lock) == 1;
        if idle {
            runtime.remove(session_id);
        }
    }

    pub fn list_resume_archives(&self) -> Result<Vec<CodexResumeArchive>> {
        let mut registry = load_resume_archive_registry(&self.archive_file)?;
        sort_resume_archives(&mut registry.archives);
        Ok(registry.archives)
    }

    pub fn save_resume_archive(
        &self,
        payload: SaveCodexResumeArchiveRequest,
    ) -> Result<CodexResumeArchive> {
        let resume_id = normalize_resume_id(&payload.resume_id)?;
        let note = normalize_resume_archive_note(payload.note.as_deref(), &resume_id);
        let source = normalize_resume_archive_source(payload.source.as_deref());
        let cwd = normalize_resume_archive_cwd(payload.cwd.as_deref());
        let terminal_name =
            terminal_core::normalize_resume_archive_terminal_name(payload.terminal_name.as_deref());
        let now = current_timestamp_millis();
        let mut registry = load_resume_archive_registry(&self.archive_file)?;
        let command = normalize_resume_command(
            payload.command.as_deref().or(Some(&payload.resume_id)),
            &resume_id,
        );

        let archive = if let Some(existing) = registry
            .archives
            .iter_mut()
            .find(|archive| archive.resume_id == resume_id)
        {
            existing.note = note;
            existing.source = source;
            existing.command = command;
            existing.cwd = cwd;
            if !terminal_name.is_empty() {
                existing.terminal_name = terminal_name;
            }
            existing.updated_at = now;
            existing.clone()
        } else {
            let archive = CodexResumeArchive {
                id: resume_id.clone(),
                resume_id,
                command,
                cwd,
                terminal_name,
                note,
                source,
                created_at: now,
                updated_at: now,
                last_used_at: 0,
            };
            registry.archives.push(archive.clone());
            archive
        };

        sort_resume_archives(&mut registry.archives);
        persist_resume_archive_registry(&self.archive_file, &registry)?;
        Ok(archive)
    }

    fn archive_deleted_agent_session_name(&self, base_dir: &Path, stored: &StoredTerminalSession) {
        if cfg!(windows) {
            return;
        }

        let Ok(Some(detected)) = detect_current_resume_session(&stored.id) else {
            return;
        };
        let Ok(resume_id) = normalize_resume_id(&detected.info.resume_id) else {
            return;
        };

        let terminal_name = normalize_resume_archive_terminal_name(Some(&stored.name));
        if terminal_name.is_empty() {
            return;
        }

        let cwd = filesystem::relative_path(base_dir, &stored.path)
            .map(|relative| relative_to_string(&relative))
            .unwrap_or_default();
        let now = current_timestamp_millis();
        let command = detected.info.command;
        let mut registry = match load_resume_archive_registry(&self.archive_file) {
            Ok(registry) => registry,
            Err(error) => {
                warn!(
                    "failed to load Codex resume archive before deleting terminal {}: {error}",
                    stored.id
                );
                return;
            }
        };

        if let Some(existing) = registry
            .archives
            .iter_mut()
            .find(|archive| archive.resume_id == resume_id)
        {
            existing.terminal_name = terminal_name;
            if existing.cwd.trim().is_empty() {
                existing.cwd = normalize_resume_archive_cwd(Some(&cwd));
            }
            existing.source = detected.source.to_string();
            existing.command = command;
            existing.updated_at = now.max(existing.updated_at);
        } else {
            registry.archives.push(CodexResumeArchive {
                id: resume_id.clone(),
                resume_id: resume_id.clone(),
                command,
                cwd: normalize_resume_archive_cwd(Some(&cwd)),
                terminal_name,
                note: normalize_resume_archive_note(None, &resume_id),
                source: detected.source.to_string(),
                created_at: now,
                updated_at: now,
                last_used_at: 0,
            });
        }

        sort_resume_archives(&mut registry.archives);
        if let Err(error) = persist_resume_archive_registry(&self.archive_file, &registry) {
            warn!(
                "failed to persist Codex resume archive before deleting terminal {}: {error}",
                stored.id
            );
        }
    }

    pub fn touch_resume_archive(&self, archive_id: &str) -> Result<CodexResumeArchive> {
        let normalized_id = normalize_resume_id(archive_id)?;
        let now = current_timestamp_millis();
        let mut registry = load_resume_archive_registry(&self.archive_file)?;

        let archive = registry
            .archives
            .iter_mut()
            .find(|archive| archive.id == normalized_id || archive.resume_id == normalized_id)
            .with_context(|| format!("Codex 归档 `{normalized_id}` 不存在"))?;
        archive.last_used_at = now;
        archive.updated_at = archive.updated_at.max(archive.created_at);
        let archive = archive.clone();

        sort_resume_archives(&mut registry.archives);
        persist_resume_archive_registry(&self.archive_file, &registry)?;
        Ok(archive)
    }

    pub fn delete_resume_archive(&self, archive_id: &str) -> Result<CodexResumeArchive> {
        let normalized_id = normalize_resume_id(archive_id)?;
        let mut registry = load_resume_archive_registry(&self.archive_file)?;

        let Some(index) = registry
            .archives
            .iter()
            .position(|archive| archive.id == normalized_id || archive.resume_id == normalized_id)
        else {
            anyhow::bail!("Codex 归档 `{normalized_id}` 不存在");
        };

        let removed = registry.archives.remove(index);
        persist_resume_archive_registry(&self.archive_file, &registry)?;
        Ok(removed)
    }

    pub(in crate::terminal) fn current_resume_session(
        &self,
        session_id: &str,
    ) -> Result<Option<DetectedResumeSession>> {
        self.current_resume_session_with(session_id, detect_current_resume_session)
    }

    pub(in crate::terminal) fn current_resume_session_complete(
        &self,
        session_id: &str,
    ) -> Result<Option<DetectedResumeSession>> {
        self.current_resume_session_with(session_id, detect_current_resume_session_complete)
    }

    pub(in crate::terminal) fn force_interrupt_and_resume(
        &self,
        session_id: &str,
    ) -> Result<super::TerminalInterruptResumeResponse> {
        if cfg!(windows) {
            anyhow::bail!("Windows 终端暂不支持强制中断并恢复");
        }

        let detected = self
            .current_resume_session_complete(session_id)?
            .with_context(|| "无法识别当前 Codex/Claude 会话，未执行中断")?;
        let user_name = self.session_user_name(session_id)?;
        let resume_command =
            prepare_codex_history_command_for_user(&user_name, &detected.info.command)?;
        let process_ids = current_resume_agent_process_ids(session_id, &detected.info.resume_id)?;
        if process_ids.is_empty() {
            anyhow::bail!("未找到当前会话对应的智能体进程，未执行中断");
        }

        #[cfg(not(windows))]
        for process_id in &process_ids {
            // SAFETY: libc::kill does not dereference pointers. PIDs come only from
            // descendants of this session's tmux pane and must hold this rollout.
            let result = unsafe { libc::kill(*process_id as libc::pid_t, libc::SIGINT) };
            if result != 0 {
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::ESRCH) {
                    return Err(error).context("中断智能体进程失败");
                }
            }
        }

        let wait_started = Instant::now();
        while process_ids
            .iter()
            .any(|process_id| Path::new(&format!("/proc/{process_id}")).exists())
        {
            if wait_started.elapsed() >= TERMINAL_FORCE_RESUME_EXIT_TIMEOUT {
                anyhow::bail!("智能体进程未在 4 秒内退出，已停止恢复以避免重复会话");
            }
            thread::sleep(TERMINAL_FORCE_RESUME_EXIT_POLL);
        }

        let _ = crate::codex_conversation_model::prepare_codex_history_model_for_user(
            &user_name,
            &detected.info.command,
        )?;
        thread::sleep(TERMINAL_FORCE_RESUME_SHELL_SETTLE);
        self.send_session_input_silent(session_id, resume_command.clone())?;
        thread::sleep(Duration::from_millis(TERMINAL_COMMAND_ENTER_DELAY_MS));
        self.send_session_input_silent(session_id, "\r".to_string())?;

        Ok(super::TerminalInterruptResumeResponse {
            ok: true,
            outcome: "resumed".to_string(),
            resume_id: detected.info.resume_id,
            program: detected.info.program,
            command: resume_command,
            interrupted_processes: process_ids.len(),
        })
    }

    fn current_resume_session_with(
        &self,
        session_id: &str,
        detector: fn(&str) -> Result<Option<DetectedResumeSession>>,
    ) -> Result<Option<DetectedResumeSession>> {
        if cfg!(windows) {
            let state = crate::lock_or_recover!(self.state.read());
            state
                .sessions_by_id
                .contains_key(session_id)
                .then_some(())
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            return Ok(None);
        }

        let stored_id = {
            let state = crate::lock_or_recover!(self.state.read());
            state
                .sessions_by_id
                .get(session_id)
                .map(|session| session.id.clone())
                .with_context(|| format!("会话 `{session_id}` 不存在"))?
        };

        detector(&stored_id)
    }

    pub(in crate::terminal) fn resume_session_is_active(&self, resume_id: &str) -> Result<bool> {
        if cfg!(windows) {
            return Ok(false);
        }

        let session_ids = {
            let state = crate::lock_or_recover!(self.state.read());
            state.sessions_by_id.keys().cloned().collect::<Vec<_>>()
        };
        for session_id in session_ids {
            if detect_current_resume_session(&session_id)?
                .is_some_and(|detected| detected.info.resume_id == resume_id)
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(super) fn get_for_connection(
        &self,
        path: PathBuf,
        session_id: Option<&str>,
        user_profile: runtime_paths::UserProfile,
        proxy_env: Vec<(String, String)>,
        terminal_startup_script: Option<String>,
        codex_api_preset_name: String,
        codex_api_base_url: String,
        output_visible: bool,
    ) -> Result<Arc<TerminalSession>> {
        let session = match session_id {
            Some(session_id) if !session_id.trim().is_empty() => self.get_session(
                &path,
                session_id,
                user_profile,
                proxy_env,
                terminal_startup_script,
                output_visible,
            ),
            _ => self.get_or_create_latest(
                path,
                user_profile,
                proxy_env,
                terminal_startup_script,
                codex_api_preset_name,
                codex_api_base_url,
                output_visible,
            ),
        }?;
        if output_visible {
            if let Ok(handle) = tokio::runtime::Handle::try_current() {
                let manager = self.clone();
                let session_id = session.id.clone();
                handle.spawn_blocking(move || {
                    manager.mark_session_output_viewed(&session_id);
                });
            } else {
                self.mark_session_output_viewed(&session.id);
            }
        }
        Ok(session)
    }

    fn get_session(
        &self,
        path: &PathBuf,
        session_id: &str,
        user_profile: runtime_paths::UserProfile,
        proxy_env: Vec<(String, String)>,
        terminal_startup_script: Option<String>,
        output_visible: bool,
    ) -> Result<Arc<TerminalSession>> {
        let fast_live = {
            let state = crate::lock_or_recover!(self.state.read());
            let stored = state
                .sessions_by_id
                .get(session_id)
                .with_context(|| format!("终端会话 `{session_id}` 不存在"))?;
            if stored.path != *path {
                anyhow::bail!("会话不属于当前目录。");
            }
            state
                .live_sessions
                .get(session_id)
                .filter(|session| session.is_alive())
                .cloned()
        };
        if let Some(session) = fast_live {
            if output_visible {
                let changed = {
                    let mut state = crate::lock_or_recover!(self.state.write());
                    let opened = mark_session_opened_locked(&mut state, session_id);
                    if opened {
                        drop(state);
                        self.schedule_deferred_persist_state();
                    }
                    opened
                };
                if changed {
                    self.notify_session_list_changed("opened", session_id.to_string());
                }
            }
            return Ok(session);
        }

        let mut changed = false;
        let mut change_action = "opened";
        let changed_session_id = session_id.to_string();
        cleanup_legacy_codex_launchers(&user_profile);
        let session_start_lock = self.session_start_lock(session_id);
        let _session_start_guard = crate::lock_or_recover!(session_start_lock.lock());
        let stored = {
            let state = crate::lock_or_recover!(self.state.read());
            let stored = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("终端会话 `{session_id}` 不存在"))?;
            if stored.path != *path {
                anyhow::bail!("会话不属于当前目录。");
            }
            stored
        };

        let existing_session = crate::lock_or_recover!(self.state.read())
            .live_sessions
            .get(session_id)
            .filter(|session| session.is_alive())
            .cloned();
        let session = if let Some(session) = existing_session {
            session
        } else {
            let session_user_profile = stored_session_user_profile(&stored, &user_profile);
            ensure_backend_session(&stored.id, &stored.path, &session_user_profile)?;
            let initial_snapshot = TerminalSession::capture_initial_snapshot(&stored.id);
            let fingerprint = initial_snapshot.as_deref().map(terminal_output_fingerprint);
            let attach_baseline_working = initial_snapshot
                .as_deref()
                .is_some_and(terminal_attach_baseline_is_working);
            let candidate = TerminalSession::attach_with_initial_snapshot(
                &stored,
                proxy_env,
                terminal_startup_script,
                initial_snapshot,
            )?;
            let mut state = crate::lock_or_recover!(self.state.write());
            if !state.sessions_by_id.contains_key(session_id) {
                anyhow::bail!("终端会话 `{session_id}` 不存在");
            }
            // A browser can reconnect before deferred startup restore reaches
            // this session. Protect the saved viewed boundary before publishing
            // the attachment, just as the background restore paths do.
            let snapshot_probe_sequence =
                TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
            let observation_created = prepare_restored_output_observation_locked(
                &mut state,
                session_id,
                fingerprint,
                snapshot_probe_sequence,
            );
            arm_attach_replay_output_locked(&mut state, session_id, attach_baseline_working);
            state
                .live_sessions
                .insert(session_id.to_string(), candidate.clone());
            drop(state);
            if observation_created {
                self.schedule_deferred_persist_state();
            }
            candidate
        };

        {
            let mut state = crate::lock_or_recover!(self.state.write());
            let mut dirty = false;
            let opened = output_visible && mark_session_opened_locked(&mut state, &stored.id);
            dirty |= opened;
            if change_action == "opened" && !opened {
                change_action = "synced";
            }
            if dirty {
                drop(state);
                self.schedule_deferred_persist_state();
                changed = true;
            }
        }
        if changed {
            self.notify_session_list_changed(change_action, changed_session_id);
        }

        Ok(session)
    }

    fn get_or_create_latest(
        &self,
        path: PathBuf,
        user_profile: runtime_paths::UserProfile,
        proxy_env: Vec<(String, String)>,
        terminal_startup_script: Option<String>,
        codex_api_preset_name: String,
        codex_api_base_url: String,
        output_visible: bool,
    ) -> Result<Arc<TerminalSession>> {
        cleanup_legacy_codex_launchers(&user_profile);
        let mut changed = false;
        let mut change_action = "opened";
        let mut changed_session_id = String::new();
        let cleanup_dirty = self.cleanup_sessions(Some(&path));
        let session = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let mut dirty = cleanup_dirty;
            let mut session_ids = state
                .sessions_by_path
                .get(&path)
                .cloned()
                .unwrap_or_default();
            sort_session_ids_by_recent_activity(&state, &mut session_ids);

            let (stored, created) = match session_ids
                .iter()
                .filter_map(|session_id| state.sessions_by_id.get(session_id))
                .find(|session| session.user_name == user_profile.name)
                .cloned()
            {
                Some(stored) => (stored, false),
                None => {
                    let created = create_session_locked(
                        &mut state,
                        &self.next_id,
                        path,
                        user_profile.clone(),
                        terminal_startup_script.clone(),
                        codex_api_preset_name.clone(),
                        codex_api_base_url.clone(),
                        TerminalSessionOrigin::Normal,
                        String::new(),
                    )?;
                    dirty = true;
                    (created, true)
                }
            };

            let session_user_profile = stored_session_user_profile(&stored, &user_profile);
            let session = ensure_live_session_locked(
                &mut state,
                &stored,
                session_user_profile,
                proxy_env,
                terminal_startup_script,
            )?;
            let opened = output_visible && mark_session_opened_locked(&mut state, &stored.id);
            dirty |= opened;
            if dirty {
                drop(state);
                self.persist_state();
                changed = true;
                change_action = if created {
                    "created"
                } else if opened {
                    "opened"
                } else {
                    "synced"
                };
                changed_session_id = stored.id.clone();
            }
            session
        };
        if changed {
            self.notify_session_list_changed(change_action, changed_session_id);
        }

        Ok(session)
    }

    fn create_session_inner(
        &self,
        path: PathBuf,
        user_profile: runtime_paths::UserProfile,
        proxy_env: Vec<(String, String)>,
        terminal_startup_script: Option<String>,
        codex_api_preset_name: String,
        codex_api_base_url: String,
        origin: TerminalSessionOrigin,
        owner_key: String,
    ) -> Result<StoredTerminalSession> {
        // Reserve the id/name while holding the registry lock, then perform
        // tmux and shell startup outside it. A slow backend launch must not
        // block rename/delete/list operations for every other session.
        // Explicit creation is an interactive hot path.  A full cleanup
        // probes every active tmux/agent session in this workspace and can
        // take tens of seconds under load, while it is only needed when all
        // automatic name slots are occupied.  Keep the common path entirely
        // in-memory; the regular session-list/background scans still reclaim
        // stale records.  If the namespace is genuinely full, do one bounded
        // cleanup before retrying the reservation below.
        let name_slots_exhausted = {
            let state = crate::lock_or_recover!(self.state.read());
            let claims = used_auto_session_name_claims(&state, &path, None);
            let start_index = next_auto_session_start_index_for_create(&state, &path);
            next_available_auto_session_name(&path, start_index, &claims).is_none()
        };
        if name_slots_exhausted {
            self.cleanup_sessions(Some(&path));
        }
        let start_lock;
        let _start_guard;
        let session = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let session = reserve_session_locked(
                &mut state,
                &self.next_id,
                path.clone(),
                &user_profile,
                codex_api_preset_name,
                codex_api_base_url,
                origin,
                owner_key,
            )?;
            // Publish the reservation only after protecting its backend startup.
            // 启动门被占时先释放 state 写锁再阻塞等待，避免 `state → start_lock`
            // 与 `start_lock → state` 的 ABBA 死锁；拿到门后复核预约仍有效。
            start_lock = self.session_start_lock(&session.id);
            _start_guard = self.lock_reserved_session_start(&start_lock, state, &session)?;
            self.persist_state();
            session
        };

        let startup_result = (|| {
            create_fresh_backend_session(&session.id, &session.path, &user_profile)?;
            if let Some(script) = terminal_startup_script
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                send_backend_startup_script(&session.id, script)?;
            }
            TerminalSession::attach(&session, proxy_env, None)
        })();
        let live_session = match startup_result {
            Ok(live_session) => live_session,
            Err(error) => {
                let removed = {
                    let mut state = crate::lock_or_recover!(self.state.write());
                    let removed = if state
                        .sessions_by_id
                        .get(&session.id)
                        .is_some_and(|stored| stored.created_at == session.created_at)
                    {
                        state.sessions_by_id.remove(&session.id);
                        remove_session_from_path_locked(&mut state, &session.path, &session.id);
                        true
                    } else {
                        // 记录已被替换：条目归属新会话，不能清理其运行时状态。
                        false
                    };
                    drop(state);
                    self.persist_state();
                    removed
                };
                if removed {
                    drop(_start_guard);
                    self.purge_session_runtime_state(&session.id);
                    self.purge_session_persisted_tasks(&session.id);
                    self.release_session_start_lock_if_idle(&session.id, &start_lock);
                }
                if let Err(cleanup) = kill_backend_session(&session.id) {
                    return Err(error.context(format!("终端启动失败且回收失败: {cleanup:#}")));
                }
                return Err(error);
            }
        };
        let mut state = crate::lock_or_recover!(self.state.write());
        if state
            .sessions_by_id
            .get(&session.id)
            .is_none_or(|stored| stored.created_at != session.created_at)
        {
            drop(state);
            live_session.mark_closed(b"\r\n[webclx] session creation cancelled.\r\n");
            let cleanup = kill_backend_session(&session.id);
            live_session.terminate_child();
            cleanup.context("终端会话创建已取消，但回收失败")?;
            anyhow::bail!("终端会话创建已取消。");
        }
        state.live_sessions.insert(session.id.clone(), live_session);
        drop(state);
        Ok(session)
    }

    fn persist_state(&self) {
        // Serialize writers before taking the state snapshot. Never hold the
        // manager lock while waiting for disk or another writer; always snapshot
        // after acquiring the writer lock so older writes cannot replace newer ones.
        let _writer = crate::lock_or_recover!(self.registry_write_lock.lock());
        let registry = {
            let state = crate::lock_or_recover!(self.state.read());
            StoredTerminalRegistry {
                next_ordinal: self.next_id.load(Ordering::SeqCst).max(1),
                sessions: collect_stored_sessions(&state),
                input_histories: collect_stored_input_histories(&state),
                output_observations: collect_stored_output_observations(&state),
                input_history_cleared_at: state.input_history_cleared_at.clone(),
                terminal_messages_cleared_at: state.terminal_messages_cleared_at.clone(),
                compile_notifications_cleared_at: state.compile_notifications_cleared_at.clone(),
            }
        };
        if let Err(error) = persist_terminal_registry(&self.state_file, &registry) {
            warn!(path = %self.state_file.display(), "persist terminal session registry failed: {error}");
        }
    }

    fn persist_pending_build_requests_locked(
        &self,
        requests: &HashMap<String, TerminalPendingBuildRequest>,
    ) {
        let mut requests = requests.values().cloned().collect::<Vec<_>>();
        requests.sort_by(|left, right| left.request_id.cmp(&right.request_id));
        let registry = StoredTerminalPendingBuildRegistry { requests };
        if let Err(error) =
            persist_terminal_pending_build_registry(&self.pending_build_file, &registry)
        {
            warn!(
                "persist terminal pending build registry failed {}: {error}",
                self.pending_build_file.display()
            );
        }
    }

    fn restore_live_sessions(&self) {
        let default_user_name = default_terminal_user_name();
        let fallback_user_profile =
            runtime_paths::resolve_current_user_profile().unwrap_or_else(|| {
                runtime_paths::resolve_user_profile(&default_user_name)
                    .expect("default terminal user should resolve")
            });
        let stored_sessions = {
            let state = crate::lock_or_recover!(self.state.read());
            state.sessions_by_id.values().cloned().collect::<Vec<_>>()
        };

        let mut output_observation_dirty = false;
        for stored in stored_sessions {
            let started_at = Instant::now();
            let session_start_lock = self.session_start_lock(&stored.id);
            let _session_start_guard = crate::lock_or_recover!(session_start_lock.lock());
            let user_profile = stored_session_user_profile(&stored, &fallback_user_profile);
            cleanup_legacy_codex_launchers(&user_profile);
            if crate::lock_or_recover!(self.state.read())
                .live_sessions
                .get(&stored.id)
                .is_some_and(|session| session.is_alive())
            {
                continue;
            }

            if let Err(error) = ensure_backend_session(&stored.id, &stored.path, &user_profile) {
                warn!("restore terminal session {} failed: {error}", stored.id);
                continue;
            }
            let backend_ready_at = Instant::now();
            let initial_snapshot = TerminalSession::capture_initial_snapshot(&stored.id);
            let fingerprint = initial_snapshot.as_deref().map(terminal_output_fingerprint);
            let attach_baseline_working = initial_snapshot
                .as_deref()
                .is_some_and(terminal_attach_baseline_is_working);
            let initial_snapshot_ready_at = Instant::now();

            let candidate = match TerminalSession::attach_with_initial_snapshot(
                &stored,
                Vec::new(),
                None,
                initial_snapshot,
            ) {
                Ok(session) => session,
                Err(error) => {
                    warn!("attach restored terminal session {} failed: {error}", stored.id);
                    continue;
                }
            };
            let attached_at = Instant::now();
            {
                let mut state = crate::lock_or_recover!(self.state.write());
                if !state.sessions_by_id.contains_key(&stored.id) {
                    drop(state);
                    candidate.terminate_child();
                    continue;
                }
                // Publish the new attachment only after its persisted output
                // boundary is protected. A concurrent session-list scan must
                // never observe redraw bytes in the gap between insert and arm.
                let snapshot_probe_sequence =
                    TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
                output_observation_dirty |= prepare_restored_output_observation_locked(
                    &mut state,
                    &stored.id,
                    fingerprint,
                    snapshot_probe_sequence,
                );
                arm_attach_replay_output_locked(&mut state, &stored.id, attach_baseline_working);
                state.live_sessions.insert(stored.id.clone(), candidate);
            }
            let registered_at = Instant::now();
            let elapsed = started_at.elapsed();
            if elapsed >= Duration::from_millis(250) {
                warn!(
                    session_id = stored.id,
                    backend_ms = backend_ready_at.duration_since(started_at).as_millis(),
                    initial_snapshot_ms = initial_snapshot_ready_at
                        .duration_since(backend_ready_at)
                        .as_millis(),
                    attach_ms = attached_at
                        .duration_since(initial_snapshot_ready_at)
                        .as_millis(),
                    register_ms = registered_at.duration_since(attached_at).as_millis(),
                    total_ms = elapsed.as_millis(),
                    outcome = "ok",
                    "slow terminal initial session restore"
                );
            }
        }

        if output_observation_dirty {
            self.persist_state();
        }
    }

    fn restore_shutdown_sessions(
        &self,
        records: &[TerminalResumeRestoreRecord],
    ) -> RestoreShutdownResult {
        let mut result = RestoreShutdownResult::default();
        if records.is_empty() {
            return result;
        }

        let snapshot = self.env_snapshot.as_ref().clone();
        let mut remaining_records = records.to_vec();
        let mut dirty = false;

        for record in records {
            let session_start_lock = self.session_start_lock(&record.session_id);
            let _session_start_guard = crate::lock_or_recover!(session_start_lock.lock());
            if crate::lock_or_recover!(self.state.read())
                .live_sessions
                .get(&record.session_id)
                .is_some_and(|session| session.is_alive())
            {
                result
                    .skipped
                    .push((record.session_id.clone(), "session_already_running".to_string()));
                remaining_records.retain(|item| item.session_id != record.session_id);
                continue;
            }

            let restored = StoredTerminalSession {
                auto_compact_disabled: false,
                id: record.session_id.clone(),
                path: record.path.clone(),
                user_name: record.user_name.clone(),
                name: record.name.clone(),
                previous_names: Vec::new(),
                title: record.title.clone(),
                codex_api_preset_name: record.codex_api_preset_name.clone(),
                codex_api_base_url: record.codex_api_base_url.clone(),
                origin: record.origin,
                owner_key: record.owner_key.clone(),
                manually_renamed: record.manually_renamed,
                idle: record.idle,
                hidden: false,
                created_at: record.created_at,
                last_opened_at: record.last_opened_at,
                group_token: record.group_token.clone(),
                group_color: record.group_color.clone(),
                group_name: record.group_name.clone(),
                group_role: record.group_role.clone(),
                group_order: record.group_order,
                group_fixed_order: record.group_fixed_order,
            };
            // A saved restore command is not evidence that the PTY disappeared.
            // After service restart live_sessions is empty even when tmux and the
            // agent survived. Preserve current metadata and never type into it.
            let stored = crate::lock_or_recover!(self.state.read())
                .sessions_by_id
                .get(&record.session_id)
                .cloned()
                .unwrap_or(restored);
            #[cfg(not(windows))]
            let backend_status = tmux_session_status(&stored.id);
            #[cfg(windows)]
            let backend_status = TmuxSessionStatus::Missing;
            let backend_missing = match backend_status {
                TmuxSessionStatus::Exists => false,
                TmuxSessionStatus::Missing => true,
                TmuxSessionStatus::Unknown => {
                    let reason = "无法确认 tmux 状态，保留恢复记录，未发送恢复命令";
                    warn!(session_id = stored.id, "{reason}");
                    result.failed.push((stored.id, reason.to_string()));
                    continue;
                }
            };
            let restore_command = if backend_missing && !record.command.trim().is_empty() {
                match crate::codex_conversation_model::prepare_codex_history_model_for_user(
                    &stored.user_name,
                    &record.command,
                )
                .and_then(|command| {
                    prepare_codex_history_command_for_user(&stored.user_name, &command)
                }) {
                    Ok(command) => Some(command),
                    Err(error) => {
                        warn!("prepare shutdown restore command for {} failed: {error}", stored.id);
                        result.failed.push((stored.id, error.to_string()));
                        continue;
                    }
                }
            } else {
                None
            };

            let session_user_profile = runtime_paths::resolve_user_profile(&stored.user_name)
                .unwrap_or_else(|_| {
                    warn!(
                        "resolve shutdown restore user {} for {} failed; fallback to {}",
                        stored.user_name, stored.id, snapshot.user_profile.name
                    );
                    snapshot.user_profile.clone()
                });
            if let Err(error) = ensure_backend_session(&stored.id, &stored.path, &session_user_profile) {
                warn!("restore shutdown session {} failed: {error}", stored.id);
                result.failed.push((stored.id, error.to_string()));
                continue;
            }
            let initial_snapshot = TerminalSession::capture_initial_snapshot(&stored.id);
            let fingerprint = initial_snapshot.as_deref().map(terminal_output_fingerprint);
            let attach_baseline_working = initial_snapshot
                .as_deref()
                .is_some_and(terminal_attach_baseline_is_working);
            let candidate = match TerminalSession::attach_with_initial_snapshot(
                &stored,
                snapshot.proxy_env.clone(),
                None,
                initial_snapshot,
            ) {
                Ok(session) => session,
                Err(error) => {
                    warn!("attach shutdown restore session {} failed: {error}", stored.id);
                    result.failed.push((stored.id, error.to_string()));
                    continue;
                }
            };
            // Subprocess IO and agent/configuration reads stay outside the global
            // state lock; the lifecycle lock serializes this terminal's restore.
            let mut state = crate::lock_or_recover!(self.state.write());
            let snapshot_probe_sequence =
                TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
            dirty |= prepare_restored_output_observation_locked(
                &mut state,
                &stored.id,
                fingerprint,
                snapshot_probe_sequence,
            );
            arm_attach_replay_output_locked(&mut state, &stored.id, attach_baseline_working);
            state.live_sessions.insert(stored.id.clone(), candidate);

            // 恢复重建只把 tmux 后端挂进 live_sessions，但终端列表/持久化依赖
            // sessions_by_id 与 sessions_by_path。若该会话不在已加载的注册表里（例如重启前
            // 刚创建、或被旧进程丢弃），这里必须补登记，否则重启后 /sessions 看不到它、
            // 下次再重启也不会被保护。用 upsert 语义避免覆盖已存在的同名会话登记。
            if !state.sessions_by_id.contains_key(&stored.id) {
                state
                    .sessions_by_path
                    .entry(stored.path.clone())
                    .or_default()
                    .push(stored.id.clone());
                state
                    .sessions_by_id
                    .insert(stored.id.clone(), stored.clone());
                dirty = true;
            }

            if !backend_missing {
                drop(state);
                info!(session_id = stored.id, "shutdown restore reattached surviving tmux without sending input");
                result.skipped.push((stored.id, "session_already_running".to_string()));
                remaining_records.retain(|item| item.session_id != record.session_id);
                continue;
            }

            if !record.input_history.is_empty() {
                state.input_histories.insert(
                    stored.id.clone(),
                    TerminalInputHistoryCapture {
                        buffer: String::new(),
                        entries: clamp_input_history_entries(record.input_history.clone()),
                        paste_active: false,
                    },
                );
                dirty = true;
            }

            if let Some(cleared_at) = record.input_history_cleared_at {
                state
                    .input_history_cleared_at
                    .insert(stored.id.clone(), cleared_at);
                dirty = true;
            }

            if let Some(cleared_at) = record.terminal_messages_cleared_at {
                state
                    .terminal_messages_cleared_at
                    .insert(stored.id.clone(), cleared_at);
                dirty = true;
            }

            if let Some(cleared_at) = record.compile_notifications_cleared_at {
                state
                    .compile_notifications_cleared_at
                    .insert(stored.id.clone(), cleared_at);
                dirty = true;
            }

            drop(state);
            if let Some(restore_command) = restore_command {
                if let Err(error) = send_backend_startup_script(&stored.id, &restore_command) {
                    warn!("send shutdown restore command for {} failed: {error}", stored.id);
                    result.failed.push((stored.id, error.to_string()));
                    continue;
                }
                // Resume history redraw is not new output awaiting review.
                let mut state = crate::lock_or_recover!(self.state.write());
                arm_restore_replay_output_locked(&mut state, &stored.id);
            }

            remaining_records.retain(|item| item.session_id != record.session_id);
            result.succeeded.insert(record.session_id.clone());
        }

        if dirty {
            self.persist_state();
        }

        if remaining_records.len() != records.len() {
            let registry = TerminalShutdownRestoreRegistry {
                records: remaining_records,
            };
            if let Err(error) =
                persist_terminal_shutdown_restore_registry(&self.shutdown_restore_file, &registry)
            {
                warn!(
                    "clear shutdown restore registry {} failed: {error}",
                    self.shutdown_restore_file.display()
                );
            }
        }
        result
    }

    pub fn finalize_output_observations_for_shutdown(&self) {
        let started_at = Instant::now();
        let (session_ids, live_sessions) = {
            let state = crate::lock_or_recover!(self.state.read());
            (
                state.live_sessions.keys().cloned().collect::<Vec<_>>(),
                state.live_sessions.values().cloned().collect::<Vec<_>>(),
            )
        };
        // systemd signals the service cgroup together. Stop accepting PTY output before tmux
        // clients react to SIGTERM, otherwise their transient "[terminated]" status leaks into
        // the browser backlog and looks like the user's shell or agent exited.
        for session in live_sessions {
            session.prepare_for_shutdown();
        }
        if self.service_restart_pending.load(Ordering::SeqCst) {
            info!("preserving tmux clients during service restart");
        } else if let Err(error) = detach_tmux_clients_for_sessions(&session_ids) {
            warn!("detach tmux clients during shutdown failed: {error}");
        }
        thread::sleep(Duration::from_millis(250));

        let snapshots = session_ids
            .into_iter()
            .filter_map(|session_id| {
                let fingerprint = capture_tmux_recent_pane_snapshot(&session_id)
                    .ok()
                    .map(|snapshot| terminal_output_fingerprint(&snapshot))?;
                let sequence = TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
                Some((session_id, fingerprint, sequence))
            })
            .collect::<Vec<_>>();
        let mut state = crate::lock_or_recover!(self.state.write());
        for (session_id, fingerprint, sequence) in snapshots {
            rebaseline_terminal_output_locked(&mut state, &session_id, Some(fingerprint), sequence);
        }
        drop(state);
        self.persist_state();
        info!(
            elapsed_ms = started_at.elapsed().as_millis(),
            "terminal shutdown output snapshot completed"
        );
    }

    pub fn prepare_service_restart(&self) {
        self.service_restart_pending.store(true, Ordering::SeqCst);
    }

    /// 收集并持久化当前活动 agent 会话的关机恢复记录，返回保存的记录数。
    ///
    /// 它用于"保存会话并关机/重启服务"这类由用户显式触发、需要先确认会话已落盘
    /// 再执行关机或重启的场景；允许对探测不到 resume id 的活跃 agent 发送 Ctrl-C
    /// 促使其退出并落盘。关机保存会话的正确性取决于：在 tmux server 和 codex/claude
    /// 子进程还活着时完成检测与写盘，所以这个动作必须在 systemd 关机流程之前由
    /// 用户主动触发。信号到达时的自动保存走 `save_shutdown_restore_registry_for_signal`。
    pub fn save_shutdown_restore_registry(&self) -> Result<usize> {
        let registry = self.collect_shutdown_restore_registry(true);
        let session_ids = registry
            .records
            .iter()
            .map(|record| record.session_id.clone())
            .collect::<Vec<_>>();
        self.try_persist_workspace_restores(&session_ids)?;
        let saved = registry.records.len();
        persist_terminal_shutdown_restore_registry(&self.shutdown_restore_file, &registry)
            .with_context(|| {
                format!(
                    "cannot persist terminal shutdown restores to {}",
                    self.shutdown_restore_file.display()
                )
            })?;
        Ok(saved)
    }

    /// 收到关机/重启信号（SIGTERM/SIGINT）时的自动保存：写入与菜单命令同一份
    /// 关机恢复注册表，用户不再需要先点「保存会话并关机/重启服务」。
    ///
    /// 与显式保存的区别：
    /// - 绝不向工作中的 agent 发送 Ctrl-C。systemd 服务重启依赖 tmux scope 存活
    ///   继续既有终端，自动保存不能打断正在运行的会话；探测不到 resume id 的会话
    ///   本次不记录，行为与信号到来前一致。
    /// - 关机竞态下 tmux scope 可能先于本进程停止，导致探测不到任何会话。此时若用
    ///   空结果覆盖恢复文件，会清掉上一次成功保存的记录；因此只有当仍有登记会话且
    ///   所有 tmux 后端都不可达时才保留现有文件，其余情况照常写盘。
    pub fn save_shutdown_restore_registry_for_signal(&self) -> Result<usize> {
        let registry = self.collect_shutdown_restore_registry(false);
        if registry.records.is_empty() && self.registered_sessions_have_unreachable_backends() {
            info!(
                "signal shutdown save skipped: all tmux backends unreachable, keep existing restore records"
            );
            return Ok(0);
        }
        let session_ids = registry
            .records
            .iter()
            .map(|record| record.session_id.clone())
            .collect::<Vec<_>>();
        self.try_persist_workspace_restores(&session_ids)?;
        let saved = registry.records.len();
        persist_terminal_shutdown_restore_registry(&self.shutdown_restore_file, &registry)
            .with_context(|| {
                format!(
                    "cannot persist terminal shutdown restores to {}",
                    self.shutdown_restore_file.display()
                )
            })?;
        Ok(saved)
    }

    /// 判断是否处于"登记了会话但所有 tmux 后端都不可达"的状态。仅在信号保存收集
    /// 结果为空时调用；每个会话一次 tmux 探测，不重复扫描进程表。
    fn registered_sessions_have_unreachable_backends(&self) -> bool {
        let session_ids = {
            let state = crate::lock_or_recover!(self.state.read());
            state.sessions_by_id.keys().cloned().collect::<Vec<_>>()
        };
        if session_ids.is_empty() {
            return false;
        }
        !session_ids
            .iter()
            .any(|session_id| capture_tmux_recent_pane_snapshot(session_id).is_ok())
    }

    /// 停掉 webClx 自己创建的 tmux scope（`webclx-tmux-<id>.scope`），但不杀全局 tmux server。
    ///
    /// 用于「保存会话并重启服务」：在 `save_shutdown_restore_registry` 已把 resume 记录落盘后，
    /// 显式杀掉这些 scope，让服务重启后走「从恢复记录重建终端」的完整路径——而不是靠
    /// systemd scope 隔离让 tmux 续命。这样重启服务也能验证保存/恢复链路，与「保存会话并关机」
    /// 行为一致（关机时 systemd 会杀掉整个 cgroup 含 tmux；服务重启不会，所以需要主动杀）。
    ///
    /// 仅在 Linux 下生效；非 Linux 平台为空操作。失败只记日志、不阻断后续重启流程，
    /// 因为重启本身才是主要目标，scope 没杀干净只是少了「从记录恢复」这一路径。
    #[allow(dead_code)]
    pub fn stop_tmux_servers(&self) {
        if cfg!(not(target_os = "linux")) {
            return;
        }

        let mut command = Command::new("systemctl");
        command.arg("stop").arg(crate::brand::TMUX_SCOPE_GLOB);
        let output =
            crate::process_exec::bounded_output(command, Duration::from_secs(10), 64 * 1024);

        match output {
            Ok(result) if result.status.success() => {
                info!("stopped {} before service restart", crate::brand::TMUX_SCOPE_GLOB);
            }
            Ok(result) => {
                let stderr = String::from_utf8_lossy(&result.stderr).trim().to_string();
                warn!("stop {} returned non-zero: {stderr}", crate::brand::TMUX_SCOPE_GLOB);
            }
            Err(error) => {
                warn!("stop {} failed: {error}", crate::brand::TMUX_SCOPE_GLOB);
            }
        }

        // 同步把 live 会话标记为不可用，避免重启前的请求还尝试往已死的 tmux 写。
        let live_sessions = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let live_sessions = state.live_sessions.values().cloned().collect::<Vec<_>>();
            state.live_sessions.clear();
            live_sessions
        };
        for session in live_sessions {
            session.terminate_child();
        }
    }

    fn collect_shutdown_restore_registry(
        &self,
        allow_agent_interrupt: bool,
    ) -> TerminalShutdownRestoreRegistry {
        let agent_detector = TerminalAgentDetector::new();
        let resume_detector = match ResumeSessionDetector::new() {
            Ok(detector) => Some(detector),
            Err(error) => {
                warn!("initialize shutdown resume detector failed: {error}");
                None
            }
        };
        let stored_sessions = {
            let state = crate::lock_or_recover!(self.state.read());
            state.sessions_by_id.values().cloned().collect::<Vec<_>>()
        };

        let mut records = Vec::new();
        for stored in stored_sessions {
            let agent_activity = agent_detector.detect(&stored.id);
            let Some(live_session) = crate::lock_or_recover!(self.state.read())
                .live_sessions
                .get(&stored.id)
                .cloned()
                .filter(|session| session.is_alive())
            else {
                // 没有 live tmux 后端，detect/buffer 扫描都无从谈起。
                continue;
            };
            drop(live_session);

            // 不再用 agent_activity.is_active() 作为进入检测的闸门：进程名匹配可能漏掉
            // `comm=node` 的 claude/codex 启动器或其它变体，但 process_fd / buffer 兜底
            // 仍可能抓到 resume id。只有显式保存（菜单命令）才允许对仍活跃但未探测到
            // resume id 的 agent 发送 Ctrl-C；信号触发的自动保存绝不中断工作中的会话——
            // 服务重启依赖 tmux scope 存活继续既有终端。
            let mut detected = resume_detector
                .as_ref()
                .and_then(|detector| detector.detect(&stored.id));
            if detected.is_none() && allow_agent_interrupt && agent_activity.is_active() {
                self.send_shutdown_ctrl_c_fallback(&stored.id, &agent_activity);
                thread::sleep(Duration::from_millis(super::SHUTDOWN_CTRL_C_DELAY_MS));
                detected = resume_detector
                    .as_ref()
                    .and_then(|detector| detector.detect(&stored.id));
            }

            let Some(detected) = detected else {
                continue;
            };

            let input_history = self.session_input_history(&stored.id).unwrap_or_default();
            let (
                input_history_cleared_at,
                terminal_messages_cleared_at,
                compile_notifications_cleared_at,
            ) = {
                let state = crate::lock_or_recover!(self.state.read());
                (
                    state.input_history_cleared_at.get(&stored.id).copied(),
                    state.terminal_messages_cleared_at.get(&stored.id).copied(),
                    state
                        .compile_notifications_cleared_at
                        .get(&stored.id)
                        .copied(),
                )
            };
            records.push(TerminalResumeRestoreRecord {
                session_id: stored.id.clone(),
                path: stored.path.clone(),
                user_name: stored.user_name.clone(),
                name: stored.name.clone(),
                title: stored.title.clone(),
                codex_api_preset_name: stored.codex_api_preset_name.clone(),
                codex_api_base_url: stored.codex_api_base_url.clone(),
                origin: stored.origin,
                owner_key: stored.owner_key.clone(),
                manually_renamed: stored.manually_renamed,
                idle: stored.idle,
                created_at: stored.created_at,
                last_opened_at: stored.last_opened_at,
                group_token: stored.group_token.clone(),
                group_color: stored.group_color.clone(),
                group_name: stored.group_name.clone(),
                group_role: stored.group_role.clone(),
                group_order: stored.group_order,
                group_fixed_order: stored.group_fixed_order,
                input_history,
                input_history_cleared_at,
                terminal_messages_cleared_at,
                compile_notifications_cleared_at,
                resume_id: detected.info.resume_id,
                command: detected.info.command,
                program: detected.info.program,
                source: detected.source.to_string(),
                updated_at: current_timestamp_millis(),
            });
        }

        sort_terminal_shutdown_restore_records(&mut records);
        TerminalShutdownRestoreRegistry { records }
    }

    fn send_shutdown_ctrl_c_fallback(
        &self,
        session_id: &str,
        agent_activity: &TerminalAgentActivity,
    ) {
        let ctrl_c_count = if agent_activity
            .agents
            .iter()
            .any(|agent| agent.eq_ignore_ascii_case("Claude"))
        {
            super::SHUTDOWN_CTRL_C_CLAUDE_TOTAL_COUNT
        } else {
            1
        };

        for _ in 0..ctrl_c_count {
            let _ = self.send_session_input_direct_or_backend(session_id, "\u{3}".to_string());
            thread::sleep(Duration::from_millis(super::SHUTDOWN_CTRL_C_DELAY_MS));
        }
    }

    pub(super) fn subscribe_events(&self) -> broadcast::Receiver<TerminalManagerEvent> {
        self.event_sender.subscribe()
    }

    pub fn list_scheduled_inputs(&self) -> Vec<TerminalScheduledInputTaskInfo> {
        self.reconcile_unconfirmed_scheduled_messages();
        let tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
        scheduled_input_task_infos(&tasks)
    }

    /// 迟到的原生用户记录可以把 pending/unknown/blocked 收成 confirmed。
    /// 只读会话文件，不补发正文，也不把缺少记录当成仍占用输入框。
    fn reconcile_unconfirmed_scheduled_messages(&self) {
        let pending = {
            let tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            tasks
                .values()
                .filter(|task| scheduled_input_reconcile_candidate(&task.task_type, &task.status))
                .map(|task| {
                    (task.session_id.clone(), task.id.clone(), format!("[delivery:{}]", task.id))
                })
                .collect::<Vec<_>>()
        };
        if pending.is_empty() {
            return;
        }
        let mut by_session: HashMap<String, Vec<(String, String)>> = HashMap::new();
        for (session_id, task_id, marker) in pending {
            by_session
                .entry(session_id)
                .or_default()
                .push((task_id, marker));
        }
        let mut confirmed_ids = Vec::new();
        for (session_id, items) in by_session {
            let Ok(Some(entries)) = self.session_agent_rollout_history(&session_id) else {
                continue;
            };
            for (task_id, marker) in items {
                let legacy_marker = format!("[scheduled:{task_id}]");
                if terminal_message_delivery_count(&entries, &marker) > 0
                    || terminal_message_delivery_count(&entries, &legacy_marker) > 0
                {
                    confirmed_ids.push(task_id);
                }
            }
        }
        if confirmed_ids.is_empty() {
            return;
        }
        let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
        let mut changed = false;
        for task_id in confirmed_ids {
            if let Some(task) = tasks.get_mut(&task_id) {
                if scheduled_input_reconcile_candidate(&task.task_type, &task.status) {
                    task.status = "confirmed".into();
                    task.last_error.clear();
                    changed = true;
                }
            }
        }
        if changed {
            prune_completed_scheduled_input_tasks(&mut tasks);
            self.persist_scheduled_input_tasks_locked(&tasks);
        }
    }

    pub fn scheduled_input_status(&self, task_id: &str) -> Result<TerminalScheduledInputTaskInfo> {
        let snapshot = crate::lock_or_recover!(self.scheduled_input_tasks.lock())
            .get(task_id)
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("scheduled input task not found"))?;
        // Read-only reconciliation: late rollout persistence is not a reason
        // to inject another body or Enter.
        if scheduled_input_reconcile_candidate(&snapshot.task_type, &snapshot.status) {
            let delivery_marker = format!("[delivery:{}]", snapshot.id);
            let legacy_marker = format!("[scheduled:{}]", snapshot.id);
            if self
                .session_agent_rollout_history(&snapshot.session_id)?
                .is_some_and(|entries| {
                    terminal_message_delivery_count(&entries, &delivery_marker) > 0
                        || terminal_message_delivery_count(&entries, &legacy_marker) > 0
                })
            {
                let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
                if let Some(task) = tasks.get_mut(task_id) {
                    task.status = "confirmed".into();
                    task.last_error.clear();
                }
                self.persist_scheduled_input_tasks_locked(&tasks);
            }
        }
        let tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
        tasks
            .get(task_id)
            .map(scheduled_input_task_info)
            .ok_or_else(|| anyhow::anyhow!("scheduled input task not found"))
    }

    pub fn update_report_debounce_seconds(&self, seconds: u32) {
        self.report_debounce_seconds
            .store(u64::from(seconds), Ordering::Relaxed);
    }

    pub fn report_debounce_seconds(&self) -> u32 {
        self.report_debounce_seconds.load(Ordering::Relaxed) as u32
    }

    pub fn update_message_queue_seconds(&self, seconds: u32) {
        self.message_queue_seconds
            .store(u64::from(seconds), Ordering::Relaxed);
    }

    pub fn message_queue_seconds(&self) -> u32 {
        self.message_queue_seconds.load(Ordering::Relaxed) as u32
    }

    pub fn record_session_message_received(&self, session_id: &str, received_at: u64) {
        if session_id.trim().is_empty() || received_at == 0 {
            return;
        }
        let mut map = crate::lock_or_recover!(self.last_message_received_at.lock());
        map.insert(session_id.trim().to_string(), received_at);
    }

    pub fn session_last_message_received_at(&self, session_id: &str) -> u64 {
        let map = crate::lock_or_recover!(self.last_message_received_at.lock());
        map.get(session_id.trim()).copied().unwrap_or(0)
    }

    /// 返回会话距上次真实收到消息经过的毫秒数；无记录或时间戳晚于当前时间（时钟回拨）时返回 None。
    pub(crate) fn session_recent_message_age_millis(
        &self,
        session_id: &str,
        now: u64,
    ) -> Option<u64> {
        let last_received_at = self.session_last_message_received_at(session_id);
        if last_received_at == 0 || last_received_at > now {
            return None;
        }
        Some(now - last_received_at)
    }

    pub fn create_scheduled_input(
        &self,
        session_id: &str,
        text: String,
        due_at_millis: u64,
        label: String,
        send_enter: bool,
        task_type: String,
        working_dir: String,
        repeat_interval_millis: u64,
    ) -> Result<TerminalScheduledInputTaskInfo> {
        self.create_scheduled_input_with_repeat(
            session_id,
            text,
            due_at_millis,
            label,
            send_enter,
            task_type,
            working_dir,
            repeat_interval_millis,
            String::new(),
            String::new(),
            Vec::new(),
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn create_scheduled_input_with_repeat(
        &self,
        session_id: &str,
        text: String,
        due_at_millis: u64,
        label: String,
        send_enter: bool,
        task_type: String,
        working_dir: String,
        repeat_interval_millis: u64,
        repeat_mode: String,
        repeat_time: String,
        repeat_weekdays: Vec<u8>,
    ) -> Result<TerminalScheduledInputTaskInfo> {
        let normalized_repeat = scheduled_input::normalize_scheduled_input_repeat_spec(
            &repeat_mode,
            repeat_interval_millis,
            &repeat_time,
            &repeat_weekdays,
        )?;
        let is_recurring = normalized_repeat.is_recurring();
        let task_type = if task_type.trim().is_empty() && send_enter {
            // Legacy API callers often omit task_type. A submitting scheduled
            // message needs the agent delivery marker and bounded Enter retry
            // path; otherwise a busy TUI can treat the lone Enter as a newline.
            "agent_message".to_string()
        } else {
            task_type.trim().to_string()
        };
        if task_type == "agent_message" && !send_enter {
            anyhow::bail!("agent_message requires send_enter");
        }
        let normalized_text = normalize_scheduled_input_text(&text);
        if normalized_text.trim().is_empty() {
            anyhow::bail!("scheduled input text is empty");
        }
        if normalized_text.len() > super::MAX_TERMINAL_SCHEDULED_INPUT_BYTES {
            anyhow::bail!("scheduled input text is too large");
        }
        let now = current_timestamp_millis();
        let due_at_millis = if due_at_millis == 0
            && matches!(normalized_repeat.repeat_mode.as_str(), "daily" | "weekly")
        {
            scheduled_input::next_recurring_due_at_millis(
                now,
                &normalized_repeat.repeat_mode,
                0,
                &normalized_repeat.repeat_time,
                &normalized_repeat.repeat_weekdays,
            )?
        } else {
            due_at_millis
        };
        let queue_seconds = self.message_queue_seconds();
        let debounce_seconds = self.report_debounce_seconds();
        let is_wake = scheduled_input::is_wake_scheduled_input(&label, &normalized_text);
        let is_urgent = scheduled_input::is_urgent_escalation_message(&normalized_text);
        let is_report = debounce_seconds > 0
            && !is_recurring
            && !is_wake
            && !is_urgent
            && scheduled_input::is_report_agent_message(
                &task_type,
                &normalized_text,
                repeat_interval_millis,
            );
        let mut final_due_at_millis = due_at_millis;
        if is_report {
            let debounce_millis = u64::from(debounce_seconds) * 1000;
            final_due_at_millis = final_due_at_millis.max(now.saturating_add(debounce_millis));
        } else if due_at_millis <= now {
            anyhow::bail!("scheduled input time must be in the future");
        }

        if task_type == "agent_message" && !is_recurring && !is_wake {
            let default_queue_millis = u64::from(queue_seconds) * 1000;
            final_due_at_millis = final_due_at_millis.max(now.saturating_add(default_queue_millis));
            if !is_urgent {
                // 距上次收到消息未满 3 分钟时，对齐到上次收信后的 3 分钟窗口终点，
                // 使该时间窗内的多条普通/汇报/派单消息在窗口终点一次性合并投递。
                let three_minutes_millis =
                    scheduled_input::DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS;
                if let Some(age_millis) = self.session_recent_message_age_millis(session_id, now) {
                    if age_millis < three_minutes_millis {
                        let window_end = now.saturating_add(three_minutes_millis - age_millis);
                        final_due_at_millis = final_due_at_millis.max(window_end);
                    }
                }
            }
        }

        if is_recurring {
            final_due_at_millis = due_at_millis;
        }

        if final_due_at_millis <= now {
            anyhow::bail!("scheduled input time must be in the future");
        }
        let terminal_name = {
            let state = crate::lock_or_recover!(self.state.read());
            state
                .sessions_by_id
                .get(session_id)
                .map(|session| session.name.clone())
                .ok_or_else(|| anyhow::anyhow!("terminal session not found"))?
        };
        {
            let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            let task = TerminalScheduledInputTask {
                status: String::new(),
                last_error: String::new(),
                id: if task_type == "agent_message" {
                    format!("msg-{now}-{}", self.next_id.fetch_add(1, Ordering::SeqCst))
                } else {
                    format!("paste-{now}-{}", self.next_id.fetch_add(1, Ordering::SeqCst))
                },
                session_id: session_id.to_string(),
                terminal_name,
                due_at_millis: final_due_at_millis,
                created_at_millis: now,
                label: label.trim().to_string(),
                text: normalized_text,
                send_enter,
                task_type,
                working_dir: working_dir.trim().to_string(),
                repeat_interval_millis: normalized_repeat.repeat_interval_millis,
                repeat_mode: normalized_repeat.repeat_mode,
                repeat_time: normalized_repeat.repeat_time,
                repeat_weekdays: normalized_repeat.repeat_weekdays,
                parent_task_id: String::new(),
            };
            let info = scheduled_input_task_info(&task);
            if is_urgent && task.task_type == "agent_message" && task.repeat_interval_millis == 0 {
                scheduled_input::promote_window_scheduled_inputs_for_session(
                    &mut tasks,
                    session_id,
                    final_due_at_millis,
                    now,
                    scheduled_input::DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS,
                    0,
                );
            }
            let mut pending = tasks.values().cloned().collect::<Vec<_>>();
            pending.push(task.clone());
            persist_terminal_scheduled_input_registry(
                &self.scheduled_input_file,
                &StoredTerminalScheduledInputRegistry { tasks: pending },
            )?;
            tasks.insert(task.id.clone(), task);
            self.scheduled_input_notify.notify_one();
            Ok(info)
        }
    }

    pub fn cancel_scheduled_input(&self, task_id: &str) -> Result<bool> {
        let removed = {
            let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            if tasks
                .get(task_id)
                .is_some_and(|task| task.status == "dispatching")
            {
                anyhow::bail!(
                    "scheduled input is dispatching; cancellation cannot retract written bytes"
                );
            }
            if !tasks.contains_key(task_id) {
                false
            } else {
                let mut next_tasks = tasks.clone();
                next_tasks.remove(task_id);
                persist_terminal_scheduled_input_registry(
                    &self.scheduled_input_file,
                    &StoredTerminalScheduledInputRegistry {
                        tasks: next_tasks.values().cloned().collect(),
                    },
                )?;
                *tasks = next_tasks;
                true
            }
        };
        if removed {
            self.scheduled_input_notify.notify_one();
        }
        Ok(removed)
    }

    pub fn update_scheduled_input(
        &self,
        task_id: &str,
        update: ScheduledInputUpdate,
    ) -> Result<TerminalScheduledInputTaskInfo> {
        // Validate and normalize incoming fields before touching storage so a
        // bad value never leaves the stored task half-updated.
        if let Some(due_at_millis) = update.due_at {
            let now = current_timestamp_millis();
            if due_at_millis <= now {
                anyhow::bail!("scheduled input time must be in the future");
            }
        }
        let explicit_repeat_mode = update
            .repeat_mode
            .as_deref()
            .map(|mode| mode.trim().to_ascii_lowercase());
        if let Some(ref mode) = explicit_repeat_mode {
            if !matches!(mode.as_str(), "" | "none" | "interval" | "daily" | "weekly") {
                anyhow::bail!("unsupported repeat_mode: {mode}");
            }
            if matches!(mode.as_str(), "daily" | "weekly") {
                if let Some(ref rt) = update.repeat_time {
                    scheduled_input::parse_repeat_time_hhmm(rt)?;
                }
                if mode == "weekly" {
                    if let Some(ref wd) = update.repeat_weekdays {
                        if wd.is_empty() || wd.iter().any(|&d| d > 6) {
                            anyhow::bail!("weekly repeat requires valid weekdays (0..=6)");
                        }
                    }
                }
            }
        }
        if let Some(repeat_interval_millis) = update.repeat_interval_millis {
            if matches!(
                explicit_repeat_mode.as_deref(),
                None | Some("") | Some("none") | Some("interval")
            ) {
                scheduled_input::validate_scheduled_input_repeat_interval(repeat_interval_millis)?;
            }
        }
        let normalized_text = match update.text {
            Some(raw) => {
                let normalized = normalize_scheduled_input_text(&raw);
                if normalized.trim().is_empty() {
                    anyhow::bail!("scheduled input text is empty");
                }
                if normalized.len() > super::MAX_TERMINAL_SCHEDULED_INPUT_BYTES {
                    anyhow::bail!("scheduled input text is too large");
                }
                Some(normalized)
            }
            None => None,
        };
        // If the caller wants to retarget the task, resolve the terminal name
        // for the new session so the stored task stays consistent.
        let resolved_name = match update.session_id.as_deref() {
            Some(new_session_id) => {
                let trimmed = new_session_id.trim();
                if trimmed.is_empty() {
                    anyhow::bail!("目标终端不能为空");
                }
                let state = crate::lock_or_recover!(self.state.read());
                let name = state
                    .sessions_by_id
                    .get(trimmed)
                    .map(|session| session.name.clone())
                    .ok_or_else(|| anyhow::anyhow!("terminal session not found"))?;
                Some((trimmed.to_string(), name))
            }
            None => None,
        };
        let info = {
            let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            if !tasks.contains_key(task_id) {
                anyhow::bail!("scheduled input task not found");
            }
            if !tasks[task_id].status.is_empty() {
                anyhow::bail!(
                    "only queued scheduled input can be edited; do not resend delivered text"
                );
            }
            let mut next_tasks = tasks.clone();
            let task = next_tasks
                .get_mut(task_id)
                .ok_or_else(|| anyhow::anyhow!("scheduled input task not found"))?;
            if let Some(due_at_millis) = update.due_at {
                task.due_at_millis = due_at_millis;
            }
            if let Some(text) = normalized_text {
                task.text = text;
            }
            if let Some(send_enter) = update.send_enter {
                task.send_enter = send_enter;
            }
            if let Some(task_type) = update.task_type {
                let trimmed = task_type.trim().to_string();
                if !trimmed.is_empty() {
                    task.task_type = trimmed;
                }
            }
            if let Some(label) = update.label {
                task.label = label.trim().to_string();
            }
            if let Some((session_id, terminal_name)) = resolved_name {
                task.session_id = session_id;
                task.terminal_name = terminal_name;
            }
            let has_repeat_update = update.repeat_mode.is_some()
                || update.repeat_interval_millis.is_some()
                || update.repeat_time.is_some()
                || update.repeat_weekdays.is_some();
            if has_repeat_update {
                let effective_mode = explicit_repeat_mode.clone().unwrap_or_else(|| {
                    if let Some(interval_ms) = update.repeat_interval_millis {
                        if interval_ms == 0 {
                            String::new()
                        } else {
                            "interval".to_string()
                        }
                    } else if !task.repeat_mode.is_empty() {
                        task.repeat_mode.clone()
                    } else if task.repeat_interval_millis > 0 {
                        "interval".to_string()
                    } else {
                        String::new()
                    }
                });
                let effective_interval = if let Some(ref mode) = explicit_repeat_mode {
                    match mode.as_str() {
                        "" | "none" => match update.repeat_interval_millis {
                            Some(v) if v > 0 => v,
                            _ => 0,
                        },
                        "interval" => update
                            .repeat_interval_millis
                            .unwrap_or(task.repeat_interval_millis),
                        _ => 0,
                    }
                } else {
                    update
                        .repeat_interval_millis
                        .unwrap_or(task.repeat_interval_millis)
                };
                let effective_time = update.repeat_time.as_deref().unwrap_or(&task.repeat_time);
                let effective_weekdays = update
                    .repeat_weekdays
                    .as_deref()
                    .unwrap_or(&task.repeat_weekdays);
                let normalized_repeat = scheduled_input::normalize_scheduled_input_repeat_spec(
                    &effective_mode,
                    effective_interval,
                    effective_time,
                    effective_weekdays,
                )?;
                task.repeat_interval_millis = normalized_repeat.repeat_interval_millis;
                task.repeat_mode = normalized_repeat.repeat_mode;
                task.repeat_time = normalized_repeat.repeat_time;
                task.repeat_weekdays = normalized_repeat.repeat_weekdays;
                if update.due_at.is_none()
                    && matches!(task.repeat_mode.as_str(), "daily" | "weekly")
                {
                    task.due_at_millis = scheduled_input::next_recurring_due_at_millis(
                        current_timestamp_millis(),
                        &task.repeat_mode,
                        0,
                        &task.repeat_time,
                        &task.repeat_weekdays,
                    )?;
                }
            }
            let info = scheduled_input_task_info(task);
            persist_terminal_scheduled_input_registry(
                &self.scheduled_input_file,
                &StoredTerminalScheduledInputRegistry {
                    tasks: next_tasks.values().cloned().collect(),
                },
            )?;
            *tasks = next_tasks;
            info
        };
        self.scheduled_input_notify.notify_one();
        Ok(info)
    }

    fn scheduled_input_avoid_window(&self) -> String {
        let Some(app_dir) = self.state_file.parent() else {
            return String::new();
        };
        match SettingsManager::load(app_dir) {
            Ok(settings) => settings.terminal_scheduled_input_avoid_window(),
            Err(error) => {
                warn!(
                    "load settings for scheduled input avoid window failed {}: {error}",
                    app_dir.display()
                );
                String::new()
            }
        }
    }

    fn spawn_scheduled_input_runner(&self) {
        // 生产环境（运行于 tokio 运行时内）正常 spawn；同步测试构造 manager 时没有运行时，
        // 此处静默跳过，避免 tokio::spawn 触发 panic（后台循环在没有事件循环时也无法运行）。
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move {
            manager.run_scheduled_input_loop().await;
        });
    }

    async fn run_scheduled_input_loop(self) {
        self.run_scheduled_input_loop_with_batch_sender(Arc::new(|manager, groups| {
            manager.fire_scheduled_input_task_groups(groups, &Self::scheduled_input_group_sender());
        }))
        .await;
    }

    fn scheduled_input_group_sender() -> TerminalScheduledInputGroupSender {
        Arc::new(|manager: &TerminalManager, group: &[TerminalScheduledInputTask]| {
            manager.fire_scheduled_input_task_group(group)
        })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn scheduled_input_one_sender() -> TerminalScheduledInputOneSender {
        Arc::new(|manager: &TerminalManager, task: &TerminalScheduledInputTask| {
            manager.fire_scheduled_input_task(task)
        })
    }

    pub(in crate::terminal) async fn run_scheduled_input_loop_with_batch_sender(
        self,
        send_batch: TerminalScheduledInputBatchSender,
    ) {
        loop {
            // Collection takes the task mutex and may persist rescheduling or
            // removal. Isolate the whole synchronous turn, not only delivery.
            let manager = self.clone();
            let send_batch = send_batch.clone();
            let next_due_at = match tokio::task::spawn_blocking(move || {
                let now = current_timestamp_millis();

                // Avoid-window gate: when a high-price avoidance time range is
                // configured, any task that becomes due while the current local
                // time falls inside that range is deferred to the end of the
                // range instead of being fired immediately. Tasks already past
                // their original due time are rescheduled; the loop will wake up
                // at the window boundary to fire them.
                let avoid_window = manager.scheduled_input_avoid_window();
                let defer_until =
                    if !avoid_window.is_empty() && now_within_active_window(&avoid_window) {
                        avoid_window_end_epoch_millis(&avoid_window)
                    } else {
                        None
                    };

                let (groups, next_due_at) = {
                    let mut tasks = crate::lock_or_recover!(manager.scheduled_input_tasks.lock());

                    // If we are inside the avoid window, reschedule tasks subject to avoid window
                    // that are due now (or overdue) to fire at the window end.
                    // Inter-terminal agent messages (task_type == "agent_message") are internal
                    // peer-to-peer coordination between active agents, NOT automated API continuations,
                    // and must never be deferred by the peak-price avoid window.
                    if let Some(end_millis) = defer_until {
                        let mut rescheduled = 0usize;
                        for task in tasks.values_mut() {
                            if task.status.is_empty()
                                && task.task_type != "agent_message"
                                && task.due_at_millis <= now
                            {
                                task.due_at_millis = end_millis;
                                rescheduled += 1;
                            }
                        }
                        if rescheduled > 0 {
                            manager.persist_scheduled_input_tasks_locked(&tasks);
                        }
                    }

                    let due_tasks = match claim_and_persist_due_scheduled_input_tasks(
                        &mut tasks,
                        now,
                        defer_until,
                        |snapshot| {
                            persist_terminal_scheduled_input_registry(
                                &manager.scheduled_input_file,
                                &StoredTerminalScheduledInputRegistry {
                                    tasks: snapshot.values().cloned().collect(),
                                },
                            )
                        },
                    ) {
                        Ok(due_tasks) => due_tasks,
                        Err(error) => {
                            warn!("cannot persist scheduled delivery claim: {error}");
                            return Some(now.saturating_add(1000));
                        }
                    };

                    let (groups, absorbed) =
                        scheduled_input::coalesce_mergeable_scheduled_inputs_at(
                            &mut tasks, due_tasks, now,
                        );
                    if absorbed > 0 {
                        let registry = StoredTerminalScheduledInputRegistry {
                            tasks: tasks.values().cloned().collect(),
                        };
                        if let Err(error) = persist_terminal_scheduled_input_registry(
                            &manager.scheduled_input_file,
                            &registry,
                        ) {
                            warn!("cannot persist scheduled delivery coalesce: {error}");
                        }
                    }

                    let next_due_at = tasks
                        .values()
                        .filter(|task| task.status.is_empty())
                        .map(|task| task.due_at_millis)
                        .min();
                    (groups, next_due_at)
                };

                if !groups.is_empty() {
                    send_batch(&manager, groups);
                }
                next_due_at
            })
            .await
            {
                Ok(next_due_at) => next_due_at,
                Err(error) => {
                    if error.is_panic() {
                        warn!("scheduled terminal input batch task panicked: {error}");
                    } else {
                        warn!("scheduled terminal input batch task cancelled: {error}");
                    }
                    Some(current_timestamp_millis().saturating_add(250))
                }
            };

            let sleep_ms = next_due_at
                .map(|due_at| {
                    due_at
                        .saturating_sub(current_timestamp_millis())
                        .clamp(250, 60_000)
                })
                .unwrap_or(60_000);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                _ = self.scheduled_input_notify.notified() => {}
            }
        }
    }

    pub(in crate::terminal) fn fire_scheduled_input_task_groups(
        &self,
        groups: Vec<Vec<TerminalScheduledInputTask>>,
        send_group: &TerminalScheduledInputGroupSender,
    ) {
        for group in &groups {
            if let Err(error) = send_group(self, group) {
                if let Some(anchor) = group.first() {
                    warn!(
                        "send scheduled terminal input group (anchor {}) to {} failed: {error}",
                        anchor.id, anchor.session_id
                    );
                }
            }
        }
    }

    /// Run every task in a due batch through the same injectable one-task
    /// sender. A failure is logged and does not prevent later tasks from being
    /// attempted; this mirrors the scheduler's "continue the batch" contract.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(in crate::terminal) fn fire_scheduled_input_task_batch(
        &self,
        tasks: Vec<TerminalScheduledInputTask>,
        send_one: &TerminalScheduledInputOneSender,
    ) {
        for task in &tasks {
            // Receipt evidence describes this task, not the current composer.
            // A missing rollout marker must not lease the terminal indefinitely.
            // The sender finishes its bounded submit attempt before the next task;
            // old pending/unknown bodies are never retried by this batch.
            if let Err(error) = send_one(self, task) {
                warn!(
                    "send scheduled terminal input {} to {} failed: {error}",
                    task.id, task.session_id
                );
            }
        }
    }

    pub(in crate::terminal) fn fire_scheduled_input_task_group(
        &self,
        group: &[TerminalScheduledInputTask],
    ) -> Result<()> {
        let anchor = match group.first() {
            Some(anchor) => anchor,
            None => return Ok(()),
        };
        let text = scheduled_input::compose_scheduled_delivery_body(group);
        let identity = ScheduledBodyIdentity::new(anchor, &text);
        let stage = std::cell::Cell::new("isolate");
        let send_lock = self.session_send_lock(&anchor.session_id);
        let send_guard = crate::lock_or_recover!(send_lock.lock());
        let io = ProductionScheduledIo {
            manager: self,
            _send_guard: &send_guard,
        };
        let outcome = run_scheduled_delivery(&io, anchor, &text, &identity, &stage);
        drop(io);
        drop(send_guard);
        let (status, error) = scheduled_outcome_to_status(&outcome);
        if matches!(outcome, ScheduledDeliveryOutcome::Status { .. })
            && scheduled_input::should_record_message_received_for_group(group)
        {
            self.record_session_message_received(&anchor.session_id, current_timestamp_millis());
        }
        if !matches!(outcome, ScheduledDeliveryOutcome::Status { .. }) {
            warn!(
                "scheduled input {} delivery ended without native receipt: status={} error={}",
                anchor.id, status, error
            );
        }
        {
            let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            for item in group {
                if let Some(stored) = tasks.get_mut(&item.id) {
                    stored.status = status.clone();
                    stored.last_error = error.clone();
                }
            }
            prune_completed_scheduled_input_tasks(&mut tasks);
            let registry = StoredTerminalScheduledInputRegistry {
                tasks: tasks.values().cloned().collect(),
            };
            persist_terminal_scheduled_input_registry(&self.scheduled_input_file, &registry)?;
        }
        Ok(())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    fn fire_scheduled_input_task(&self, task: &TerminalScheduledInputTask) -> Result<()> {
        self.fire_scheduled_input_task_group(std::slice::from_ref(task))
    }

    fn persist_scheduled_input_tasks_locked(
        &self,
        tasks: &HashMap<String, TerminalScheduledInputTask>,
    ) {
        let registry = StoredTerminalScheduledInputRegistry {
            tasks: tasks.values().cloned().collect(),
        };
        if let Err(error) =
            persist_terminal_scheduled_input_registry(&self.scheduled_input_file, &registry)
        {
            warn!(
                "persist terminal scheduled input registry failed {}: {error}",
                self.scheduled_input_file.display()
            );
        }
    }

    pub fn send_session_input(&self, session_id: &str, data: String) -> Result<()> {
        self.write_session_input_inner(session_id, data, true)
    }

    /// A visible Agent queue already owns submitted input. Missing rollout
    /// evidence is not permission to press Enter into the user's next draft.
    pub fn session_message_input_queued(&self, session_id: &str) -> Result<bool> {
        let snapshot = capture_tmux_visible_text_pane_snapshot(session_id)?;
        Ok(String::from_utf8_lossy(&snapshot)
            .lines()
            .any(error_detection::is_terminal_queued_input_line))
    }

    pub fn retry_session_message_enter(&self, session_id: &str) -> Result<bool> {
        let snapshot = capture_tmux_visible_text_pane_snapshot(session_id)?;
        submit_message_enter_unless_queued(&String::from_utf8_lossy(&snapshot), || {
            self.send_session_enter_key(session_id)
        })
    }

    /// Send a semantic Enter key, matching the terminal soft keyboard's
    /// shortcut. This is used as a recovery submission when a raw PTY CR was
    /// absorbed by an agent TUI as a newline.
    pub fn send_session_enter_key(&self, session_id: &str) -> Result<()> {
        let state = crate::lock_or_recover!(self.state.read());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }
        drop(state);

        #[cfg(not(windows))]
        {
            send_tmux_enter_key(session_id)?;
            self.record_session_input(session_id, "\r");
        }
        #[cfg(windows)]
        {
            self.write_session_input_inner(session_id, "\r".to_string(), true)?;
        }
        Ok(())
    }

    pub fn send_session_continue(&self, session_id: &str) -> Result<()> {
        // 冷却记账与 tmux 写入在同一会话 send_lock 内串行：同会话的并发
        // continue/compact 不会字节交错，也不会并发穿透冷却。map 锁只在
        // 克隆锁与记账的瞬间持有，绝不压过发送。
        let send_lock = self.session_send_lock(session_id);
        let _send_guard = crate::lock_or_recover!(send_lock.lock());
        self.send_terminal_command_with_enter(session_id, TERMINAL_CONTINUE_COMMAND)?;
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .auto_continue_last_sent_at = Some(current_timestamp_millis());
        Ok(())
    }

    pub(super) fn send_session_auto_continue(
        &self,
        session_id: &str,
        effective_interval_millis: u64,
    ) -> Result<TerminalAutoContinueSendOutcome> {
        if account_rotation::recovering(session_id) {
            return Ok(TerminalAutoContinueSendOutcome::NotEligible);
        }
        let interval_millis = effective_interval_millis.max(1);
        let now = current_timestamp_millis();
        let send_lock = self.session_send_lock(session_id);
        let _send_guard = crate::lock_or_recover!(send_lock.lock());
        let last_sent_at_millis = crate::lock_or_recover!(self.per_session_runtime.lock())
            .get(session_id)
            .and_then(|entry| entry.auto_continue_last_sent_at);
        if let Some(retry_at_millis) =
            auto_continue_retry_at_millis(last_sent_at_millis, interval_millis, now)
        {
            return Ok(TerminalAutoContinueSendOutcome::Cooldown {
                last_sent_at_millis: last_sent_at_millis.unwrap_or(now),
                retry_at_millis,
            });
        }
        self.send_terminal_command_with_enter(session_id, TERMINAL_CONTINUE_COMMAND)?;
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .auto_continue_last_sent_at = Some(current_timestamp_millis());
        Ok(TerminalAutoContinueSendOutcome::Sent)
    }

    pub(super) fn send_session_auto_continue_if_error(
        &self,
        session_id: &str,
        error_line_limit: u32,
        error_keywords: &[String],
        keyword_actions: &[TerminalErrorKeywordAction],
        auto_continue_time_patterns: &[String],
        respect_manual_interrupt: bool,
        interval_seconds: u32,
        scheduled_reset: bool,
    ) -> Result<TerminalAutoContinueSendOutcome> {
        let Some(error_match) = terminal_error_keyword_match(
            session_id,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            respect_manual_interrupt,
        ) else {
            return Ok(TerminalAutoContinueSendOutcome::NotEligible);
        };
        if error_match.input_queued
            || (!scheduled_reset && account_rotation::exhaustion_keyword(&error_match.keyword))
            || account_rotation::recovering(session_id)
        {
            return Ok(TerminalAutoContinueSendOutcome::NotEligible);
        }
        // Look up the configured action for the matched keyword. Keywords
        // without an explicit rule default to "continue".
        let action = if terminal_error_keyword_is_payload_too_large(&error_match.keyword) {
            settings_core::TERMINAL_ERROR_KEYWORD_ACTION_COMPACT_THEN_CONTINUE.to_string()
        } else {
            resolve_terminal_error_keyword_action(&error_match.keyword, keyword_actions)
        };
        match action.as_str() {
            "compact_then_continue" => {
                // A previous retry for this error may already have submitted
                // "继续". The terminal remains busy while that turn runs;
                // sending /compact again at this point is rejected by Codex
                // ("compact is disabled while a task is in progress"). Wait
                // for the next distinct error signature instead of issuing
                // two competing recovery commands.
                if error_match.continue_sent {
                    return Ok(TerminalAutoContinueSendOutcome::NotEligible);
                }
                let effective_interval_millis = u64::from(interval_seconds.max(1)) * 1000;
                self.send_session_auto_compact(
                    session_id,
                    &error_match.signature,
                    effective_interval_millis,
                )
            }
            "mark_only" => Ok(TerminalAutoContinueSendOutcome::NotEligible),
            _ => {
                let effective_interval_millis = u64::from(interval_seconds.max(1)) * 1000;
                self.send_session_auto_continue(session_id, effective_interval_millis)
            }
        }
    }

    pub(super) fn glm_quota_auto_continue_requires_preflight(
        &self,
        session_id: &str,
        error_line_limit: u32,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
        respect_manual_interrupt: bool,
    ) -> bool {
        let Some(error_match) = terminal_error_keyword_match(
            session_id,
            error_line_limit,
            error_keywords,
            auto_continue_time_patterns,
            respect_manual_interrupt,
        ) else {
            return false;
        };
        if error_match.input_queued {
            return false;
        }
        let persisted_base_url = {
            let state = crate::lock_or_recover!(self.state.read());
            state
                .sessions_by_id
                .get(session_id)
                .map(|session| session.codex_api_base_url.clone())
                .unwrap_or_default()
        };
        let live_preset_id = TerminalAgentDetector::new().api_preset_id(session_id);
        let live_api_base_url = live_preset_id.and_then(|preset_id| {
            self.api_preset_snapshot.read().ok().and_then(|presets| {
                presets
                    .iter()
                    .find(|preset| preset.id == preset_id)
                    .map(|preset| preset.base_url.clone())
            })
        });
        let Ok(output) = capture_tmux_recent_pane_snapshot(session_id) else {
            return false;
        };
        let output = String::from_utf8_lossy(&output);
        let quota_error = terminal_error_keyword_is_quota_like(&error_match.keyword)
            || terminal_recent_output_has_quota_error(&output, error_line_limit);
        let glm_session = terminal_quota_preflight_uses_zhipu_provider(
            &persisted_base_url,
            live_api_base_url.as_deref(),
            &output,
        );
        quota_error && glm_session
    }

    pub fn send_session_message(
        &self,
        target: &str,
        path: Option<&Path>,
        data: String,
        submit_enters: u8,
        bracketed_paste: bool,
        require_active_agent: bool,
    ) -> Result<(String, String, bool, String)> {
        self.wait_for_initial_restore(Duration::from_secs(10));
        let target = target.trim();
        if target.is_empty() {
            anyhow::bail!("terminal target is empty");
        }

        let (session_id, session_name) = self.resolve_session_target(target, path)?;
        let renamed_target = target != session_name && target != session_id;
        if require_active_agent {
            self.ensure_message_target_active(&session_id)?;
        }

        if submit_enters == 1 && terminal_continue_command_text(&data) {
            self.send_session_continue(&session_id)?;
            return Ok((session_id, session_name.clone(), renamed_target, session_name));
        }

        let delivered = {
            let send_lock = self.session_send_lock(&session_id);
            let _send_guard = crate::lock_or_recover!(send_lock.lock());
            if require_active_agent {
                self.ensure_message_target_active(&session_id)?;
            }

            // 用户可能在同一个输入框里停着未提交草稿：先取出草稿再投递，避免正文
            // 与草稿拼成一条并随这次 Enter 一起提交。
            let draft_stash = if !data.is_empty() && submit_enters > 0 {
                self.isolate_session_composer_draft(&session_id)
            } else {
                None
            };
            let delivered = (|| -> Result<()> {
                if !data.is_empty() {
                    let body = prepare_terminal_message_body(&data, bracketed_paste);
                    self.send_session_input_direct_or_backend(&session_id, body)?;
                }
                if submit_enters > 0 {
                    thread::sleep(terminal_message_paste_settle_delay(&data, bracketed_paste));
                }
                for index in 0..submit_enters {
                    if require_active_agent {
                        self.ensure_message_target_active(&session_id)?;
                    }
                    // Submit through the same semantic key path as the soft keyboard.
                    // A raw PTY CR can be absorbed by raw-mode TUIs as a composer newline.
                    self.send_session_enter_key(&session_id)?;
                    if index + 1 < submit_enters {
                        thread::sleep(Duration::from_millis(120));
                    }
                }
                Ok(())
            })();
            if let Some(stash) = draft_stash.as_ref() {
                self.restore_session_composer_draft(stash);
            } else if delivered.is_ok() && !data.is_empty() && submit_enters > 0 {
                self.wait_for_session_composer_submit_settle(&session_id);
            }
            delivered
        };
        delivered?;
        if scheduled_input::should_record_direct_session_message(&data, submit_enters) {
            self.record_session_message_received(&session_id, current_timestamp_millis());
        }
        self.persist_workspace_restores(&[session_id.clone()]);
        Ok((session_id, session_name.clone(), renamed_target, session_name))
    }

    /// 目标终端当前是否跑着可识别输入框样式的 Agent TUI。
    fn session_composer_agent(&self, session_id: &str) -> Option<ComposerAgent> {
        ComposerAgent::from_activity(&TerminalAgentDetector::new().detect(session_id))
    }

    pub fn session_message_uses_single_submission(&self, _session_id: &str) -> bool {
        true
    }

    fn scan_session_composer(
        &self,
        session_id: &str,
        agent: ComposerAgent,
    ) -> Result<ComposerScan> {
        let snapshot = capture_tmux_visible_styled_pane_snapshot(session_id)?;
        Ok(composer_draft::scan_composer_draft(agent, &String::from_utf8_lossy(&snapshot)))
    }

    /// 尝试清空输入框草稿，返回输入框是否回读为空。
    ///
    /// 读写以闭包注入，便于在不依赖真实 tmux 的情况下回归清空失败场景。
    fn try_clear_composer_draft(
        line_count: usize,
        mut write_clear: impl FnMut(&str) -> Result<()>,
        mut scan: impl FnMut() -> Result<ComposerScan>,
    ) -> Result<bool> {
        let clear = composer_clear_keystrokes(line_count);
        for _ in 0..COMPOSER_DRAFT_CLEAR_ATTEMPTS {
            write_clear(&clear)?;
            thread::sleep(COMPOSER_DRAFT_CLEAR_SETTLE);
            if scan()? == ComposerScan::Empty {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// 尽力隔离草稿；失败仅影响草稿恢复，不影响调用方首次投递。
    fn isolate_session_composer_draft_strict(
        &self,
        session_id: &str,
    ) -> Result<ComposerDraftIsolation> {
        let Some(agent) = self.session_composer_agent(session_id) else {
            return Ok(ComposerDraftIsolation::Unrecognized);
        };
        let lines = match self.scan_session_composer(session_id, agent)? {
            ComposerScan::Draft(lines) => lines,
            ComposerScan::Empty => return Ok(ComposerDraftIsolation::Clear),
            ComposerScan::Unrecognized => return Ok(ComposerDraftIsolation::Unrecognized),
        };

        // Archive before any destructive keys, including partial clear failures.
        self.park_composer_draft(session_id, &lines)?;
        let cleared = Self::try_clear_composer_draft(
            lines.len(),
            |clear| self.write_session_input_inner(session_id, clear.to_string(), false),
            || self.scan_session_composer(session_id, agent),
        )?;
        if cleared {
            return Ok(ComposerDraftIsolation::Stashed(ComposerDraftStash {
                session_id: session_id.to_string(),
                agent,
                lines,
            }));
        }

        Ok(ComposerDraftIsolation::ClearFailed)
    }

    /// 把用户未提交的输入框草稿取出来并清空输入框。
    ///
    /// 草稿提取、存档、清空或回读失败只记诊断，调用方继续写正文和首次 Enter。
    fn isolate_session_composer_draft(&self, session_id: &str) -> Option<ComposerDraftStash> {
        best_effort_composer_draft(|| self.isolate_session_composer_draft_strict(session_id))
    }

    /// 正文提交后再把草稿放回输入框；只在不带回车的前提下写入。
    ///
    /// 还原前置条件是输入框真的空了，否则草稿会和还没被接受的正文拼在一起。
    /// 超时未满足时同样转入 tmux 粘贴缓冲区，由用户手工恢复。
    fn restore_session_composer_draft(&self, stash: &ComposerDraftStash) -> bool {
        let deadline = Instant::now() + COMPOSER_DRAFT_RESTORE_TIMEOUT;
        loop {
            match self.scan_session_composer(&stash.session_id, stash.agent) {
                Ok(ComposerScan::Empty) => {
                    let body = prepare_terminal_message_body(&stash.lines.join("\n"), true);
                    match self.write_session_input_inner(&stash.session_id, body, false) {
                        Ok(()) => return true,
                        Err(error) => {
                            warn!(
                                "restore composer draft for {} failed: {error}",
                                stash.session_id
                            );
                            break;
                        }
                    }
                }
                Ok(_) => {}
                Err(error) => {
                    warn!(
                        "scan composer before restoring draft for {} failed: {error}",
                        stash.session_id
                    );
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(COMPOSER_DRAFT_RESTORE_POLL);
        }
        if let Err(error) = self.park_composer_draft(&stash.session_id, &stash.lines) {
            warn!("park composer draft for {} failed: {error}", stash.session_id);
        }
        false
    }

    /// Wait briefly after submitting a message or slash command until the TUI
    /// finishes consuming Enter and clears the composer before releasing
    /// `session_send_lock`, preventing the next concurrent sender from mistaking
    /// the just-submitted body for an unsubmitted user draft.
    fn wait_for_session_composer_submit_settle(&self, session_id: &str) {
        let Some(agent) = self.session_composer_agent(session_id) else {
            return;
        };
        Self::wait_for_composer_submit_settle(
            COMPOSER_DRAFT_RESTORE_TIMEOUT,
            COMPOSER_DRAFT_RESTORE_POLL,
            || self.scan_session_composer(session_id, agent),
            thread::sleep,
        );
    }

    fn wait_for_composer_submit_settle(
        timeout: Duration,
        poll_interval: Duration,
        mut scan: impl FnMut() -> Result<ComposerScan>,
        mut sleep: impl FnMut(Duration),
    ) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            match scan() {
                Ok(ComposerScan::Empty) => return true,
                Ok(ComposerScan::Unrecognized) | Err(_) => return false,
                Ok(ComposerScan::Draft(_)) => {}
            }
            if Instant::now() >= deadline {
                return false;
            }
            sleep(poll_interval);
        }
    }

    /// 兼容互动消息路径的 tmux 恢复缓冲区写入；不再吞掉保存失败。
    /// 定时投递的破坏性清空前存档走 ScheduledDeliveryIo::save_draft，
    /// 其错误会转成可见的 blocked/unknown，不经由此函数。
    fn park_composer_draft(&self, session_id: &str, lines: &[String]) -> Result<()> {
        send_tmux_buffer(session_id, COMPOSER_DRAFT_RECOVERY_BUFFER, &lines.join("\n"))
    }

    fn terminal_message_delivery_digest(data: &str) -> String {
        hex::encode(Sha256::digest(data.as_bytes()))
    }

    pub fn terminal_message_delivery_status(
        &self,
        session_id: &str,
        delivery_id: &str,
        data: &str,
    ) -> Result<&'static str> {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return Ok("unknown");
        }
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or(0);
        let active_state = {
            let ledger = crate::lock_or_recover!(self.terminal_message_ledger.lock());
            // 账本损坏或上次落盘失败时不能假装 unknown——那会让调用方重发
            // 正文。健康检查先于一切记录判断，data 为空也一样。
            ledger.ensure_healthy()?;
            if !data.is_empty() {
                ledger.ensure_no_conflict(
                    session_id,
                    delivery_id,
                    &Self::terminal_message_delivery_digest(data),
                )?;
            }
            ledger
                .is_active(session_id, delivery_id, now)
                .then(|| ledger.record(session_id, delivery_id).map(|record| record.state))
                .flatten()
        };
        if let Some(state) = active_state {
            if state == DeliveryState::Submitted && !self.session_agent_rollout_verifiable(session_id)
            {
                return Ok("submitted_unverifiable");
            }
            return Ok("in_flight");
        }
        let confirmed = self
            .session_agent_rollout_history(session_id)
            .ok()
            .flatten()
            .is_some_and(|entries| terminal_message_delivery_count(&entries, delivery_id) > 0);
        if confirmed {
            crate::lock_or_recover!(self.terminal_message_ledger.lock())
                .mark_confirmed(session_id, delivery_id);
            return Ok("confirmed");
        }
        // 先取出记录状态再释放账本锁，避免持锁再进 rollout 读取路径。
        let record_state = crate::lock_or_recover!(self.terminal_message_ledger.lock())
            .record(session_id, delivery_id)
            .map(|record| record.state);
        match record_state {
            Some(DeliveryState::Confirmed) => Ok("confirmed"),
            // 终端 agent 没有 rollout 证据面时投递永远无法被 rollout 确认；
            // 正文已注入的记录上报 submitted_unverifiable，避免调用方无限重试。
            Some(_) if !self.session_agent_rollout_verifiable(session_id) => {
                Ok("submitted_unverifiable")
            }
            Some(_) => Ok("pending"),
            None => Ok("unknown"),
        }
    }

    pub fn claim_terminal_message_delivery(
        &self,
        session_id: &str,
        delivery_id: &str,
        data: &str,
    ) -> Result<bool> {
        let rollout_confirmed = self
            .session_agent_rollout_history(session_id)
            .ok()
            .flatten()
            .is_some_and(|entries| terminal_message_delivery_count(&entries, delivery_id) > 0);
        self.claim_terminal_message_delivery_with_baseline_confirmed(
            session_id,
            delivery_id,
            data,
            rollout_confirmed,
        )
    }

    pub fn claim_terminal_message_delivery_with_baseline_confirmed(
        &self,
        session_id: &str,
        delivery_id: &str,
        data: &str,
        rollout_confirmed: bool,
    ) -> Result<bool> {
        self.wait_for_initial_restore(Duration::from_secs(10));
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return Ok(true);
        }

        let expected = Self::terminal_message_delivery_digest(data);

        {
            let mut ledger = crate::lock_or_recover!(self.terminal_message_ledger.lock());
            // 准入健康门（含一次落盘重试）先于冲突检查：persist_error 若只走
            // ensure_healthy 会在到达 try_claim 的重试点之前永久挡死认领。
            ledger.ensure_healthy_for_admission()?;
            ledger.ensure_no_conflict(session_id, delivery_id, &expected)?;
        }

        if rollout_confirmed {
            crate::lock_or_recover!(self.terminal_message_ledger.lock()).upsert_confirmed(
                session_id,
                delivery_id,
                expected,
            )?;
            return Ok(false);
        }

        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|value| value.as_secs())
            .unwrap_or(0);
        crate::lock_or_recover!(self.terminal_message_ledger.lock()).try_claim(
            session_id,
            delivery_id,
            expected,
            now,
        )
    }

    /// 投递失败时不再移除记录：调用点均为发送失败路径，正文是否到达终端
    /// 不确定，删除记录会让同一 delivery_id 被自动重发。改为标记 Failed。
    pub fn release_terminal_message_delivery(&self, session_id: &str, delivery_id: &str) {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock()).mark_failed(
            session_id.trim(),
            delivery_id,
            "message send failed; delivery outcome is uncertain",
        );
    }

    /// 投递账本的只读快照，供投递状态查询接口返回可观察状态。
    pub fn terminal_message_delivery_record(
        &self,
        session_id: &str,
        delivery_id: &str,
    ) -> Option<DeliveryRecord> {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return None;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock()).record(session_id, delivery_id)
    }

    /// 正文已写入终端。delivery_id 为空或账本中无记录时空操作。
    pub fn mark_terminal_message_injected(&self, session_id: &str, delivery_id: &str) {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock())
            .mark_injected(session_id, delivery_id);
    }

    /// 记录 Enter 提交尝试总数并把状态推进到 Submitted。
    pub fn record_terminal_message_submit_attempt(
        &self,
        session_id: &str,
        delivery_id: &str,
        attempts: u32,
    ) {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock()).record_submit_attempt(
            session_id,
            delivery_id,
            attempts,
        );
    }

    pub fn mark_terminal_message_confirmed(&self, session_id: &str, delivery_id: &str) {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock())
            .mark_confirmed(session_id, delivery_id);
    }

    pub fn mark_terminal_message_unconfirmed(&self, session_id: &str, delivery_id: &str) {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock())
            .mark_unconfirmed(session_id, delivery_id);
    }

    pub fn mark_terminal_message_failed(&self, session_id: &str, delivery_id: &str, error: &str) {
        let delivery_id = delivery_id.trim();
        if delivery_id.is_empty() {
            return;
        }
        crate::lock_or_recover!(self.terminal_message_ledger.lock()).mark_failed(
            session_id,
            delivery_id,
            error,
        );
    }

    pub fn ensure_session_agent_active(&self, session_id: &str) -> Result<()> {
        self.ensure_message_terminal_live(session_id)?;
        if !TerminalAgentDetector::new().detect(session_id).is_active() {
            anyhow::bail!("agent process is not active");
        }
        Ok(())
    }

    fn ensure_message_target_active(&self, session_id: &str) -> Result<()> {
        if !self.session_message_uses_single_submission(session_id) {
            self.ensure_session_agent_active(session_id)
        } else {
            // Unknown/native TUIs need only a live terminal, not a provider allowlist.
            self.ensure_message_terminal_live(session_id)
        }
    }

    fn ensure_message_terminal_live(&self, session_id: &str) -> Result<()> {
        self.wait_for_initial_restore(Duration::from_secs(10));
        let state = crate::lock_or_recover!(self.state.read());
        let terminal_is_live = state
            .live_sessions
            .get(session_id)
            .is_some_and(|session| session.is_alive());
        if !terminal_is_live {
            anyhow::bail!("terminal session is not active");
        }
        drop(state);

        Ok(())
    }

    pub fn send_session_toast(
        &self,
        target: &str,
        path: Option<&Path>,
        message: String,
        tone: &str,
    ) -> Result<(String, String)> {
        let target = target.trim();
        if target.is_empty() {
            anyhow::bail!("terminal target is empty");
        }

        let (session_id, session_name) = self.resolve_session_target(target, path)?;
        let normalized_tone = match tone {
            "ok" | "warn" | "muted" => tone,
            _ => "info",
        };
        let _ = self.event_sender.send(TerminalManagerEvent::Toast {
            session_id: session_id.clone(),
            message,
            tone: normalized_tone.to_string(),
        });
        Ok((session_id, session_name))
    }

    /// Broadcast a toast to every connected webClx UI by emitting it with an
    /// empty `session_id`. The frontend shows such toasts regardless of the
    /// currently active session (`!message.session_id`), so this is the global
    /// notification path used when a backend event (e.g. an upstream-proxy
    /// request) has no associated terminal session to target.
    pub fn broadcast_toast(&self, message: impl Into<String>, tone: &str) {
        let normalized_tone = match tone {
            "ok" | "warn" | "muted" => tone,
            _ => "info",
        };
        let _ = self.event_sender.send(TerminalManagerEvent::Toast {
            session_id: String::new(),
            message: message.into(),
            tone: normalized_tone.to_string(),
        });
    }

    pub fn resolve_session_target(
        &self,
        target: &str,
        path: Option<&Path>,
    ) -> Result<(String, String)> {
        let state = crate::lock_or_recover!(self.state.read());
        let direct = state
            .sessions_by_id
            .get(target)
            .filter(|session| path.is_none_or(|path| session.path == path))
            .map(|session| (session.id.clone(), session.name.clone()));
        if let Some(match_by_id) = direct {
            return Ok(match_by_id);
        }

        let matches = state
            .sessions_by_id
            .values()
            .filter(|session| session.name == target)
            .filter(|session| path.is_none_or(|path| session.path == path))
            .map(|session| (session.id.clone(), session.name.clone()))
            .collect::<Vec<_>>();

        if matches.is_empty() {
            if let Some(session_id) = state.previous_terminal_names.get(target).cloned() {
                if let Some(session) = state.sessions_by_id.get(&session_id) {
                    if path.is_none_or(|path| session.path == path) {
                        return Ok((session.id.clone(), session.name.clone()));
                    }
                }
            }
        }

        match matches.as_slice() {
            [single] => Ok(single.clone()),
            [] => anyhow::bail!("terminal session not found"),
            _ => anyhow::bail!("terminal name `{target}` is ambiguous; pass session_id or path"),
        }
    }

    pub fn session_user_name(&self, session_id: &str) -> Result<String> {
        let state = crate::lock_or_recover!(self.state.read());
        state
            .sessions_by_id
            .get(session_id)
            .map(|session| session.user_name.clone())
            .with_context(|| format!("终端会话 `{session_id}` 不存在"))
    }

    fn fallback_user_profile(&self) -> runtime_paths::UserProfile {
        runtime_paths::resolve_current_user_profile().unwrap_or_else(|| {
            runtime_paths::resolve_user_profile(&default_terminal_user_name())
                .expect("default terminal user should resolve")
        })
    }

    fn send_session_input_direct_or_backend(&self, session_id: &str, data: String) -> Result<()> {
        self.write_session_input_inner(session_id, data, true)
    }

    fn send_terminal_command_with_enter(&self, session_id: &str, command: &str) -> Result<()> {
        self.send_session_input_direct_or_backend(session_id, command.to_string())?;
        thread::sleep(Duration::from_millis(TERMINAL_COMMAND_ENTER_DELAY_MS));
        self.send_session_input_direct_or_backend(session_id, "\r".to_string())
    }

    /// Sends a slash command (e.g. `/compact`) to a terminal, mirroring the
    /// frontend `sendSlashCommand` soft-keyboard path: type the command, wait
    /// for Codex to register it, press Enter, wait for the confirmation dialog,
    /// then press Enter again to confirm. A plain `command + Enter` would leave
    /// Codex's slash-menu dialog open without executing.
    #[allow(dead_code)]
    pub fn send_terminal_slash_command(&self, session_id: &str, command: &str) -> Result<()> {
        self.ensure_session_compact_allowed(session_id, command)?;
        self.send_terminal_slash_command_with_delay(
            session_id,
            command,
            TERMINAL_SLASH_COMMAND_ENTER_DELAY_MS,
        )
    }

    pub fn send_terminal_slash_command_with_delay(
        &self,
        session_id: &str,
        command: &str,
        enter_delay_ms: u64,
    ) -> Result<()> {
        self.ensure_session_compact_allowed(session_id, command)?;
        let send_lock = self.session_send_lock(session_id);
        let _send_guard = crate::lock_or_recover!(send_lock.lock());
        self.send_terminal_slash_command_with_delay_locked(session_id, command, enter_delay_ms)
    }

    fn send_terminal_slash_command_with_delay_locked(
        &self,
        session_id: &str,
        command: &str,
        enter_delay_ms: u64,
    ) -> Result<()> {
        self.ensure_session_compact_allowed(session_id, command)?;
        let draft_stash = self.isolate_session_composer_draft(session_id);
        let delivered = (|| -> Result<()> {
            self.send_session_input_direct_or_backend(session_id, command.to_string())?;
            let delay_ms = enter_delay_ms.max(TERMINAL_SLASH_COMMAND_ENTER_DELAY_MS);
            thread::sleep(Duration::from_millis(delay_ms));
            self.send_session_enter_key_or_direct(session_id)?;
            thread::sleep(Duration::from_millis(TERMINAL_SLASH_COMMAND_CONFIRM_DELAY_MS));
            self.send_session_enter_key_or_direct(session_id)
        })();
        if let Some(stash) = draft_stash.as_ref() {
            self.restore_session_composer_draft(stash);
        } else if delivered.is_ok() {
            self.wait_for_session_composer_submit_settle(session_id);
        }
        delivered?;
        Ok(())
    }

    fn send_session_enter_key_or_direct(&self, session_id: &str) -> Result<()> {
        if self.send_session_enter_key(session_id).is_ok() {
            Ok(())
        } else {
            self.send_session_input_direct_or_backend(session_id, "\r".to_string())
        }
    }

    /// Compact is itself the recovery action for context exhaustion. It uses
    /// the same per-session cooldown as automatic continue so the scanner and
    /// browser cannot repeatedly inject `/compact` while compaction is running.
    fn send_session_auto_compact(
        &self,
        session_id: &str,
        error_signature: &str,
        effective_interval_millis: u64,
    ) -> Result<TerminalAutoContinueSendOutcome> {
        let activity = TerminalAgentDetector::new().detect(session_id);
        if terminal_compact_command_blocked_agent(TERMINAL_COMPACT_COMMAND, &activity).is_some() {
            return Ok(TerminalAutoContinueSendOutcome::NotEligible);
        }

        if self.error_matches_previous_compact(session_id, error_signature) {
            return Ok(TerminalAutoContinueSendOutcome::NotEligible);
        }
        let interval_millis = effective_interval_millis.max(1);
        let now = current_timestamp_millis();
        let send_lock = self.session_send_lock(session_id);
        let _send_guard = crate::lock_or_recover!(send_lock.lock());
        let last_sent_at_millis = crate::lock_or_recover!(self.per_session_runtime.lock())
            .get(session_id)
            .and_then(|entry| entry.auto_continue_last_sent_at);
        if let Some(retry_at_millis) =
            auto_continue_retry_at_millis(last_sent_at_millis, interval_millis, now)
        {
            return Ok(TerminalAutoContinueSendOutcome::Cooldown {
                last_sent_at_millis: last_sent_at_millis.unwrap_or(now),
                retry_at_millis,
            });
        }
        self.send_terminal_slash_command_with_delay_locked(
            session_id,
            TERMINAL_COMPACT_COMMAND,
            TERMINAL_SLASH_COMMAND_ENTER_DELAY_MS,
        )?;
        // 发送成功后冷却时间戳与 compact 标记在同一临界区记账。
        let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
        let entry = runtime.entry(session_id.to_string()).or_default();
        entry.auto_continue_last_sent_at = Some(current_timestamp_millis());
        entry.auto_compact_signature = Some(error_signature.to_string());
        Ok(TerminalAutoContinueSendOutcome::CompactSent)
    }

    fn error_matches_previous_compact(&self, session_id: &str, error_signature: &str) -> bool {
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .get(session_id)
            .is_some_and(|entry| entry.auto_compact_signature.as_deref() == Some(error_signature))
    }

    /// Sends input to a terminal without recording it to the per-session
    /// input history (the "本终端对话历史" panel).
    ///
    /// Used for webClx-auto-typed commands — initial session launch,
    /// quick-start, `reload_claude`, resume-command injection — which
    /// must type the line into the pane (so the agent actually starts)
    /// but should not clutter the user's history view.
    pub fn send_session_input_silent(&self, session_id: &str, data: String) -> Result<()> {
        self.ensure_session_compact_allowed(session_id, &data)?;
        self.write_session_input_inner(session_id, data, false)
    }

    fn ensure_session_compact_allowed(&self, session_id: &str, command: &str) -> Result<()> {
        if command.split_whitespace().next() != Some(TERMINAL_COMPACT_COMMAND) {
            return Ok(());
        }
        let activity = TerminalAgentDetector::new().detect(session_id);
        if let Some(agent) = terminal_compact_command_blocked_agent(command, &activity) {
            anyhow::bail!("{agent} 终端禁止由 webClx 发送 /compact。");
        }
        Ok(())
    }

    /// Persist the API preset selected by a webClx-generated launch.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn update_session_api_preset(
        &self,
        session_id: &str,
        preset_name: String,
        base_url: String,
    ) -> Result<()> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            anyhow::bail!("终端会话不能为空");
        }

        let mut state = crate::lock_or_recover!(self.state.write());
        let session = state
            .sessions_by_id
            .get_mut(session_id)
            .with_context(|| "终端会话不存在")?;
        let changed =
            session.codex_api_preset_name != preset_name || session.codex_api_base_url != base_url;
        if !changed {
            return Ok(());
        }
        session.codex_api_preset_name = preset_name;
        session.codex_api_base_url = base_url;
        drop(state);
        self.persist_state();
        self.notify_session_list_changed("updated", session_id.to_string());
        Ok(())
    }

    /// Refresh the session's displayed provider from Codex itself instead of
    /// trusting the API preset that was active when the terminal was created.
    pub fn extract_codex_preset_from_status(
        &self,
        session_id: &str,
    ) -> Result<TerminalPresetExtractionResponse> {
        let session_id = session_id.trim();
        if session_id.is_empty() {
            anyhow::bail!("终端会话不能为空");
        }

        {
            let state = crate::lock_or_recover!(self.state.read());
            if !state.sessions_by_id.contains_key(session_id) {
                anyhow::bail!("终端会话不存在");
            }
        }

        let before = capture_tmux_recent_pane_snapshot(session_id).unwrap_or_default();
        let before_provider_count = codex_model_provider_line_count(&before);
        let before_fingerprint = (!before.is_empty()).then(|| terminal_output_fingerprint(&before));
        let before_observation = {
            let state = crate::lock_or_recover!(self.state.read());
            state.output_observations.get(session_id).cloned()
        };

        let extraction_result = (|| {
            // Keep this system probe out of the terminal's user input history.
            self.send_session_input_silent(session_id, "/status".to_string())?;
            thread::sleep(Duration::from_millis(TERMINAL_COMMAND_ENTER_DELAY_MS));
            self.send_session_input_silent(session_id, "\r".to_string())?;

            let started = Instant::now();
            while started.elapsed() < TERMINAL_PRESET_STATUS_TIMEOUT {
                if let Ok(snapshot) = capture_tmux_recent_pane_snapshot(session_id) {
                    let output_changed = snapshot != before;
                    let provider_count = codex_model_provider_line_count(&snapshot);
                    if (output_changed || provider_count > before_provider_count)
                        && let Some(provider) = parse_codex_model_provider(&snapshot)
                    {
                        return self.persist_codex_preset_from_provider(session_id, provider);
                    }
                }
                thread::sleep(TERMINAL_PRESET_STATUS_POLL);
            }

            anyhow::bail!("未在 /status 输出中读取到 Model provider");
        })();

        let after_fingerprint = capture_tmux_recent_pane_snapshot(session_id)
            .ok()
            .filter(|snapshot| !snapshot.is_empty())
            .map(|snapshot| terminal_output_fingerprint(&snapshot))
            .or(before_fingerprint);
        self.restore_activity_after_system_probe(
            session_id,
            before_observation.as_ref(),
            after_fingerprint,
        );
        extraction_result
    }

    /// System probes such as `/status` intentionally do not change the user's
    /// activity state. Rebase the pane fingerprint to the post-probe output
    /// while restoring the timestamps that determine viewed/completed labels.
    fn restore_activity_after_system_probe(
        &self,
        session_id: &str,
        before: Option<&TerminalOutputObservation>,
        after_fingerprint: Option<u64>,
    ) {
        let mut state = crate::lock_or_recover!(self.state.write());
        restore_system_probe_output_observation_locked(
            &mut state,
            session_id,
            before,
            after_fingerprint,
            TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst),
        );
        drop(state);
        self.persist_state();
    }

    fn persist_codex_preset_from_provider(
        &self,
        session_id: &str,
        provider: String,
    ) -> Result<TerminalPresetExtractionResponse> {
        let (preset_name, base_url) = split_codex_model_provider(&provider);
        if preset_name.is_empty() {
            anyhow::bail!("Model provider 为空");
        }

        let mut state = crate::lock_or_recover!(self.state.write());
        let session = state
            .sessions_by_id
            .get_mut(session_id)
            .with_context(|| "终端会话不存在")?;
        let changed =
            session.codex_api_preset_name != preset_name || session.codex_api_base_url != base_url;
        session.codex_api_preset_name = preset_name.clone();
        session.codex_api_base_url = base_url.clone();
        if changed {
            drop(state);
            self.persist_state();
        }

        Ok(TerminalPresetExtractionResponse {
            session_id: session_id.to_string(),
            preset_name,
            base_url,
            provider,
        })
    }

    fn write_session_input_inner(
        &self,
        session_id: &str,
        data: String,
        record_history: bool,
    ) -> Result<()> {
        self.wait_for_initial_restore(Duration::from_secs(10));
        let state = crate::lock_or_recover!(self.state.read());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }

        if let Some(session) = state.live_sessions.get(session_id) {
            let writer = session.writer.clone();
            drop(state);
            {
                let mut writer = crate::lock_or_recover!(writer.lock());
                super::input_pacing::write_input_paced(writer.as_mut(), &data)?;
            }
            if record_history {
                self.record_session_input(session_id, &data);
            }
            return Ok(());
        }

        send_backend_input(&state, session_id, &data)?;
        drop(state);
        if record_history {
            self.record_session_input(session_id, &data);
        }
        Ok(())
    }

    pub fn session_input_history(
        &self,
        session_id: &str,
    ) -> Result<Vec<TerminalInputHistoryEntry>> {
        let (
            cleared_at,
            terminal_messages_cleared_at,
            compile_notifications_cleared_at,
            mut keystroke_entries,
        ) = {
            let state = crate::lock_or_recover!(self.state.read());
            if !state.sessions_by_id.contains_key(session_id) {
                anyhow::bail!("terminal session not found");
            }
            let keystroke_entries = state
                .input_histories
                .get(session_id)
                .map(|history| history.entries.clone())
                .unwrap_or_default();
            (
                state.input_history_cleared_at.get(session_id).copied(),
                state.terminal_messages_cleared_at.get(session_id).copied(),
                state
                    .compile_notifications_cleared_at
                    .get(session_id)
                    .copied(),
                keystroke_entries,
            )
        };

        let filter_terminal_messages = |entries: &mut Vec<TerminalInputHistoryEntry>| {
            if let Some(msg_cleared_at) = terminal_messages_cleared_at {
                entries.retain(|entry| {
                    if is_terminal_inter_agent_message(&entry.text) {
                        entry.created_at > msg_cleared_at
                    } else {
                        true
                    }
                });
            }
        };

        let filter_compile_notifications = |entries: &mut Vec<TerminalInputHistoryEntry>| {
            if let Some(compile_cleared_at) = compile_notifications_cleared_at {
                entries.retain(|entry| {
                    if is_compile_notification(&entry.text) {
                        entry.created_at > compile_cleared_at
                    } else {
                        true
                    }
                });
            }
        };

        if let Some(cleared_at) = cleared_at {
            keystroke_entries.retain(|entry| entry.created_at > cleared_at);
        }
        filter_terminal_messages(&mut keystroke_entries);
        filter_compile_notifications(&mut keystroke_entries);

        // 对 Codex/Claude agent 会话，优先读取真实 rollout 文件作为对话历史来源。
        // 按键重建法看不到 Tab 补全/历史回调/agent TUI 输入，会丢命令；rollout 文件
        // 里是用户真实输入的完整文本，是权威来源。
        if let Some(mut entries) = self.session_agent_rollout_history(session_id)? {
            if let Some(cleared_at) = cleared_at {
                entries.retain(|entry| entry.created_at > cleared_at);
            }
            filter_terminal_messages(&mut entries);
            filter_compile_notifications(&mut entries);

            // 合并 rollout 中缺失但显式录入/按键捕获的历史条目（如新开终端初始提示词）
            for key_entry in keystroke_entries {
                let trimmed = key_entry.text.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let already_present = entries
                    .iter()
                    .any(|existing| existing.text.trim() == trimmed);
                if !already_present {
                    entries.push(key_entry);
                }
            }
            entries.sort_by_key(|entry| entry.created_at);

            return Ok(filter_terminal_input_history_entries(entries));
        }

        // 普通 shell 终端没有 rollout 文件，回退到按键重建历史。
        Ok(filter_terminal_input_history_entries(keystroke_entries))
    }

    pub fn record_session_input_entry(
        &self,
        session_id: &str,
        text: &str,
    ) -> Result<TerminalInputHistoryEntry> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            anyhow::bail!("input history text is empty");
        }
        let mut state = crate::lock_or_recover!(self.state.write());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }
        let history = state
            .input_histories
            .entry(session_id.to_string())
            .or_default();

        let now = current_timestamp_millis();
        if let Some(last) = history.entries.last() {
            if last.text.trim() == trimmed && now.saturating_sub(last.created_at) < 5_000 {
                return Ok(last.clone());
            }
        }
        let entry = TerminalInputHistoryEntry {
            text: trimmed.to_string(),
            created_at: now,
        };
        history.entries.push(entry.clone());
        drop(state);
        self.persist_state();
        Ok(entry)
    }

    pub fn clear_session_input_history(&self, session_id: &str) -> Result<()> {
        let mut state = crate::lock_or_recover!(self.state.write());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }
        let now = current_timestamp_millis();
        state.input_histories.remove(session_id);
        state
            .input_history_cleared_at
            .insert(session_id.to_string(), now);
        drop(state);
        self.persist_state();
        Ok(())
    }

    pub fn clear_session_terminal_messages(&self, session_id: &str) -> Result<usize> {
        let mut state = crate::lock_or_recover!(self.state.write());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }
        let now = current_timestamp_millis();
        let mut removed = 0;
        if let Some(history) = state.input_histories.get_mut(session_id) {
            let before = history.entries.len();
            history
                .entries
                .retain(|entry| !is_terminal_inter_agent_message(&entry.text));
            removed = before - history.entries.len();
        }
        state
            .terminal_messages_cleared_at
            .insert(session_id.to_string(), now);
        drop(state);
        self.persist_state();
        Ok(removed)
    }

    pub fn clear_session_compile_notifications(&self, session_id: &str) -> Result<usize> {
        let mut state = crate::lock_or_recover!(self.state.write());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }
        let now = current_timestamp_millis();
        let mut removed = 0;
        if let Some(history) = state.input_histories.get_mut(session_id) {
            let before = history.entries.len();
            history
                .entries
                .retain(|entry| !is_compile_notification(&entry.text));
            removed = before - history.entries.len();
        }
        state
            .compile_notifications_cleared_at
            .insert(session_id.to_string(), now);
        drop(state);
        self.persist_state();
        Ok(removed)
    }

    pub fn session_agent_rollout_history(
        &self,
        session_id: &str,
    ) -> Result<Option<Vec<TerminalInputHistoryEntry>>> {
        let state = crate::lock_or_recover!(self.state.read());
        if !state.sessions_by_id.contains_key(session_id) {
            anyhow::bail!("terminal session not found");
        }
        drop(state);
        if let Some(messages) = codearts_user_messages_for_terminal(session_id)? {
            return Ok(Some(clamp_input_history_entries(
                messages
                    .into_iter()
                    .map(|(text, created_at)| TerminalInputHistoryEntry { text, created_at })
                    .collect(),
            )));
        }
        Ok(rollout_history_entries(session_id))
    }

    /// 该会话是否存在可用于投递确认的 rollout 证据面（Codex/Claude）。
    /// 返回 false 表示该终端的 agent 不产生 rollout，投递无法被 rollout 确认。
    pub fn session_agent_rollout_verifiable(&self, session_id: &str) -> bool {
        self.session_agent_rollout_history(session_id)
            .ok()
            .flatten()
            .is_some()
            || self.session_supports_rollout_verification(session_id)
    }

    pub fn session_supports_rollout_verification(&self, session_id: &str) -> bool {
        session_runs_rollout_agent(session_id)
    }

    fn load_workspace_restore_registry(&self) -> Result<TerminalWorkspaceRestoreRegistry> {
        load_terminal_workspace_restore_registry(&self.workspace_restore_file)
    }

    fn persist_workspace_restore_registry(
        &self,
        registry: &TerminalWorkspaceRestoreRegistry,
    ) -> Result<()> {
        persist_terminal_workspace_restore_registry(&self.workspace_restore_file, registry)
    }

    fn workspace_restore_record_for_session(
        &self,
        session_id: &str,
        previous: Option<&TerminalWorkspaceRestoreRecord>,
    ) -> Result<TerminalWorkspaceRestoreRecord> {
        let (stored, input_history) = {
            let state = crate::lock_or_recover!(self.state.read());
            let stored = state
                .sessions_by_id
                .get(session_id)
                .cloned()
                .with_context(|| format!("会话 `{session_id}` 不存在"))?;
            let input_history = state
                .input_histories
                .get(session_id)
                .map(|history| history.entries.clone())
                .unwrap_or_default();
            (stored, input_history)
        };

        let detected = detect_current_resume_session(&stored.id).ok().flatten();
        let detected_info = detected.as_ref().map(|item| &item.info);
        let (resume_id, command, program, source) = match detected_info {
            Some(info) => (
                info.resume_id.clone(),
                info.command.clone(),
                info.program.clone(),
                detected
                    .as_ref()
                    .map(|item| item.source.to_string())
                    .unwrap_or_default(),
            ),
            None => match previous {
                Some(record) => (
                    record.resume_id.clone(),
                    record.command.clone(),
                    record.program.clone(),
                    record.source.clone(),
                ),
                None => (String::new(), String::new(), String::new(), String::new()),
            },
        };
        Ok(TerminalWorkspaceRestoreRecord {
            session_id: stored.id.clone(),
            path: stored.path.clone(),
            user_name: stored.user_name.clone(),
            name: stored.name.clone(),
            title: stored.title.clone(),
            codex_api_preset_name: stored.codex_api_preset_name.clone(),
            codex_api_base_url: stored.codex_api_base_url.clone(),
            origin: stored.origin,
            owner_key: stored.owner_key.clone(),
            manually_renamed: stored.manually_renamed,
            idle: stored.idle,
            created_at: stored.created_at,
            last_opened_at: stored.last_opened_at,
            group_token: stored.group_token.clone(),
            group_color: stored.group_color.clone(),
            group_name: stored.group_name.clone(),
            group_role: stored.group_role.clone(),
            group_order: stored.group_order,
            group_fixed_order: stored.group_fixed_order,
            input_history: clamp_input_history_entries(input_history),
            resume_id,
            command,
            program,
            source,
            updated_at: current_timestamp_millis(),
            restore_count: previous.map(|record| record.restore_count).unwrap_or(0),
        })
    }

    pub fn persist_workspace_restores(&self, session_ids: &[String]) -> usize {
        match self.try_persist_workspace_restores(session_ids) {
            Ok(updated) => updated,
            Err(error) => {
                warn!(
                    path = %self.workspace_restore_file.display(),
                    "persist terminal workspace restore registry failed: {error}"
                );
                0
            }
        }
    }

    fn try_persist_workspace_restores(&self, session_ids: &[String]) -> Result<usize> {
        let unique_ids = session_ids
            .iter()
            .map(|id| id.trim())
            .filter(|id| !id.is_empty())
            .collect::<HashSet<_>>();
        if unique_ids.is_empty() {
            return Ok(0);
        }

        let _write_guard = crate::lock_or_recover!(self.workspace_restore_write_lock.lock());
        let mut registry = self.load_workspace_restore_registry()?;
        let mut updated = 0;
        for session_id in unique_ids {
            let previous = registry
                .records
                .iter()
                .find(|record| record.session_id == session_id)
                .cloned();
            match self.workspace_restore_record_for_session(session_id, previous.as_ref()) {
                Ok(record) => {
                    registry
                        .records
                        .retain(|item| item.session_id != record.session_id);
                    registry.records.push(record);
                    updated += 1;
                }
                Err(error) => {
                    warn!("capture terminal workspace restore {session_id} failed: {error}");
                }
            }
        }
        sort_terminal_workspace_restore_records(&mut registry.records);
        if updated > 0 {
            self.persist_workspace_restore_registry(&registry)?;
        }
        Ok(updated)
    }

    pub fn persist_all_workspace_restores(&self) -> Result<usize> {
        let session_ids = {
            let state = crate::lock_or_recover!(self.state.read());
            state.sessions_by_id.keys().cloned().collect::<Vec<_>>()
        };
        self.try_persist_workspace_restores(&session_ids)
    }

    /// 受控清理入口：删除指定会话的工作现场恢复记录。
    /// 会话仍存在时必须走正常删除会话流程（由其生命周期清理记录），
    /// 否则记录会在下一次现场保存时被重新写回。
    pub fn delete_workspace_restore_record(&self, session_id: &str) -> Result<bool> {
        {
            let state = crate::lock_or_recover!(self.state.read());
            if state.sessions_by_id.contains_key(session_id) {
                anyhow::bail!("会话 `{session_id}` 仍存在，请通过删除会话清理其工作现场记录");
            }
        }
        let _write_guard = crate::lock_or_recover!(self.workspace_restore_write_lock.lock());
        let mut registry = self.load_workspace_restore_registry()?;
        let previous_len = registry.records.len();
        registry
            .records
            .retain(|record| record.session_id != session_id);
        let removed = registry.records.len() != previous_len;
        if removed {
            self.persist_workspace_restore_registry(&registry)?;
        }
        Ok(removed)
    }

    pub fn list_workspace_restores(
        &self,
        base_dir: &Path,
        display_root: &Path,
    ) -> Result<Vec<TerminalWorkspaceRestoreInfo>> {
        let registry = self.load_workspace_restore_registry()?;
        Ok(registry
            .records
            .into_iter()
            .map(|record| {
                let recoverable = !record.name.is_empty() && record.path.is_dir();
                TerminalWorkspaceRestoreInfo {
                    session_id: record.session_id,
                    name: record.name,
                    user_name: record.user_name,
                    path: filesystem::relative_path(base_dir, &record.path)
                        .map(|relative| relative_to_string(&relative))
                        .unwrap_or_else(|_| record.path.to_string_lossy().into_owned()),
                    display_path: filesystem::display_path(base_dir, display_root, &record.path),
                    group_name: record.group_name,
                    group_role: record.group_role,
                    group_token: record.group_token,
                    group_color: record.group_color,
                    group_order: record.group_order,
                    group_fixed_order: record.group_fixed_order,
                    program: if record.program.is_empty() {
                        "shell".to_string()
                    } else {
                        record.program
                    },
                    resume_id: record.resume_id,
                    command: record.command,
                    updated_at: record.updated_at,
                    created_at: record.created_at,
                    restore_count: record.restore_count,
                    recoverable,
                }
            })
            .collect())
    }

    pub fn restore_terminal_workspaces(
        &self,
        requested_ids: &[String],
    ) -> Result<TerminalWorkspaceRestoreResult> {
        let registry = self.load_workspace_restore_registry()?;
        let requested: HashSet<_> = requested_ids
            .iter()
            .map(|id| id.trim().to_string())
            .filter(|id| !id.is_empty())
            .collect();
        let records: Vec<TerminalWorkspaceRestoreRecord> = registry
            .records
            .into_iter()
            .filter(|record| requested.is_empty() || requested.contains(&record.session_id))
            .collect();

        let shutdown_records = records
            .iter()
            .map(|record| TerminalResumeRestoreRecord {
                session_id: record.session_id.clone(),
                path: record.path.clone(),
                user_name: record.user_name.clone(),
                name: record.name.clone(),
                title: record.title.clone(),
                codex_api_preset_name: record.codex_api_preset_name.clone(),
                codex_api_base_url: record.codex_api_base_url.clone(),
                origin: record.origin,
                owner_key: record.owner_key.clone(),
                manually_renamed: record.manually_renamed,
                idle: record.idle,
                created_at: record.created_at,
                last_opened_at: record.last_opened_at,
                group_token: record.group_token.clone(),
                group_color: record.group_color.clone(),
                group_name: record.group_name.clone(),
                group_role: record.group_role.clone(),
                group_order: record.group_order,
                group_fixed_order: record.group_fixed_order,
                input_history: record.input_history.clone(),
                input_history_cleared_at: None,
                terminal_messages_cleared_at: None,
                compile_notifications_cleared_at: None,
                resume_id: record.resume_id.clone(),
                command: record.command.clone(),
                program: record.program.clone(),
                source: record.source.clone(),
                updated_at: record.updated_at,
            })
            .collect::<Vec<_>>();
        let restore_result = self.restore_shutdown_sessions(&shutdown_records);

        let _write_guard = crate::lock_or_recover!(self.workspace_restore_write_lock.lock());
        let mut next_registry = self.load_workspace_restore_registry()?;
        let now = current_timestamp_millis();
        increment_workspace_restore_counts(
            &mut next_registry.records,
            &restore_result.succeeded,
            now,
        );
        sort_terminal_workspace_restore_records(&mut next_registry.records);
        self.persist_workspace_restore_registry(&next_registry)?;
        self.notify_session_list_changed("workspace_restored", "");
        let mut succeeded = restore_result.succeeded.into_iter().collect::<Vec<_>>();
        succeeded.sort();
        let mut skipped = restore_result
            .skipped
            .into_iter()
            .map(|(session_id, reason)| TerminalWorkspaceRestoreSkip { session_id, reason })
            .collect::<Vec<_>>();
        skipped.sort_by(|left, right| left.session_id.cmp(&right.session_id));
        let mut failed = restore_result
            .failed
            .into_iter()
            .map(|(session_id, reason)| TerminalWorkspaceRestoreFailure { session_id, reason })
            .collect::<Vec<_>>();
        failed.sort_by(|left, right| left.session_id.cmp(&right.session_id));
        Ok(TerminalWorkspaceRestoreResult {
            succeeded,
            skipped,
            failed,
        })
    }

    pub fn record_session_input(&self, session_id: &str, data: &str) {
        if self.capture_session_input(session_id, data) {
            self.persist_state();
        }
    }

    fn capture_session_input(&self, session_id: &str, data: &str) -> bool {
        if data.is_empty() {
            return false;
        }
        let mut state = crate::lock_or_recover!(self.state.write());
        if !state.sessions_by_id.contains_key(session_id) {
            return false;
        }
        // 真实输入（浏览器、定时消息、继续/斜杠命令）意味着后续输出属于新内容；
        // 恢复回放的“已查看锚定”必须在输入提交时结束，而不是等回放窗口超时。
        state.restore_replay_states.remove(session_id);
        record_session_input_locked(&mut state, session_id, data)
    }

    fn schedule_deferred_persist_state(&self) {
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.persist_state();
            return;
        };
        // One worker per manager, with one dirty flag, regardless of how many
        // switch/input events arrive while disk is slow. The shared state remains
        // authoritative and normal shutdown persistence also flushes this history.
        let mut work = crate::lock_or_recover!(self.input_persist_work.lock());
        work.1 = true;
        if work.0 {
            return;
        }
        work.0 = true;
        drop(work);
        let manager = self.clone();
        handle.spawn_blocking(move || {
            loop {
                {
                    let mut work = crate::lock_or_recover!(manager.input_persist_work.lock());
                    if !work.1 {
                        work.0 = false;
                        break;
                    }
                    work.1 = false;
                }
                manager.persist_state();
            }
        });
    }

    pub(super) fn record_session_input_deferred(&self, session_id: &str, data: &str) {
        if !self.capture_session_input(session_id, data) {
            return;
        }
        self.schedule_deferred_persist_state();
    }

    /// Queue keystroke input capture onto a single FIFO background worker so
    /// WebSocket PTY writes never wait on `manager.state` or the global blocking pool.
    pub(super) fn enqueue_session_input_capture(&self, session_id: &str, data: &str) {
        if data.is_empty() {
            return;
        }
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            self.record_session_input_deferred(session_id, data);
            return;
        };
        let mut work = crate::lock_or_recover!(self.input_capture_work.lock());
        work.1.push_back((session_id.to_string(), data.to_string()));
        if work.0 {
            return;
        }
        work.0 = true;
        drop(work);
        let manager = self.clone();
        handle.spawn_blocking(move || {
            struct WorkerGuard(
                Arc<Mutex<(bool, std::collections::VecDeque<(String, String)>)>>,
            );
            impl Drop for WorkerGuard {
                fn drop(&mut self) {
                    let mut work = crate::lock_or_recover!(self.0.lock());
                    work.0 = false;
                }
            }
            let guard = WorkerGuard(manager.input_capture_work.clone());
            loop {
                let next = {
                    let mut work = crate::lock_or_recover!(manager.input_capture_work.lock());
                    match work.1.pop_front() {
                        Some(item) => item,
                        None => {
                            work.0 = false;
                            std::mem::forget(guard);
                            break;
                        }
                    }
                };
                manager.record_session_input_deferred(&next.0, &next.1);
            }
        });
    }

    pub fn mark_session_output_viewed_in_memory(&self, session_id: &str) {
        self.mark_session_output_viewed_with_persistence(session_id, false);
    }

    pub fn mark_session_output_viewed(&self, session_id: &str) {
        self.mark_session_output_viewed_with_persistence(session_id, true);
    }

    fn mark_session_output_viewed_with_persistence(&self, session_id: &str, persist: bool) {
        let snapshot_probe_sequence =
            TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
        let snapshot_fingerprint = capture_tmux_recent_pane_snapshot(session_id)
            .ok()
            .map(|snapshot| terminal_output_fingerprint(&snapshot));
        let mut state = crate::lock_or_recover!(self.state.write());
        if !state.sessions_by_id.contains_key(session_id) {
            return;
        }
        mark_session_output_viewed_locked(
            &mut state,
            session_id,
            snapshot_fingerprint,
            snapshot_probe_sequence,
        );
        if persist {
            drop(state);
            self.schedule_deferred_persist_state();
        }
    }

    pub fn mark_session_opened(&self, session_id: &str) {
        let changed = {
            let mut state = crate::lock_or_recover!(self.state.write());
            let changed = mark_session_opened_locked(&mut state, session_id);
            if changed {
                drop(state);
                self.schedule_deferred_persist_state();
            }
            changed
        };
        if changed {
            self.notify_session_list_changed("opened", session_id);
        }
    }

    fn schedule_auto_continue_tasks(
        &self,
        schedules: Vec<(String, TerminalAutoContinueSchedule)>,
        error_line_limit: u32,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
        auto_continue_interval_seconds: u32,
        auto_continue_respect_manual_interrupt: bool,
    ) {
        for (session_id, schedule) in schedules {
            self.schedule_auto_continue_task(
                session_id,
                schedule,
                error_line_limit,
                auto_continue_interval_seconds,
                auto_continue_respect_manual_interrupt,
                error_keywords.to_vec(),
                auto_continue_time_patterns.to_vec(),
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::terminal) fn find_matching_auto_continue_schedule(
        &self,
        session_id: &str,
        schedule: &TerminalAutoContinueSchedule,
        error_line_limit: u32,
        auto_continue_interval_seconds: u32,
        auto_continue_respect_manual_interrupt: bool,
        error_keywords: &[String],
        auto_continue_time_patterns: &[String],
    ) -> Option<TerminalAutoContinueSchedule> {
        let tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
        if auto_continue_task_matches(
            tasks.get(session_id),
            schedule,
            error_line_limit,
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
            error_keywords,
            auto_continue_time_patterns,
        ) {
            tasks
                .get(session_id)
                .map(|existing| existing.schedule.clone())
        } else {
            None
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::terminal) fn insert_auto_continue_task(
        &self,
        session_id: String,
        schedule: TerminalAutoContinueSchedule,
        error_line_limit: u32,
        auto_continue_interval_seconds: u32,
        auto_continue_respect_manual_interrupt: bool,
        error_keywords: Vec<String>,
        auto_continue_time_patterns: Vec<String>,
        cron_installed: bool,
    ) {
        let backend_due_at_millis = schedule.due_at_millis.saturating_add(if cron_installed {
            TERMINAL_AUTO_CONTINUE_CRON_FALLBACK_DELAY_MS
        } else {
            0
        });
        let terminal_name = {
            let state = crate::lock_or_recover!(self.state.read());
            state
                .sessions_by_id
                .get(&session_id)
                .map(|session| session.name.clone())
                .unwrap_or_default()
        };
        let task = TerminalAutoContinueTask {
            session_id: session_id.clone(),
            terminal_name,
            schedule,
            backend_due_at_millis,
            created_at_millis: current_timestamp_millis(),
            error_line_limit,
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
            error_keywords,
            auto_continue_time_patterns,
        };

        {
            let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
            tasks.insert(session_id, task);
            self.persist_auto_continue_tasks_locked(&tasks);
        }
        self.auto_continue_notify.notify_one();
    }

    fn schedule_auto_continue_task(
        &self,
        session_id: String,
        schedule: TerminalAutoContinueSchedule,
        error_line_limit: u32,
        auto_continue_interval_seconds: u32,
        auto_continue_respect_manual_interrupt: bool,
        error_keywords: Vec<String>,
        auto_continue_time_patterns: Vec<String>,
    ) {
        if let Some(schedule) = self.find_matching_auto_continue_schedule(
            &session_id,
            &schedule,
            error_line_limit,
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
            &error_keywords,
            &auto_continue_time_patterns,
        ) {
            if self.auto_continue_cron_needs_refresh(&session_id, &schedule)
                && let Err(error) = self.install_auto_continue_cron(&session_id, &schedule)
            {
                warn!("refresh terminal auto-continue cron failed for {session_id}: {error}");
            }
            return;
        }

        let cron_installed = match self.install_auto_continue_cron(&session_id, &schedule) {
            Ok(()) => true,
            Err(error) => {
                warn!("install terminal auto-continue cron failed for {session_id}: {error}");
                false
            }
        };
        self.insert_auto_continue_task(
            session_id,
            schedule,
            error_line_limit,
            auto_continue_interval_seconds,
            auto_continue_respect_manual_interrupt,
            error_keywords,
            auto_continue_time_patterns,
            cron_installed,
        );
    }

    fn install_auto_continue_cron(
        &self,
        session_id: &str,
        schedule: &TerminalAutoContinueSchedule,
    ) -> Result<()> {
        let cron = terminal_auto_continue_cron_entry(schedule.due_at_millis)?;
        let script_dir = self.auto_continue_cron_script_dir();
        fs::create_dir_all(&script_dir).with_context(|| {
            format!("create terminal auto-continue cron dir {}", script_dir.display())
        })?;
        let script_path = self.auto_continue_cron_script_path(session_id, &schedule.signature);
        let marker = terminal_auto_continue_cron_marker(session_id, &schedule.signature);
        let due_epoch_secs = schedule.due_at_millis / 1000;
        let script = terminal_auto_continue_cron_script(
            &marker,
            session_id,
            &schedule.keyword,
            &schedule.reset_at,
            cron.sleep_seconds,
        );
        let mut file = fs::File::create(&script_path).with_context(|| {
            format!("create auto-continue cron script {}", script_path.display())
        })?;
        file.write_all(script.as_bytes()).with_context(|| {
            format!("write auto-continue cron script {}", script_path.display())
        })?;
        set_executable_mode(&script_path);

        let current = current_crontab()?;
        let marker_prefix = terminal_auto_continue_cron_marker_prefix(session_id);
        let due_marker_prefix = terminal_auto_continue_due_marker_prefix(session_id);
        let mut next_lines: Vec<String> = current
            .lines()
            .filter(|line| !line.contains(&marker_prefix) && !line.contains(&due_marker_prefix))
            .map(ToString::to_string)
            .collect();
        next_lines.push(format!("# {marker}"));
        // Record the intended due epoch so the listing path can decide expiry
        // deterministically instead of guessing from the 5 cron fields.
        next_lines.push(terminal_auto_continue_due_marker(
            session_id,
            &schedule.signature,
            due_epoch_secs,
        ));
        next_lines.push(format!(
            "{} {} # {}",
            cron.fields,
            shell_quote_cron(script_path.to_string_lossy().as_ref()),
            marker
        ));
        let next = format!("{}\n", next_lines.join("\n"));
        install_crontab(&next)
    }

    fn auto_continue_cron_script_dir(&self) -> PathBuf {
        self.state_file
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("terminal-auto-continue-cron")
    }

    fn auto_continue_cron_script_path(&self, session_id: &str, signature: &str) -> PathBuf {
        self.auto_continue_cron_script_dir().join(format!(
            "{}-{}.sh",
            sanitize_cron_file_component(session_id),
            sanitize_cron_file_component(signature)
        ))
    }

    fn auto_continue_cron_needs_refresh(
        &self,
        session_id: &str,
        schedule: &TerminalAutoContinueSchedule,
    ) -> bool {
        if auto_continue_crontab_has_stale_due_markers(session_id, schedule) {
            return true;
        }
        let script_path = self.auto_continue_cron_script_path(session_id, &schedule.signature);
        let Ok(script) = fs::read_to_string(&script_path) else {
            return true;
        };
        !script.contains("/api/terminal/sessions/${SESSION_ID_ENCODED}/auto-continue")
            || !script.contains("TMUX_SOCKET=")
            || !script.contains("\"scheduled_reset\":true")
            || script.contains("tmux send-keys -t \"$TMUX_TARGET\" -l \"继续\"")
    }

    pub(in crate::terminal) fn cancel_auto_continue_tasks_for_working_sessions(
        &self,
        sessions: &[TerminalSessionInfo],
    ) -> usize {
        self.cancel_auto_continue_tasks_for_working_sessions_with(
            sessions,
            rewrite_crontab_without_markers,
        )
    }

    pub(in crate::terminal) fn cancel_auto_continue_tasks_for_working_sessions_with(
        &self,
        sessions: &[TerminalSessionInfo],
        rewrite_crontab: impl FnOnce(&[String]) -> Result<()>,
    ) -> usize {
        let working_ids: HashSet<&str> = sessions
            .iter()
            .filter(|session| terminal_session_is_working_state(session))
            .map(|session| session.id.as_str())
            .collect();
        self.cancel_auto_continue_tasks_for_session_ids_with(&working_ids, rewrite_crontab)
    }

    pub(in crate::terminal) fn cancel_deferred_auto_continue_tasks(
        &self,
        sessions: &[TerminalSessionInfo],
        agy_auto_switch_enabled: bool,
    ) -> usize {
        self.cancel_deferred_auto_continue_tasks_with(
            sessions,
            agy_auto_switch_enabled,
            rewrite_crontab_without_markers,
        )
    }

    pub(in crate::terminal) fn cancel_deferred_auto_continue_tasks_with(
        &self,
        sessions: &[TerminalSessionInfo],
        agy_auto_switch_enabled: bool,
        rewrite_crontab: impl FnOnce(&[String]) -> Result<()>,
    ) -> usize {
        let deferred_ids: HashSet<&str> = sessions
            .iter()
            .filter(|session| {
                account_rotation::should_defer_reset_schedule(session, agy_auto_switch_enabled)
            })
            .map(|session| session.id.as_str())
            .collect();
        self.cancel_auto_continue_tasks_for_session_ids_with(&deferred_ids, rewrite_crontab)
    }

    fn cancel_auto_continue_tasks_for_session_ids_with(
        &self,
        target_ids: &HashSet<&str>,
        rewrite_crontab: impl FnOnce(&[String]) -> Result<()>,
    ) -> usize {
        if target_ids.is_empty() {
            return 0;
        }
        let canceled: Vec<(String, String)> = {
            let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
            let matched_ids: Vec<String> = tasks
                .keys()
                .filter(|session_id| target_ids.contains(session_id.as_str()))
                .cloned()
                .collect();
            if matched_ids.is_empty() {
                return 0;
            }
            let mut removed = Vec::with_capacity(matched_ids.len());
            for session_id in matched_ids {
                if let Some(task) = tasks.remove(&session_id) {
                    removed.push((session_id, task.schedule.signature));
                }
            }
            if !removed.is_empty() {
                self.persist_auto_continue_tasks_locked(&tasks);
            }
            removed
        };
        if canceled.is_empty() {
            return 0;
        }
        let markers: Vec<String> = canceled
            .iter()
            .map(|(session_id, signature)| {
                terminal_auto_continue_cron_marker(session_id, signature)
            })
            .collect();
        if let Err(error) = rewrite_crontab(&markers) {
            warn!("remove auto-continue cron markers failed: {error}");
        }
        for (session_id, signature) in &canceled {
            let _ = fs::remove_file(self.auto_continue_cron_script_path(session_id, signature));
            self.notify_session_list_changed("auto_continue", session_id);
        }
        self.auto_continue_notify.notify_one();
        canceled.len()
    }

    pub fn cancel_auto_continue_task(&self, marker: &str) -> Result<bool> {
        let Some((session_id, signature)) = terminal_auto_continue_marker_parts(marker) else {
            anyhow::bail!("invalid auto-continue task marker");
        };
        let removed = {
            let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
            let removed = tasks
                .get(&session_id)
                .is_some_and(|task| task.schedule.signature == signature);
            if removed {
                tasks.remove(&session_id);
                self.persist_auto_continue_tasks_locked(&tasks);
            }
            removed
        };
        if removed {
            self.remember_canceled_auto_continue_signature(&session_id, &signature);
            rewrite_crontab_without_markers(&[marker.to_string()])?;
            self.auto_continue_notify.notify_one();
        }
        Ok(removed)
    }

    pub fn update_auto_continue_task_due_at(&self, marker: &str, due_at_millis: u64) -> Result<()> {
        let Some((session_id, signature)) = terminal_auto_continue_marker_parts(marker) else {
            anyhow::bail!("invalid auto-continue task marker");
        };
        let now = current_timestamp_millis();
        if due_at_millis <= now {
            anyhow::bail!("auto-continue time must be in the future");
        }
        let task = {
            let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
            let task = tasks
                .get_mut(&session_id)
                .filter(|task| task.schedule.signature == signature)
                .ok_or_else(|| anyhow::anyhow!("auto-continue task not found"))?;
            task.schedule.due_at_millis = due_at_millis;
            task.backend_due_at_millis =
                due_at_millis.saturating_add(TERMINAL_AUTO_CONTINUE_CRON_FALLBACK_DELAY_MS);
            let task = task.clone();
            self.persist_auto_continue_tasks_locked(&tasks);
            task
        };
        self.forget_canceled_auto_continue_signature(&session_id, &signature);
        self.install_auto_continue_cron(&session_id, &task.schedule)?;
        self.auto_continue_notify.notify_one();
        Ok(())
    }

    /// 取消标记按会话隔离存放：集合内只存裸签名，会话 id 由 map 键承担，
    /// 不再拼接 `"{session}:{sig}"` 键。
    fn remember_canceled_auto_continue_signature(&self, session_id: &str, signature: &str) {
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .canceled_signatures
            .insert(signature.to_string());
    }

    fn forget_canceled_auto_continue_signature(&self, session_id: &str, signature: &str) {
        let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
        if let Some(entry) = runtime.get_mut(session_id) {
            entry.canceled_signatures.remove(signature);
            if entry.prunable() {
                runtime.remove(session_id);
            }
        }
    }

    /// 每个会话当前可见的错误签名（取消标记仅在该错误仍可见时保留）。
    fn active_session_error_signatures(
        &self,
        sessions: &[TerminalSessionInfo],
    ) -> HashMap<String, String> {
        sessions
            .iter()
            .filter_map(|session| {
                let signature = session.activity_error_signature.as_deref()?.trim();
                if signature.is_empty() {
                    return None;
                }
                Some((session.id.clone(), signature.to_string()))
            })
            .collect()
    }

    fn spawn_auto_continue_runner(&self) {
        // 同 spawn_scheduled_input_runner：无 tokio 运行时（同步测试）时跳过，避免 panic。
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move {
            manager.run_auto_continue_loop().await;
        });
    }

    async fn run_auto_continue_loop(self) {
        loop {
            self.refresh_auto_continue_crons();
            let now = current_timestamp_millis();
            let (due_tasks, next_due_at) = {
                let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
                let due_session_ids = tasks
                    .values()
                    .filter(|task| task.backend_due_at_millis <= now)
                    .map(|task| task.session_id.clone())
                    .collect::<Vec<_>>();
                let due_tasks = due_session_ids
                    .iter()
                    .filter_map(|session_id| tasks.remove(session_id))
                    .collect::<Vec<_>>();
                if !due_tasks.is_empty() {
                    self.persist_auto_continue_tasks_locked(&tasks);
                }
                let next_due_at = tasks.values().map(|task| task.backend_due_at_millis).min();
                (due_tasks, next_due_at)
            };

            for task in due_tasks {
                self.run_due_auto_continue_task(&task);
            }

            let sleep_ms = next_due_at
                .map(|due_at| {
                    due_at
                        .saturating_sub(current_timestamp_millis())
                        .clamp(250, 60_000)
                })
                .unwrap_or(60_000);
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                _ = self.auto_continue_notify.notified() => {}
            }
        }
    }

    fn refresh_auto_continue_crons(&self) {
        let tasks = {
            let tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
            tasks
                .values()
                .map(|task| (task.session_id.clone(), task.schedule.clone()))
                .collect::<Vec<_>>()
        };
        for (session_id, schedule) in tasks {
            if self.auto_continue_cron_needs_refresh(&session_id, &schedule)
                && let Err(error) = self.install_auto_continue_cron(&session_id, &schedule)
            {
                warn!("refresh terminal auto-continue cron failed for {session_id}: {error}");
            }
        }
    }

    fn run_due_auto_continue_task(&self, task: &TerminalAutoContinueTask) {
        let session_id = &task.session_id;
        let schedule = &task.schedule;
        let respect_manual_interrupt = self
            .auto_continue_respect_manual_interrupt
            .load(Ordering::Relaxed);
        let interval_seconds = self
            .auto_continue_interval_seconds
            .load(Ordering::Relaxed)
            .clamp(1, 86400) as u32;

        let Some(error_match) = terminal_error_keyword_match(
            session_id,
            task.error_line_limit,
            &task.error_keywords,
            &task.auto_continue_time_patterns,
            respect_manual_interrupt,
        ) else {
            return;
        };
        if error_match.signature != schedule.signature || error_match.input_queued {
            return;
        }

        let base_interval_millis = u64::from(interval_seconds.max(1)) * 1000;
        let consecutive_attempts = crate::lock_or_recover!(self.per_session_runtime.lock())
            .get(session_id.as_str())
            .and_then(|entry| entry.error_auto_continue.as_ref())
            .map(|record| record.consecutive_attempts)
            .unwrap_or(0);
        let backoff_factor =
            self.auto_continue_backoff_factor.load(Ordering::Relaxed) as f64 / 1000.0;
        let backoff_max_millis = self
            .auto_continue_backoff_max_millis
            .load(Ordering::Relaxed);
        let effective_interval_millis = auto_continue_backoff_interval_millis(
            base_interval_millis,
            consecutive_attempts.max(1),
            backoff_factor,
            backoff_max_millis,
        );
        match self.send_session_auto_continue(session_id, effective_interval_millis) {
            Ok(TerminalAutoContinueSendOutcome::CompactSent) => {
                self.notify_session_list_changed("auto_continue", session_id);
            }
            Ok(TerminalAutoContinueSendOutcome::Sent) => {
                let _ = self.event_sender.send(TerminalManagerEvent::Toast {
                    session_id: session_id.to_string(),
                    message: format!(
                        "限额已过重置时间 {} 1 分钟，已发送“继续”。",
                        schedule.reset_at
                    ),
                    tone: "ok".to_string(),
                });
                self.notify_session_list_changed("auto_continue", session_id);
            }
            Ok(TerminalAutoContinueSendOutcome::Cooldown {
                last_sent_at_millis,
                retry_at_millis,
            }) => {
                if last_sent_at_millis < schedule.due_at_millis {
                    self.reschedule_auto_continue_task_after_cooldown(task, retry_at_millis);
                }
            }
            Ok(TerminalAutoContinueSendOutcome::NotEligible) => {}
            Err(error) => {
                warn!("scheduled terminal auto-continue failed for {session_id}: {error}");
            }
        }
    }

    fn reschedule_auto_continue_task_after_cooldown(
        &self,
        task: &TerminalAutoContinueTask,
        retry_at_millis: u64,
    ) {
        let mut task = task.clone();
        task.schedule.due_at_millis = retry_at_millis;
        task.backend_due_at_millis =
            retry_at_millis.saturating_add(TERMINAL_AUTO_CONTINUE_CRON_FALLBACK_DELAY_MS);
        if let Err(error) = self.install_auto_continue_cron(&task.session_id, &task.schedule) {
            warn!(
                "reschedule terminal auto-continue after cooldown failed for {}: {error}",
                task.session_id
            );
            task.backend_due_at_millis = retry_at_millis;
        }
        let mut tasks = crate::lock_or_recover!(self.auto_continue_schedules.lock());
        tasks.insert(task.session_id.clone(), task);
        self.persist_auto_continue_tasks_locked(&tasks);
        self.auto_continue_notify.notify_one();
    }

    pub fn spawn_error_auto_continue_runner(
        &self,
        settings: SettingsManager,
        auth_manager: auth_core::AuthPresetManager,
        codebuddy: crate::codebuddy::CodeBuddyManager,
        agy: crate::agy::Manager,
        qoder: crate::qoder::QoderManager,
    ) {
        let manager = self.clone();
        tokio::spawn(async move {
            manager
                .run_error_auto_continue_loop(settings, auth_manager, codebuddy, agy, qoder)
                .await;
        });
    }

    async fn run_error_auto_continue_loop(
        self,
        settings: SettingsManager,
        auth_manager: auth_core::AuthPresetManager,
        codebuddy: crate::codebuddy::CodeBuddyManager,
        agy: crate::agy::Manager,
        qoder: crate::qoder::QoderManager,
    ) {
        loop {
            let api_presets = auth_manager.api_presets_snapshot();
            self.update_api_preset_snapshot(api_presets.clone());
            self.scan_error_auto_continue_sessions(
                &settings,
                &api_presets,
                &codebuddy,
                &agy,
                &qoder,
            )
            .await;
            tokio::time::sleep(Duration::from_millis(TERMINAL_ERROR_AUTO_CONTINUE_SCAN_MS)).await;
        }
    }

    /// 空闲终端提前刷新：目标终端已空闲（`agent` / `completed` / `idle` / `waiting`）且距上次收信与
    /// 消息入队均超过 `message_queue_seconds` 时，将 3 分钟汇聚窗内的积压可合并消息
    /// 提前对齐到 `now` 立即批量唤醒投递，消除空等。
    pub(crate) fn flush_idle_coalesced_scheduled_inputs(
        &self,
        sessions: &[TerminalSessionInfo],
        now: u64,
    ) -> usize {
        let min_quiet_millis = (u64::from(self.message_queue_seconds()) * 1000).max(1_000);
        let idle_session_ids: Vec<String> = sessions
            .iter()
            .filter(|session| {
                session.alive
                    && !session.busy
                    && (session.idle
                        || matches!(
                            session.activity_state.as_str(),
                            "agent" | "completed" | "idle" | "waiting"
                        ))
                    && self
                        .session_recent_message_age_millis(&session.id, now)
                        .is_none_or(|age| age >= min_quiet_millis)
            })
            .map(|session| session.id.clone())
            .collect();
        if idle_session_ids.is_empty() {
            return 0;
        }
        let mut total_promoted = 0usize;
        {
            let mut tasks = crate::lock_or_recover!(self.scheduled_input_tasks.lock());
            for session_id in &idle_session_ids {
                total_promoted += scheduled_input::promote_window_scheduled_inputs_for_session(
                    &mut tasks,
                    session_id,
                    now,
                    now,
                    scheduled_input::DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS,
                    min_quiet_millis,
                );
            }
            if total_promoted > 0 {
                let pending = tasks.values().cloned().collect::<Vec<_>>();
                let _ = persist_terminal_scheduled_input_registry(
                    &self.scheduled_input_file,
                    &StoredTerminalScheduledInputRegistry { tasks: pending },
                );
            }
        }
        if total_promoted > 0 {
            self.scheduled_input_notify.notify_one();
        }
        total_promoted
    }

    /// 服务端自动压缩：`completed`（待查看）稳定 5 秒后发送 `/compact`。
    ///
    /// 这条路径不依赖浏览器是否打开：状态、查看确认与输出时间戳都由后端
    /// 探针维护。用户打开终端会推高 `last_viewed_output_at`，会话随即离开
    /// `completed`，因此“正在查看的终端不压缩”由查看确认天然保证。
    fn scan_completed_auto_compact_sessions(&self, sessions: &[TerminalSessionInfo], now: u64) {
        // 查看确认在 state 里，必须先在 runtime 锁外取好，保持 state → runtime 的锁序。
        let last_viewed: HashMap<String, u64> = {
            let state = crate::lock_or_recover!(self.state.read());
            sessions
                .iter()
                .map(|session| {
                    let viewed = state
                        .output_observations
                        .get(&session.id)
                        .map(|observation| observation.last_viewed_output_at)
                        .unwrap_or(0);
                    (session.id.clone(), viewed)
                })
                .collect()
        };
        let mut pending: Vec<(String, u64)> = Vec::new();
        {
            let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
            for session in sessions {
                let entry = runtime.entry(session.id.clone()).or_default();
                if session.auto_compact_disabled
                    || !session.alive
                    || session.busy
                    || session.activity_state != "completed"
                    || self.session_agent_blocks_compact(session)
                {
                    entry.auto_compact_completed_since = None;
                    continue;
                }
                // 已压缩但用户还没查看：保持抑制，直到查看确认越过压缩完成点。
                if idle_auto_compact_holds_after_compaction(
                    entry.auto_compact_completed_output_at,
                    last_viewed.get(&session.id).copied().unwrap_or(0),
                    session.last_output_at,
                ) {
                    entry.auto_compact_completed_since = None;
                    continue;
                }
                let since = *entry.auto_compact_completed_since.get_or_insert(now);
                // 满足稳定时长、冷却与“其后有新输出”三条才发送。
                if !idle_auto_compact_due(
                    since,
                    entry.auto_compact_last_sent_at,
                    entry.auto_compact_last_sent_output_at,
                    session.last_output_at,
                    now,
                ) {
                    continue;
                }
                pending.push((session.id.clone(), session.last_output_at));
            }
        }

        for (session_id, last_output_at) in pending {
            let snapshot = capture_tmux_text_pane_snapshot(&session_id).ok();
            let recently_compacted = snapshot.as_deref().is_some_and(|snapshot| {
                terminal_snapshot_has_compact_completion(
                    snapshot,
                    TERMINAL_CODEX_PRESET_LINE_LIMIT as u32,
                )
            });
            if recently_compacted {
                // 最近 20 行已有 "Context compacted" 等完成标记：说明刚压过，
                // 只推进输出水位，等出现新输出后再重新计时。
                if let Some(entry) =
                    crate::lock_or_recover!(self.per_session_runtime.lock()).get_mut(&session_id)
                {
                    entry.auto_compact_last_sent_output_at = last_output_at;
                    entry.auto_compact_completed_output_at = Some(last_output_at);
                    entry.auto_compact_completed_since = None;
                }
                continue;
            }
            // 只有读到上下文占用、且达到阈值才压缩；读不到占用率时不猜。
            let context_percent = snapshot
                .as_deref()
                .and_then(|snapshot| terminal_snapshot_context_percent_used(snapshot, 20));
            let Some(context_percent) = context_percent else {
                debug!(session_id, "auto compact skipped: context usage unavailable");
                continue;
            };
            let model_key = snapshot
                .as_deref()
                .and_then(|snapshot| terminal_snapshot_compact_model_key(snapshot, 20));
            let threshold_percent = self.auto_compact_threshold_for_model_key(model_key.as_deref());
            if context_percent < threshold_percent {
                continue;
            }
            if !self.send_session_idle_auto_compact(&session_id) {
                if let Some(entry) =
                    crate::lock_or_recover!(self.per_session_runtime.lock()).get_mut(&session_id)
                {
                    entry.auto_compact_completed_since = None;
                }
                continue;
            }
            if let Some(entry) =
                crate::lock_or_recover!(self.per_session_runtime.lock()).get_mut(&session_id)
            {
                entry.auto_compact_last_sent_at = Some(now);
                entry.auto_compact_last_sent_output_at = last_output_at;
                entry.auto_compact_completed_since = None;
            }
        }
    }

    fn session_agent_blocks_compact(&self, session: &TerminalSessionInfo) -> bool {
        session.activity_agent.as_deref().is_some_and(|agents| {
            agents.split('/').any(|agent| {
                agent.eq_ignore_ascii_case("codebuddy") || agent.eq_ignore_ascii_case("cline")
            })
        })
    }

    /// 当前自动压缩的默认阈值（百分比，默认 50）。
    #[allow(dead_code)]
    pub fn auto_compact_context_threshold_percent(&self) -> u32 {
        crate::lock_or_recover!(self.auto_compact_settings.read()).context_threshold_percent
    }

    /// 解析某终端应使用的阈值：命中模型关键词用覆盖值，否则用默认值。
    pub fn auto_compact_threshold_for_model_key(&self, model_key: Option<&str>) -> u32 {
        crate::lock_or_recover!(self.auto_compact_settings.read()).threshold_for_model(model_key)
    }

    pub fn auto_compact_settings_snapshot(&self) -> super::TerminalAutoCompactSettings {
        crate::lock_or_recover!(self.auto_compact_settings.read()).clone()
    }

    /// 更新并持久化自动压缩设置（默认阈值 + 按模型覆盖），返回生效值。
    pub fn update_auto_compact_settings(
        &self,
        context_threshold_percent: Option<u32>,
        model_thresholds: Option<std::collections::BTreeMap<String, u32>>,
    ) -> Result<super::TerminalAutoCompactSettings> {
        let mut next = self.auto_compact_settings_snapshot();
        if let Some(percent) = context_threshold_percent {
            next.context_threshold_percent = percent;
        }
        if let Some(model_thresholds) = model_thresholds {
            next.model_thresholds = model_thresholds;
        }
        let settings = next.normalized();
        persist_terminal_auto_compact_settings(&self.auto_compact_settings_file, &settings)?;
        {
            let mut guard = crate::lock_or_recover!(self.auto_compact_settings.write());
            *guard = settings.clone();
        }
        Ok(settings)
    }

    fn send_session_idle_auto_compact(&self, session_id: &str) -> bool {
        let send_lock = self.session_send_lock(session_id);
        let _guard = crate::lock_or_recover!(send_lock.lock());
        match self.send_terminal_slash_command_with_delay_locked(
            session_id,
            TERMINAL_COMPACT_COMMAND,
            TERMINAL_SLASH_COMMAND_ENTER_DELAY_MS,
        ) {
            Ok(()) => {
                info!(session_id, "terminal auto compact sent for completed session");
                true
            }
            Err(error) => {
                warn!(session_id, %error, "terminal auto compact send failed");
                false
            }
        }
    }

    async fn scan_error_auto_continue_sessions(
        &self,
        settings: &SettingsManager,
        api_presets: &[auth_core::StoredApiPreset],
        codebuddy: &crate::codebuddy::CodeBuddyManager,
        agy: &crate::agy::Manager,
        qoder: &crate::qoder::QoderManager,
    ) {
        let api_presets = Arc::new(api_presets.to_vec());

        // Stage 1: run settings snapshot, cleanup, tmux/procfs session probes,
        // Zhipu reset cache backfill, and GLM preflight session selection on
        // the blocking pool so Tokio async workers stay free.
        let stage1_manager = self.clone();
        let stage1_settings = settings.clone();
        let stage1_presets = Arc::clone(&api_presets);
        let mut prepared = match tokio::task::spawn_blocking(move || {
            stage1_manager.prepare_error_auto_continue_scan(&stage1_settings, &stage1_presets)
        })
        .await
        {
            Ok(prepared) => prepared,
            Err(error) => {
                warn!(%error, "terminal auto-continue stage 1 blocking scan failed");
                return;
            }
        };

        // Stage 2: only when at least one errored session needs GLM quota
        // preflight, run the async quota snapshot/refresh on Tokio and apply
        // reset times back to `prepared.sessions`.
        let glm_session_ids = std::mem::take(&mut prepared.glm_session_ids);
        let quota_preflight_blocked = if glm_session_ids.is_empty() {
            HashSet::new()
        } else {
            self.backfill_glm_model_quota_reset_times(
                &mut prepared.sessions,
                glm_session_ids,
                &api_presets,
            )
            .await
        };

        // Stage 3: run rotation scheduling, state persistence/fsync, crontab
        // scheduling, idle coalescing, auto-compact, and continue sends on
        // the blocking pool (these perform subprocess/fs/sleep work).
        let stage3_manager = self.clone();
        let stage3_codebuddy = codebuddy.clone();
        let stage3_agy = agy.clone();
        let stage3_qoder = qoder.clone();
        if let Err(error) = tokio::task::spawn_blocking(move || {
            stage3_manager.finish_error_auto_continue_scan(
                prepared,
                quota_preflight_blocked,
                &stage3_codebuddy,
                &stage3_agy,
                &stage3_qoder,
            );
        })
        .await
        {
            warn!(%error, "terminal auto-continue stage 3 blocking scan failed");
        }
    }

    fn prepare_error_auto_continue_scan(
        &self,
        settings: &SettingsManager,
        api_presets: &[auth_core::StoredApiPreset],
    ) -> ErrorAutoContinueScanPrepared {
        // Unattended-window gate: when an active window is configured, only run
        // immediate retries while the current local time falls inside that
        // window. Reset-time tasks are still collected below so a quota reset
        // captured outside the window does not fall back to blind retries.
        let active_window = settings.terminal_auto_continue_active_window();
        let active_window_allows_immediate =
            active_window.is_empty() || now_within_active_window(&active_window);
        let immediate_auto_continue_enabled = settings.terminal_auto_continue_on_error();
        let agy_auto_switch_enabled = settings.terminal_agy_auto_switch_enabled();

        let error_line_limit = settings.terminal_error_match_line_limit();
        let error_keywords = settings.terminal_error_keywords();
        let keyword_actions = settings.terminal_error_keyword_actions();
        let auto_continue_time_patterns = settings.terminal_auto_continue_time_patterns();
        let interval_seconds = settings.terminal_auto_continue_interval_seconds();
        let auto_continue_respect_manual_interrupt =
            settings.terminal_auto_continue_respect_manual_interrupt();
        let auto_continue_backoff_factor = settings.terminal_auto_continue_backoff_factor();
        let auto_continue_backoff_max_minutes =
            settings.terminal_auto_continue_backoff_max_minutes();
        self.update_auto_continue_runtime_policy(
            interval_seconds,
            auto_continue_respect_manual_interrupt,
            auto_continue_backoff_factor,
            auto_continue_backoff_max_minutes,
        );
        self.update_message_queue_seconds(settings.terminal_message_queue_seconds());
        let now = current_timestamp_millis();
        let cleanup_dirty = self.cleanup_sessions(None);
        let session_ids = {
            let state = crate::lock_or_recover!(self.state.read());
            let mut session_ids: Vec<String> = state.sessions_by_id.keys().cloned().collect();
            sort_session_ids_by_recent_activity(&state, &mut session_ids);
            session_ids
        };
        let (mut sessions, updated) = self.collect_session_infos_without_manager_lock(
            &self.env_snapshot.workspace_root,
            &self.env_snapshot.display_root,
            session_ids,
            error_line_limit,
            &error_keywords,
            &auto_continue_time_patterns,
            auto_continue_respect_manual_interrupt,
        );
        self.backfill_zhipu_quota_reset_times_for_sessions(&mut sessions);
        let glm_session_ids = collect_glm_quota_preflight_session_ids(&sessions, api_presets);
        ErrorAutoContinueScanPrepared {
            now,
            active_window_allows_immediate,
            immediate_auto_continue_enabled,
            agy_auto_switch_enabled,
            error_line_limit,
            error_keywords,
            keyword_actions,
            auto_continue_time_patterns,
            interval_seconds,
            auto_continue_respect_manual_interrupt,
            cleanup_dirty,
            updated,
            sessions,
            glm_session_ids,
        }
    }

    fn finish_error_auto_continue_scan(
        &self,
        prepared: ErrorAutoContinueScanPrepared,
        quota_preflight_blocked: HashSet<String>,
        codebuddy: &crate::codebuddy::CodeBuddyManager,
        agy: &crate::agy::Manager,
        qoder: &crate::qoder::QoderManager,
    ) {
        let ErrorAutoContinueScanPrepared {
            now,
            active_window_allows_immediate,
            immediate_auto_continue_enabled,
            agy_auto_switch_enabled,
            error_line_limit,
            error_keywords,
            keyword_actions,
            auto_continue_time_patterns,
            interval_seconds,
            auto_continue_respect_manual_interrupt,
            cleanup_dirty,
            updated,
            mut sessions,
            glm_session_ids: _,
        } = prepared;

        account_rotation::prune_exhausted_sessions(&sessions);
        account_rotation::schedule(
            self,
            codebuddy,
            agy,
            qoder,
            &sessions,
            immediate_auto_continue_enabled,
            agy_auto_switch_enabled,
            active_window_allows_immediate,
        );
        account_rotation::suppress_deferred_reset_times(&mut sessions, agy_auto_switch_enabled);
        let auto_continue_schedules = collect_terminal_auto_continue_schedules(&sessions, now);
        let active_error_signatures = self.active_session_error_signatures(&sessions);
        // 取消标记只在该会话的同一错误签名仍可见时保留；顺手清掉业务字段
        // 已空且锁无外部持有的条目。
        crate::lock_or_recover!(self.per_session_runtime.lock()).retain(|session_id, entry| {
            let active = active_error_signatures.get(session_id).map(String::as_str);
            entry
                .canceled_signatures
                .retain(|signature| Some(signature.as_str()) == active);
            !entry.prunable()
        });
        let dirty = cleanup_dirty || updated;
        let should_notify = dirty && should_notify_session_list_sync(cleanup_dirty, updated);
        if dirty {
            self.persist_state();
        }

        if should_notify {
            self.notify_session_list_changed("synced", "");
        }
        let canceled_signatures: HashMap<String, HashSet<String>> =
            crate::lock_or_recover!(self.per_session_runtime.lock())
                .iter()
                .filter(|(_, entry)| !entry.canceled_signatures.is_empty())
                .map(|(session_id, entry)| (session_id.clone(), entry.canceled_signatures.clone()))
                .collect();
        let auto_continue_schedules = auto_continue_schedules
            .into_iter()
            .filter(|(session_id, schedule)| {
                !canceled_signatures
                    .get(session_id)
                    .is_some_and(|signatures| signatures.contains(&schedule.signature))
            })
            .collect();
        self.cancel_auto_continue_tasks_for_working_sessions(&sessions);
        self.cancel_deferred_auto_continue_tasks(&sessions, agy_auto_switch_enabled);
        self.schedule_auto_continue_tasks(
            auto_continue_schedules,
            error_line_limit,
            &error_keywords,
            &auto_continue_time_patterns,
            interval_seconds,
            auto_continue_respect_manual_interrupt,
        );
        self.prune_error_auto_continue_records(&sessions);
        self.prune_auto_continue_last_sent_at(&sessions);
        self.prune_last_message_received_at(&sessions);
        let _ = self.flush_idle_coalesced_scheduled_inputs(&sessions, now);
        self.scan_completed_auto_compact_sessions(&sessions, now);

        if !immediate_auto_continue_enabled || !active_window_allows_immediate {
            let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
            for entry in runtime.values_mut() {
                entry.error_auto_continue = None;
            }
            runtime.retain(|_, entry| !entry.prunable());
            return;
        }

        for session in sessions {
            if quota_preflight_blocked.contains(&session.id) {
                continue;
            }
            self.maybe_send_error_auto_continue(&session, interval_seconds, now, &keyword_actions);
        }
    }

    async fn backfill_glm_model_quota_reset_times(
        &self,
        sessions: &mut [TerminalSessionInfo],
        glm_session_ids: HashSet<String>,
        api_presets: &[auth_core::StoredApiPreset],
    ) -> HashSet<String> {
        if glm_session_ids.is_empty() {
            return HashSet::new();
        }

        let now_millis = current_timestamp_millis();
        let cached_fresh = self
            .quota_reset_cache
            .get_latest_zhipu_reset()
            .as_deref()
            .and_then(|reset| terminal_auto_continue_due_millis(reset, now_millis))
            .is_some();

        let preflight_status = if cached_fresh {
            None
        } else {
            let app_dir = self
                .state_file
                .parent()
                .unwrap_or(std::path::Path::new("."))
                .to_path_buf();
            let quota_config = match tokio::task::spawn_blocking(move || {
                crate::quota::QuotaConfigManager::load(&app_dir)
            })
            .await
            {
                Ok(quota_manager) => Some(quota_manager.snapshot().await),
                Err(error) => {
                    warn!(%error, "terminal auto-continue quota config load failed");
                    None
                }
            };
            Some(
                crate::quota::refresh_zhipu_quota_reset_cache_with_quota_config(
                    api_presets,
                    &self.quota_reset_cache,
                    quota_config.as_ref(),
                )
                .await,
            )
        };
        if let Some(crate::quota::ZhipuQuotaPreflightStatus::Unavailable) = preflight_status {
            return HashSet::new();
        }

        let reset_at = self.quota_reset_cache.get_latest_zhipu_reset();
        for session in sessions.iter_mut() {
            if glm_session_ids.contains(&session.id) {
                let session_reset = self
                    .zhipu_quota_reset_for_session(
                        &session.codex_api_preset_name,
                        &session.codex_api_base_url,
                    )
                    .or_else(|| reset_at.clone());
                if let Some(reset) = session_reset {
                    session.activity_error_auto_continue_at = Some(reset);
                }
            }
        }
        if reset_at.is_some()
            || matches!(preflight_status, Some(crate::quota::ZhipuQuotaPreflightStatus::Available))
        {
            HashSet::new()
        } else {
            glm_session_ids
        }
    }

    fn prune_error_auto_continue_records(&self, sessions: &[TerminalSessionInfo]) {
        let active_error_keys = sessions
            .iter()
            .filter(|session| terminal_session_is_error_state(session))
            .filter_map(|session| {
                let signature = session.activity_error_signature.as_deref()?.trim();
                (!signature.is_empty()).then(|| (session.id.clone(), signature.to_string()))
            })
            .collect::<HashMap<_, _>>();
        // Keep a compact marker while the same recovery is still in flight or
        // the original error remains visible. Otherwise a compact-induced
        // "working" snapshot would erase the marker before the error reappears.
        let compact_in_progress_ids = sessions
            .iter()
            .filter(|session| {
                session.busy
                    || matches!(
                        session.activity_state.as_str(),
                        "working" | "recent_output" | "building" | "agent" | "orphaned_agent"
                    )
            })
            .map(|session| session.id.clone())
            .collect::<HashSet<_>>();
        let active_error_ids = sessions
            .iter()
            .filter(|session| terminal_session_is_error_state(session))
            .map(|session| session.id.clone())
            .collect::<HashSet<_>>();
        let active_session_ids = sessions
            .iter()
            .map(|session| session.id.clone())
            .collect::<HashSet<_>>();

        // 合并后两张表的 retain 落在同一 map 锁内逐条清理，空条目一并移除。
        crate::lock_or_recover!(self.per_session_runtime.lock()).retain(|session_id, entry| {
            entry.auto_compact_signature =
                entry.auto_compact_signature.take().filter(|signature| {
                    match active_error_keys.get(session_id) {
                        Some(current) => current == signature,
                        None => compact_in_progress_ids.contains(session_id),
                    }
                });
            if !(active_session_ids.contains(session_id) && active_error_ids.contains(session_id)) {
                entry.error_auto_continue = None;
            }
            !entry.prunable()
        });
    }

    fn prune_auto_continue_last_sent_at(&self, sessions: &[TerminalSessionInfo]) {
        let active_session_ids = sessions
            .iter()
            .map(|session| session.id.clone())
            .collect::<HashSet<_>>();
        let now = current_timestamp_millis();
        let max_retention_millis = self
            .auto_continue_backoff_max_millis
            .load(Ordering::Relaxed)
            .saturating_add(
                self.auto_continue_interval_seconds
                    .load(Ordering::Relaxed)
                    .saturating_mul(1000),
            );
        crate::lock_or_recover!(self.per_session_runtime.lock()).retain(|session_id, entry| {
            if entry.auto_continue_last_sent_at.is_some_and(|sent_at| {
                !active_session_ids.contains(session_id)
                    || now.saturating_sub(sent_at) > max_retention_millis
            }) {
                entry.auto_continue_last_sent_at = None;
            }
            !entry.prunable()
        });
    }

    pub(crate) fn prune_last_message_received_at(&self, sessions: &[TerminalSessionInfo]) {
        let active_session_ids: HashSet<&str> =
            sessions.iter().map(|session| session.id.as_str()).collect();
        let now = current_timestamp_millis();
        let mut map = crate::lock_or_recover!(self.last_message_received_at.lock());
        map.retain(|session_id, received_at| {
            active_session_ids.contains(session_id.as_str())
                && *received_at <= now
                && now.saturating_sub(*received_at)
                    < scheduled_input::DEFAULT_SCHEDULED_COALESCE_WINDOW_MILLIS
        });
    }

    fn update_auto_continue_runtime_policy(
        &self,
        interval_seconds: u32,
        respect_manual_interrupt: bool,
        backoff_factor: f64,
        backoff_max_minutes: u32,
    ) {
        self.auto_continue_interval_seconds
            .store(u64::from(interval_seconds.max(1)), Ordering::Relaxed);
        self.auto_continue_backoff_factor
            .store((backoff_factor.clamp(1.0, 10.0) * 1000.0) as u64, Ordering::Relaxed);
        self.auto_continue_backoff_max_millis
            .store(u64::from(backoff_max_minutes.clamp(1, 1440)) * 60 * 1000, Ordering::Relaxed);
        self.auto_continue_respect_manual_interrupt
            .store(respect_manual_interrupt, Ordering::Relaxed);
    }

    fn maybe_send_error_auto_continue(
        &self,
        session: &TerminalSessionInfo,
        interval_seconds: u32,
        now: u64,
        keyword_actions: &[TerminalErrorKeywordAction],
    ) {
        if account_rotation::owns_error(session)
            || account_rotation::recovering(&session.id)
            || session
                .activity_error_keyword
                .as_deref()
                .is_some_and(account_rotation::exhaustion_keyword)
            || !terminal_session_is_error_state(session)
            || session.activity_error_input_queued
        {
            return;
        }
        let Some(error_key) = terminal_session_error_continue_key(session) else {
            return;
        };
        let reset_at = session
            .activity_error_auto_continue_at
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string();
        if !reset_at.is_empty() {
            self.remember_error_auto_continue_record(&session.id, error_key, now, reset_at);
            return;
        }

        let existing = crate::lock_or_recover!(self.per_session_runtime.lock())
            .get(&session.id)
            .and_then(|entry| entry.error_auto_continue.clone());

        if session.activity_error_continue_sent
            && existing
                .as_ref()
                .is_none_or(|record| record.key != error_key)
        {
            // A continue was already sent for a previous error key; the error
            // has now changed to a new one. Reset the backoff counter to 1.
            self.remember_error_auto_continue_record(
                &session.id,
                error_key.clone(),
                now,
                String::new(),
            );
            crate::lock_or_recover!(self.per_session_runtime.lock())
                .entry(session.id.clone())
                .or_default()
                .auto_continue_last_sent_at
                .get_or_insert(now);
            return;
        }

        // Backoff: increment the consecutive attempt counter for the same
        // error key and grow the effective interval so repeated identical
        // failures retry progressively more slowly.
        let same_key = existing
            .as_ref()
            .is_some_and(|record| record.key == error_key);
        let consecutive_attempts = if same_key {
            existing
                .as_ref()
                .map(|record| record.consecutive_attempts.saturating_add(1))
                .unwrap_or(1)
        } else {
            1
        };
        self.remember_error_auto_continue_record_with_attempts(
            &session.id,
            error_key.clone(),
            now,
            String::new(),
            consecutive_attempts,
        );
        let base_interval_millis = u64::from(interval_seconds.max(1)) * 1000;
        let backoff_factor =
            self.auto_continue_backoff_factor.load(Ordering::Relaxed) as f64 / 1000.0;
        let backoff_max_millis = self
            .auto_continue_backoff_max_millis
            .load(Ordering::Relaxed);
        let effective_interval_millis = auto_continue_backoff_interval_millis(
            base_interval_millis,
            consecutive_attempts,
            backoff_factor,
            backoff_max_millis,
        );
        // Look up the configured action for the matched keyword.
        let matched_keyword = session
            .activity_error_keyword
            .as_deref()
            .unwrap_or("")
            .trim();
        let action = if terminal_error_keyword_is_payload_too_large(matched_keyword) {
            settings_core::TERMINAL_ERROR_KEYWORD_ACTION_COMPACT_THEN_CONTINUE.to_string()
        } else {
            resolve_terminal_error_keyword_action(matched_keyword, keyword_actions)
        };
        let outcome = match action.as_str() {
            "compact_then_continue" if session.activity_error_continue_sent => {
                // The same error is still visible after a retry. Do not race
                // the in-flight turn with another /compact command.
                Ok(TerminalAutoContinueSendOutcome::NotEligible)
            }
            "compact_then_continue" => {
                let signature = session
                    .activity_error_signature
                    .as_deref()
                    .unwrap_or_default()
                    .trim();
                if signature.is_empty() {
                    return;
                }
                self.send_session_auto_compact(&session.id, signature, effective_interval_millis)
            }
            "mark_only" => Ok(TerminalAutoContinueSendOutcome::NotEligible),
            _ => self.send_session_auto_continue(&session.id, effective_interval_millis),
        };
        match outcome {
            Ok(TerminalAutoContinueSendOutcome::CompactSent) => {
                let _ = self.event_sender.send(TerminalManagerEvent::Toast {
                    session_id: session.id.clone(),
                    message: format!(
                        "检测到终端“{}”上下文窗口已满，已发送 /compact。",
                        session.name
                    ),
                    tone: "ok".to_string(),
                });
                self.notify_session_list_changed("auto_continue", &session.id);
            }
            Ok(TerminalAutoContinueSendOutcome::Sent) => {
                let keyword = session
                    .activity_error_keyword
                    .as_deref()
                    .unwrap_or("错误")
                    .trim();
                let message = if keyword.is_empty() {
                    format!("检测到终端“{}”错误，已发送“继续”。", session.name)
                } else {
                    format!("检测到终端“{}”错误“{}”，已发送“继续”。", session.name, keyword)
                };
                let _ = self.event_sender.send(TerminalManagerEvent::Toast {
                    session_id: session.id.clone(),
                    message,
                    tone: "ok".to_string(),
                });
                self.notify_session_list_changed("auto_continue", &session.id);
            }
            Ok(TerminalAutoContinueSendOutcome::Cooldown { .. })
            | Ok(TerminalAutoContinueSendOutcome::NotEligible) => {}
            Err(error) => {
                self.forget_error_auto_continue_record_if_matches(&session.id, &error_key);
                warn!("terminal error auto-continue failed for {}: {error}", session.id);
            }
        }
    }

    fn remember_error_auto_continue_record(
        &self,
        session_id: &str,
        key: String,
        sent_at_millis: u64,
        reset_at: String,
    ) {
        // Preserve any existing backoff counter when only refreshing the
        // reset_at timestamp; a quota reset time does not clear the error.
        // 读取与写回在同一临界区完成（合并前是两把锁的 check-then-act）。
        let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
        let entry = runtime.entry(session_id.to_string()).or_default();
        let consecutive_attempts = entry
            .error_auto_continue
            .as_ref()
            .filter(|record| record.key == key)
            .map(|record| record.consecutive_attempts)
            .unwrap_or(0);
        entry.error_auto_continue = Some(TerminalErrorAutoContinueRecord {
            key,
            sent_at_millis,
            reset_at,
            consecutive_attempts,
        });
    }

    fn remember_error_auto_continue_record_with_attempts(
        &self,
        session_id: &str,
        key: String,
        sent_at_millis: u64,
        reset_at: String,
        consecutive_attempts: u32,
    ) {
        crate::lock_or_recover!(self.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .error_auto_continue = Some(TerminalErrorAutoContinueRecord {
            key,
            sent_at_millis,
            reset_at,
            consecutive_attempts,
        });
    }

    fn forget_error_auto_continue_record_if_matches(&self, session_id: &str, key: &str) {
        let mut runtime = crate::lock_or_recover!(self.per_session_runtime.lock());
        if let Some(entry) = runtime.get_mut(session_id)
            && entry
                .error_auto_continue
                .as_ref()
                .is_some_and(|record| record.key == key)
        {
            entry.error_auto_continue = None;
            if entry.prunable() {
                runtime.remove(session_id);
            }
        }
    }

    fn persist_auto_continue_tasks_locked(
        &self,
        tasks: &HashMap<String, TerminalAutoContinueTask>,
    ) {
        let registry = StoredTerminalAutoContinueScheduleRegistry {
            tasks: tasks.values().cloned().collect(),
        };
        if let Err(error) =
            persist_terminal_auto_continue_registry(&self.auto_continue_file, &registry)
        {
            warn!(
                "persist terminal auto-continue registry failed {}: {error}",
                self.auto_continue_file.display()
            );
        }
    }

    fn notify_session_list_changed(
        &self,
        action: impl Into<String>,
        session_id: impl Into<String>,
    ) {
        let _ = self
            .event_sender
            .send(TerminalManagerEvent::SessionListChanged {
                action: action.into(),
                session_id: session_id.into(),
            });
    }
}

struct ErrorAutoContinueScanPrepared {
    now: u64,
    active_window_allows_immediate: bool,
    immediate_auto_continue_enabled: bool,
    agy_auto_switch_enabled: bool,
    error_line_limit: u32,
    error_keywords: Vec<String>,
    keyword_actions: Vec<TerminalErrorKeywordAction>,
    auto_continue_time_patterns: Vec<String>,
    interval_seconds: u32,
    auto_continue_respect_manual_interrupt: bool,
    cleanup_dirty: bool,
    updated: bool,
    sessions: Vec<TerminalSessionInfo>,
    glm_session_ids: HashSet<String>,
}

fn collect_glm_quota_preflight_session_ids(
    sessions: &[TerminalSessionInfo],
    api_presets: &[auth_core::StoredApiPreset],
) -> HashSet<String> {
    let agent_detector = TerminalAgentDetector::new();
    collect_glm_quota_preflight_session_ids_with_probe(sessions, api_presets, |session_id| {
        let output = capture_tmux_recent_pane_snapshot(session_id).ok()?;
        let live_preset_id = agent_detector.api_preset_id(session_id);
        Some((output, live_preset_id))
    })
}

fn collect_glm_quota_preflight_session_ids_with_probe<F>(
    sessions: &[TerminalSessionInfo],
    api_presets: &[auth_core::StoredApiPreset],
    mut probe_session: F,
) -> HashSet<String>
where
    F: FnMut(&str) -> Option<(Vec<u8>, Option<String>)>,
{
    sessions
        .iter()
        .filter(|session| terminal_quota_retry_needs_glm_plan(session))
        .filter_map(|session| {
            if session.model_family.eq_ignore_ascii_case("glm")
                || session.model_family.to_ascii_lowercase().contains("glm")
            {
                return Some(session.id.clone());
            }
            let (output, live_preset_id) = probe_session(&session.id)?;
            let live_api_base_url = live_preset_id.and_then(|id| {
                api_presets
                    .iter()
                    .find(|preset| preset.id == id)
                    .map(|preset| preset.base_url.as_str())
            });
            terminal_quota_preflight_uses_zhipu_provider(
                &session.codex_api_base_url,
                live_api_base_url,
                &String::from_utf8_lossy(&output),
            )
            .then(|| session.id.clone())
        })
        .collect::<HashSet<_>>()
}

#[cfg(test)]
pub(super) fn rename_session_for_test(
    state: &mut TerminalState,
    session_id: &str,
    next_name: &str,
) -> Result<StoredTerminalSession> {
    let name = normalize_session_name(next_name)?;
    let stored = state
        .sessions_by_id
        .get(session_id)
        .cloned()
        .with_context(|| format!("会话 `{session_id}` 不存在"))?;
    ensure_unique_session_name_locked(state, &name, Some(session_id))?;
    let mut previous_names = stored.previous_names.clone();
    if stored.name != name && !previous_names.iter().any(|old| old == &stored.name) {
        previous_names.push(stored.name.clone());
    }
    let updated = StoredTerminalSession {
        name,
        previous_names,
        manually_renamed: true,
        ..stored
    };
    state
        .sessions_by_id
        .insert(session_id.to_string(), updated.clone());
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
    Ok(updated)
}

#[cfg(test)]
pub(super) fn resolve_session_target_for_test(
    state: &mut TerminalState,
    target: &str,
    path: Option<&Path>,
) -> Result<(String, String)> {
    let direct = state
        .sessions_by_id
        .get(target)
        .filter(|session| path.is_none_or(|path| session.path == path))
        .map(|session| (session.id.clone(), session.name.clone()));
    if let Some(match_by_id) = direct {
        return Ok(match_by_id);
    }

    let matches = state
        .sessions_by_id
        .values()
        .filter(|session| session.name == target)
        .filter(|session| path.is_none_or(|path| session.path == path))
        .map(|session| (session.id.clone(), session.name.clone()))
        .collect::<Vec<_>>();
    if matches.is_empty() {
        if let Some(session_id) = state.previous_terminal_names.get(target).cloned() {
            if let Some(session) = state.sessions_by_id.get(&session_id) {
                if path.is_none_or(|path| session.path == path) {
                    return Ok((session.id.clone(), session.name.clone()));
                }
            }
        }
    }
    match matches.as_slice() {
        [single] => Ok(single.clone()),
        [] => anyhow::bail!("terminal session not found"),
        _ => anyhow::bail!("terminal name `{target}` is ambiguous; pass session_id or path"),
    }
}

/// Reap legacy tmux attach clients that outlived their `TerminalSession`
/// handle. The filter is intentionally narrow: only direct children of this
/// webClx process, in zombie state, whose command name is exactly `tmux: client`
/// are eligible. Other child processes remain owned by their normal wait path.
#[cfg(target_os = "linux")]
fn reap_direct_tmux_client_zombies() {
    let parent_pid = std::process::id();
    let children_path = format!("/proc/{parent_pid}/task/{parent_pid}/children");
    let Ok(children) = fs::read_to_string(children_path) else {
        return;
    };

    for pid in children
        .split_whitespace()
        .filter_map(|value| value.parse::<u32>().ok())
    {
        let stat_path = format!("/proc/{pid}/stat");
        let Ok(stat) = fs::read_to_string(stat_path) else {
            continue;
        };
        let Some((comm, state, ppid)) = parse_proc_stat_identity(&stat) else {
            continue;
        };
        if ppid != parent_pid || state != 'Z' || comm != "tmux: client" {
            continue;
        }

        let mut status = 0;
        let result = unsafe { libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG) };
        if result == pid as libc::pid_t {
            info!(pid, "reaped legacy tmux client zombie");
        } else if result < 0 {
            let error = std::io::Error::last_os_error();
            if error.raw_os_error() != Some(libc::ECHILD) {
                warn!(pid, "failed to reap legacy tmux client zombie: {error}");
            }
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn reap_direct_tmux_client_zombies() {}

#[cfg(target_os = "linux")]
fn parse_proc_stat_identity(stat: &str) -> Option<(String, char, u32)> {
    let open = stat.find('(')?;
    let close = stat.rfind(") ")?;
    if close <= open {
        return None;
    }
    let comm = stat[open + 1..close].to_string();
    let mut fields = stat[close + 2..].split_whitespace();
    let state = fields.next()?.chars().next()?;
    let ppid = fields.next()?.parse().ok()?;
    Some((comm, state, ppid))
}

pub(super) fn parse_codex_model_provider(snapshot: &[u8]) -> Option<String> {
    String::from_utf8_lossy(snapshot)
        .lines()
        .filter_map(|line| {
            let line = line.trim().trim_matches('│').trim();
            let value = line.strip_prefix("Model provider:")?.trim();
            let value =
                value.trim_matches(|character: char| character == '│' || character.is_whitespace());
            (!value.is_empty()).then(|| value.to_string())
        })
        .last()
}

fn codex_model_provider_line_count(snapshot: &[u8]) -> usize {
    String::from_utf8_lossy(snapshot)
        .lines()
        .filter(|line| line.contains("Model provider:"))
        .count()
}

pub(super) fn split_codex_model_provider(provider: &str) -> (String, String) {
    let provider = provider.trim();
    for separator in [" - https://", " - http://"] {
        if let Some(index) = provider.find(separator) {
            let preset_name = provider[..index].trim().to_string();
            let base_url = provider[index + 3..].trim().to_string();
            return (preset_name, base_url);
        }
    }
    (provider.to_string(), String::new())
}

/// 已从目标输入框取出、等投递完成后按原文放回的用户草稿。
struct ComposerDraftStash {
    session_id: String,
    agent: ComposerAgent,
    lines: Vec<String>,
}

/// 草稿隔离的显式结果：让调用方能区分“没有草稿”、“认不出界面”与“清空失败”。
enum ComposerDraftIsolation {
    /// 输入框为空，没有需要处理的草稿。
    Clear,
    /// 草稿已暂存并清空，正文提交后需要还原。
    Stashed(ComposerDraftStash),
    /// 认不出 Agent 或输入框，无法证明操作安全。
    Unrecognized,
    /// 草稿清空失败，原文已放入 tmux 恢复缓冲区。
    ClearFailed,
}

pub(super) fn prepare_terminal_message_body(data: &str, bracketed_paste: bool) -> String {
    if !bracketed_paste || data.trim_start().starts_with('/') {
        return data.to_string();
    }
    let prepared = data.replace("\r\n", "\r").replace('\n', "\r");
    format!("\u{1b}[200~{prepared}\u{1b}[201~")
}

pub(super) fn terminal_message_paste_settle_delay(data: &str, bracketed_paste: bool) -> Duration {
    if data.trim_start().starts_with('/') {
        return Duration::from_millis(TERMINAL_SLASH_COMMAND_ENTER_DELAY_MS);
    }
    if !bracketed_paste || data.is_empty() {
        return Duration::from_millis(120);
    }
    let length_delay_ms = (data.len() as u64 / 4).min(1_400);
    Duration::from_millis(600 + length_delay_ms)
}

pub(super) fn terminal_message_delivery_count(
    entries: &[TerminalInputHistoryEntry],
    delivery_id: &str,
) -> usize {
    if delivery_id.is_empty() {
        return 0;
    }
    entries
        .iter()
        .filter(|entry| entry.text.contains(delivery_id))
        .count()
}

pub(super) fn terminal_message_delivery_confirmed(
    entries: Option<&[TerminalInputHistoryEntry]>,
    delivery_id: &str,
    delivery_baseline: usize,
) -> bool {
    entries.is_some_and(|entries| {
        terminal_message_delivery_count(entries, delivery_id) > delivery_baseline
    })
}

fn auto_continue_crontab_has_stale_due_markers(
    session_id: &str,
    schedule: &TerminalAutoContinueSchedule,
) -> bool {
    let Ok(current) = current_crontab() else {
        return true;
    };
    let due_marker_prefix = terminal_auto_continue_due_marker_prefix(session_id);
    let expected_due_marker = terminal_auto_continue_due_marker(
        session_id,
        &schedule.signature,
        schedule.due_at_millis / 1000,
    );
    let due_lines = current
        .lines()
        .filter(|line| line.contains(&due_marker_prefix))
        .collect::<Vec<_>>();
    due_lines.len() != 1
        || due_lines
            .iter()
            .any(|line| line.trim() != expected_due_marker)
}

fn load_terminal_auto_continue_tasks(
    auto_continue_file: &Path,
) -> HashMap<String, TerminalAutoContinueTask> {
    let registry = match load_terminal_auto_continue_registry(auto_continue_file) {
        Ok(registry) => registry,
        Err(error) => {
            warn!(
                "load terminal auto-continue registry failed {}, fallback to empty state: {error}",
                auto_continue_file.display()
            );
            return HashMap::new();
        }
    };
    registry
        .tasks
        .into_iter()
        .filter(|task| !task.session_id.trim().is_empty())
        .filter(|task| !task.schedule.signature.trim().is_empty())
        .map(|mut task| {
            if task.backend_due_at_millis == 0 {
                task.backend_due_at_millis = task.schedule.due_at_millis;
            }
            (task.session_id.clone(), task)
        })
        .collect()
}

pub(in crate::terminal) fn terminal_pending_build_request_is_current(
    request: &TerminalPendingBuildRequest,
    now_millis: u64,
) -> bool {
    !request.request_id.trim().is_empty()
        && !request.session_id.trim().is_empty()
        && (now_millis < request.queued_at_millis
            || now_millis.saturating_sub(request.queued_at_millis)
                <= TERMINAL_PENDING_BUILD_MAX_AGE_MS)
}

fn load_terminal_auto_compact_settings(path: &Path) -> super::TerminalAutoCompactSettings {
    if !path.exists() {
        return super::TerminalAutoCompactSettings::default();
    }
    match fs::read(path)
        .with_context(|| format!("cannot read {}", path.display()))
        .and_then(|content| {
            serde_json::from_slice::<super::TerminalAutoCompactSettings>(&content)
                .with_context(|| format!("cannot parse {}", path.display()))
        }) {
        Ok(settings) => settings.normalized(),
        Err(error) => {
            warn!(
                "load terminal auto compact settings failed {}, fallback to default: {error}",
                path.display()
            );
            super::TerminalAutoCompactSettings::default()
        }
    }
}

fn persist_terminal_auto_compact_settings(
    path: &Path,
    settings: &super::TerminalAutoCompactSettings,
) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let content = serde_json::to_vec_pretty(settings)
        .context("cannot encode terminal auto compact settings")?;
    fs::write(path, content).with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

pub(in crate::terminal) fn load_terminal_pending_build_requests(
    pending_build_file: &Path,
) -> HashMap<String, TerminalPendingBuildRequest> {
    if !pending_build_file.exists() {
        return HashMap::new();
    }
    let registry = match fs::read(pending_build_file)
        .with_context(|| format!("cannot read {}", pending_build_file.display()))
        .and_then(|content| {
            serde_json::from_slice::<StoredTerminalPendingBuildRegistry>(&content)
                .with_context(|| format!("cannot parse {}", pending_build_file.display()))
        }) {
        Ok(registry) => registry,
        Err(error) => {
            warn!(
                "load terminal pending build registry failed {}, fallback to empty state: {error}",
                pending_build_file.display()
            );
            return HashMap::new();
        }
    };
    let now = current_timestamp_millis();
    registry
        .requests
        .into_iter()
        .filter(|request| terminal_pending_build_request_is_current(request, now))
        .map(|request| (request.request_id.clone(), request))
        .collect()
}

pub(in crate::terminal) fn persist_terminal_pending_build_registry(
    pending_build_file: &Path,
    registry: &StoredTerminalPendingBuildRegistry,
) -> Result<()> {
    if let Some(parent) = pending_build_file.parent() {
        fs::create_dir_all(parent)?;
    }
    let content = serde_json::to_vec_pretty(registry)
        .context("cannot encode terminal pending build registry")?;
    fs::write(pending_build_file, content)
        .with_context(|| format!("cannot write {}", pending_build_file.display()))?;
    Ok(())
}

fn load_terminal_auto_continue_registry(
    auto_continue_file: &Path,
) -> Result<StoredTerminalAutoContinueScheduleRegistry> {
    if !auto_continue_file.exists() {
        return Ok(StoredTerminalAutoContinueScheduleRegistry { tasks: Vec::new() });
    }
    let content = fs::read(auto_continue_file).with_context(|| {
        format!("cannot read terminal auto-continue registry {}", auto_continue_file.display())
    })?;
    let registry = serde_json::from_slice(&content).with_context(|| {
        format!("cannot parse terminal auto-continue registry {}", auto_continue_file.display())
    })?;
    Ok(registry)
}

fn persist_terminal_auto_continue_registry(
    auto_continue_file: &Path,
    registry: &StoredTerminalAutoContinueScheduleRegistry,
) -> Result<()> {
    if let Some(parent) = auto_continue_file.parent() {
        fs::create_dir_all(parent)?;
    }
    let content = serde_json::to_vec_pretty(registry)
        .context("cannot encode terminal auto-continue registry")?;
    fs::write(auto_continue_file, content).with_context(|| {
        format!("cannot write terminal auto-continue registry {}", auto_continue_file.display())
    })
}

fn terminal_session_is_working_state(session: &TerminalSessionInfo) -> bool {
    matches!(
        session.activity_state.as_str(),
        "working" | "compacting" | "building" | "recent_output"
    )
}

fn auto_continue_task_matches(
    current: Option<&TerminalAutoContinueTask>,
    schedule: &TerminalAutoContinueSchedule,
    error_line_limit: u32,
    auto_continue_interval_seconds: u32,
    auto_continue_respect_manual_interrupt: bool,
    error_keywords: &[String],
    auto_continue_time_patterns: &[String],
) -> bool {
    current.is_some_and(|current| {
        current.schedule.signature == schedule.signature
            && current.schedule.keyword == schedule.keyword
            && current.schedule.reset_at == schedule.reset_at
            && current.error_line_limit == error_line_limit
            && current.auto_continue_interval_seconds == auto_continue_interval_seconds
            && current.auto_continue_respect_manual_interrupt
                == auto_continue_respect_manual_interrupt
            && current.error_keywords == error_keywords
            && current.auto_continue_time_patterns == auto_continue_time_patterns
    })
}

fn terminal_auto_continue_marker_parts(marker: &str) -> Option<(String, String)> {
    let body = marker
        .trim()
        .strip_prefix(TERMINAL_AUTO_CONTINUE_CRON_MARKER_PREFIX)?
        .strip_prefix(':')?;
    let (session_id, signature) = body.split_once(':')?;
    if session_id.trim().is_empty() || signature.trim().is_empty() {
        return None;
    }
    Some((session_id.to_string(), signature.to_string()))
}

/// Resolve the configured action for a matched error keyword. Matches case-
/// insensitively after whitespace-normalization; keywords without an explicit
/// rule default to "continue".
fn resolve_terminal_error_keyword_action(
    keyword: &str,
    actions: &[TerminalErrorKeywordAction],
) -> String {
    let normalized = keyword
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase();
    actions
        .iter()
        .find(|action| {
            action
                .keyword
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase()
                == normalized
        })
        .map(|action| action.action.clone())
        .unwrap_or_else(settings_core::default_terminal_error_keyword_action)
}

fn terminal_continue_command_text(text: &str) -> bool {
    normalize_scheduled_input_text(text).trim() == TERMINAL_CONTINUE_COMMAND
}
pub(super) fn refresh_auto_session_names_locked(state: &mut TerminalState) -> bool {
    let mut paths: Vec<PathBuf> = state.sessions_by_path.keys().cloned().collect();
    paths.sort();
    let mut dirty = false;

    for path in paths {
        dirty |= refresh_auto_session_names_for_path_locked(state, &path);
    }

    dirty
}

pub(super) fn refresh_auto_session_names_for_path_locked(
    state: &mut TerminalState,
    path: &Path,
) -> bool {
    let session_ids = state
        .sessions_by_path
        .get(path)
        .cloned()
        .unwrap_or_default();
    if session_ids.is_empty() {
        return false;
    }

    let mut name_claims = used_auto_session_name_claims(state, path, Some(path));

    let mut dirty = false;
    let mut live_name_updates = Vec::new();
    let mut next_index = 1;
    for session_id in session_ids {
        if let Some(session) = state.sessions_by_id.get_mut(&session_id) {
            if session.manually_renamed {
                continue;
            }

            let start_index = preferred_auto_session_start_index(session, next_index);
            let Some((next_name, used_index)) =
                next_available_auto_session_name(path, start_index, &name_claims)
            else {
                continue;
            };
            next_index = next_index.max(used_index.saturating_add(1));
            if session.name != next_name {
                session.name = next_name.clone();
                live_name_updates.push((session_id.clone(), next_name.clone()));
                dirty = true;
            }

            name_claims.claim_path_name(next_name);
        }
    }

    for (session_id, next_name) in live_name_updates {
        if let Some(session) = state.live_sessions.get(&session_id) {
            session.rename_auto(next_name);
        }
    }

    dirty
}

fn preferred_auto_session_start_index(
    session: &StoredTerminalSession,
    fallback_index: usize,
) -> usize {
    session_name_auto_indices(&session.name)
        .into_iter()
        .next()
        .unwrap_or(fallback_index)
        .max(1)
}

pub(super) fn ensure_unique_session_name_locked(
    state: &TerminalState,
    name: &str,
    excluded_session_id: Option<&str>,
) -> Result<()> {
    // 只有首个数字后缀是工作区自动编号；后续数字通常是日期、版本或任务编号。
    let candidate_auto_index = session_name_auto_indices(name).first().copied();
    let candidate_path = excluded_session_id
        .and_then(|session_id| state.sessions_by_id.get(session_id))
        .map(|session| session.path.as_path());

    for (session_id, session) in &state.sessions_by_id {
        if Some(session_id.as_str()) == excluded_session_id {
            continue;
        }

        if session.name == name {
            anyhow::bail!("名称 `{name}` 已存在，请使用其他名称。");
        }

        if candidate_path == Some(session.path.as_path())
            && candidate_auto_index.is_some()
            && session_name_auto_indices(&session.name).first().copied() == candidate_auto_index
        {
            anyhow::bail!("名称 `{name}` 的自动编号已被 `{}` 占用，请使用其他编号。", session.name);
        }
    }

    Ok(())
}

fn used_auto_session_name_claims(
    state: &TerminalState,
    path: &Path,
    excluded_auto_path: Option<&Path>,
) -> AutoSessionNameClaims {
    let mut claims = AutoSessionNameClaims::default();

    for session in state.sessions_by_id.values() {
        if excluded_auto_path
            .is_some_and(|excluded_path| session.path == excluded_path && !session.manually_renamed)
        {
            continue;
        }

        if session.path == path {
            claims.claim_path_name(session.name.clone());
        } else {
            claims.claim_name(session.name.clone());
        }
    }

    claims
}

#[cfg(test)]
pub(super) fn collect_session_infos_locked(
    state: &mut TerminalState,
    base_dir: &Path,
    display_root: &Path,
    session_ids: Vec<String>,
    error_line_limit: u32,
    error_keywords: &[String],
    auto_continue_time_patterns: &[String],
    auto_continue_respect_manual_interrupt: bool,
) -> (Vec<TerminalSessionInfo>, bool) {
    let live_sessions = session_ids
        .into_iter()
        .map(|session_id| {
            let live_session = state
                .live_sessions
                .get(&session_id)
                .filter(|session| session.is_alive())
                .cloned();
            (session_id, live_session)
        })
        .collect();
    // This test helper has no manager to borrow the shared cache from; a
    // per-call cache still exercises the same probe path.
    let probe_snapshot_cache = Mutex::new(ProbeSnapshotCache::new());
    let probes = collect_session_activity_probes(
        live_sessions,
        error_line_limit,
        error_keywords,
        auto_continue_time_patterns,
        auto_continue_respect_manual_interrupt,
        &probe_snapshot_cache,
    );
    collect_session_infos_from_probes_locked(state, base_dir, display_root, probes)
}

#[derive(Clone)]
pub(super) struct TerminalActivityProbe {
    pub(super) session_id: String,
    pub(super) live_last_output_at: u64,
    pub(super) snapshot_fingerprint: Option<u64>,
    pub(super) snapshot_probe_sequence: u64,
    pub(super) agent_activity: TerminalAgentActivity,
    pub(super) explicit_working_status: bool,
    pub(super) working_status: bool,
    pub(super) compacting_status: bool,
    pub(super) cline_idle_prompt: bool,
    pub(super) codex_idle_prompt: bool,
    pub(super) error_match: Option<TerminalErrorKeywordMatch>,
    pub(super) worked_status: bool,
    pub(super) pending_build: bool,
    pub(super) model_family: String,
}

#[derive(Clone, PartialEq, Eq)]
struct TerminalActivityProbeCacheKey {
    session_ids: Vec<String>,
    error_line_limit: u32,
    error_keywords: Vec<String>,
    auto_continue_time_patterns: Vec<String>,
    auto_continue_respect_manual_interrupt: bool,
}

#[derive(Default)]
pub(super) struct TerminalActivityProbeCache {
    key: Option<TerminalActivityProbeCacheKey>,
    probes: Vec<TerminalActivityProbe>,
    completed_at: Option<Instant>,
}

pub(super) fn collect_session_activity_probes(
    live_sessions: Vec<(String, Option<Arc<TerminalSession>>)>,
    error_line_limit: u32,
    error_keywords: &[String],
    auto_continue_time_patterns: &[String],
    auto_continue_respect_manual_interrupt: bool,
    probe_snapshot_cache: &Mutex<ProbeSnapshotCache>,
) -> Vec<TerminalActivityProbe> {
    if live_sessions.is_empty() {
        return Vec::new();
    }
    let agent_detector = TerminalAgentDetector::new();
    // Reserve observation order before dispatch so thread scheduling cannot
    // change the sequence assigned to each input session.
    let live_sessions: Vec<_> = live_sessions
        .into_iter()
        .map(|(session_id, live_session)| {
            let sequence = TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
            (session_id, live_session, sequence)
        })
        .collect();
    map_activity_probes(&live_sessions, |(session_id, live_session, sequence)| {
        let live_last_output_at = live_session
            .as_ref()
            .map(|session| session.last_output_at())
            .unwrap_or(0);
        let (snapshot, snapshot_fingerprint) = probe_activity_pane_snapshot(
            probe_snapshot_cache,
            session_id,
            live_session.as_ref(),
            error_line_limit,
        );
        // Agent liveness must still be probed every cycle even when the pane
        // snapshot is reused: a process exiting without producing output is a
        // real transition the PTY output stamp cannot observe.
        let agent_activity = agent_detector.detect(&session_id);
        let primary_agent_hint = agent_activity.agents.first().map(|s| s.as_str());
        let mut model_family =
            terminal_model_family_from_snapshot_with_agent(snapshot.as_deref(), primary_agent_hint);
        if model_family.is_empty() {
            if let Some(session) = live_session.as_ref() {
                let name_lower = session.name().to_ascii_lowercase();
                if name_lower.contains("kimi") || name_lower.contains("moonshot") {
                    model_family = "kimi".to_string();
                } else if name_lower.contains("claude")
                    || name_lower.contains("sonnet")
                    || name_lower.contains("opus")
                    || name_lower.contains("haiku")
                {
                    model_family = "claude".to_string();
                } else if name_lower.contains("deepseek") {
                    model_family = "deepseek".to_string();
                } else if name_lower.contains("gpt")
                    || name_lower.contains("openai")
                    || name_lower.contains("astra")
                    || name_lower.contains("sol")
                {
                    model_family = "gpt".to_string();
                } else if name_lower.contains("glm") || name_lower.contains("zhipu") {
                    model_family = "glm".to_string();
                } else if name_lower.contains("gemini") {
                    model_family = "gemini".to_string();
                } else if name_lower.contains("qwen") {
                    model_family = "qwen".to_string();
                }
            }
        }
        let codex_agent_detected = agent_activity
            .agents
            .iter()
            .any(|agent| agent.eq_ignore_ascii_case("codex"));
        let explicit_working_status = snapshot.as_deref().is_some_and(|snapshot| {
            terminal_explicit_working_status_match_from_snapshot(snapshot, 10)
        });
        let working_status = snapshot
            .as_deref()
            .is_some_and(|snapshot| terminal_working_status_match_from_snapshot(snapshot, 10));
        let compacting_status = snapshot.as_deref().is_some_and(|snapshot| {
            terminal_compacting_status_from_snapshot(snapshot, TERMINAL_COMPACTING_LINE_LIMIT)
        });
        let cline_idle_prompt = (!working_status)
            && snapshot
                .as_deref()
                .is_some_and(|snapshot| terminal_cline_idle_prompt_from_snapshot(snapshot, 10));
        let codex_idle_prompt = (!working_status)
            && codex_agent_detected
            && snapshot.as_deref().is_some_and(|snapshot| {
                terminal_codex_idle_prompt_from_snapshot(
                    snapshot,
                    TERMINAL_CODEX_PRESET_LINE_LIMIT as u32,
                )
            });
        let error_match = (!working_status)
            .then(|| {
                terminal_error_keyword_match_from_snapshot(
                    snapshot.as_deref()?,
                    error_line_limit,
                    error_keywords,
                    auto_continue_time_patterns,
                    auto_continue_respect_manual_interrupt,
                )
            })
            .flatten();
        // Codex 预设：部分 provider（如 GLM-5.3）在整个 turn 内都不渲染
        // `Working (… • esc to interrupt)` 行，画面只剩流式消息与 composer，
        // 长工具调用期间会被误判为空闲。这里以“缺少 `Worked for …` 完成行”
        // 判定工作中；错误匹配与压缩态优先，已识别到错误时不改写工作态。
        // 已明确识别为非 Codex（如 AGY/Claude）的终端绝对不套用 Codex 预设。
        let other_agent_detected = agent_activity
            .agents
            .iter()
            .any(|agent| !agent.eq_ignore_ascii_case("codex"));
        let working_status = apply_codex_turn_preset(
            working_status,
            compacting_status,
            error_match.is_some(),
            !other_agent_detected
                && snapshot.as_deref().is_some_and(|snapshot| {
                    terminal_codex_turn_in_progress_from_snapshot(
                        snapshot,
                        TERMINAL_CODEX_PRESET_LINE_LIMIT as u32,
                        codex_agent_detected,
                    )
                }),
        );
        let worked_status = !working_status
            && error_match.is_none()
            && snapshot.as_deref().is_some_and(|snapshot| {
                terminal_worked_status_match_from_snapshot(
                    snapshot,
                    TERMINAL_CODEX_PRESET_LINE_LIMIT as u32,
                )
            });

        TerminalActivityProbe {
            session_id: session_id.clone(),
            live_last_output_at,
            snapshot_fingerprint,
            // Keep assigning the fresh per-scan sequence even for a reused
            // snapshot: observe_terminal_output_locked orders fingerprint
            // observations by this counter, and an identical fingerprint is a
            // no-op there anyway.
            snapshot_probe_sequence: *sequence,
            agent_activity,
            explicit_working_status,
            working_status,
            compacting_status,
            cline_idle_prompt,
            codex_idle_prompt,
            error_match,
            worked_status,
            pending_build: false,
            model_family,
        }
    })
}

/// Resolve the activity-pane snapshot for one probe. tmux pane 更新与
/// attach PTY reader 的观测不同步；输出可能延迟或被初始重绘抑制，因此
/// seq 未变仅是提示，不能作为 pane 未变的证明 — reuse is bounded by
/// `PROBE_SNAPSHOT_MAX_AGE` and pinned to the same attachment instance.
/// Dead/detached sessions have no running reader and always capture; any
/// stale entry is dropped so a later re-attach cannot alias it.
fn probe_activity_pane_snapshot(
    cache: &Mutex<ProbeSnapshotCache>,
    session_id: &str,
    live_session: Option<&Arc<TerminalSession>>,
    error_line_limit: u32,
) -> (Option<Vec<u8>>, Option<u64>) {
    probe_activity_pane_snapshot_with(cache, session_id, live_session, error_line_limit, || {
        capture_tmux_activity_pane_snapshot(session_id, error_line_limit).ok()
    })
}

/// Production seam: the caller supplies the actual pane capture so tests can
/// exercise the real cache decision without a live tmux session.
pub(super) fn probe_activity_pane_snapshot_with(
    cache: &Mutex<ProbeSnapshotCache>,
    session_id: &str,
    live_session: Option<&Arc<TerminalSession>>,
    error_line_limit: u32,
    capture: impl FnOnce() -> Option<Vec<u8>>,
) -> (Option<Vec<u8>>, Option<u64>) {
    let live_alive = live_session.is_some_and(|session| session.is_alive());
    let attachment_started_at = live_session.map(|session| session.attached_at);
    let seq_before = live_session
        .map(|session| session.current_output_seq())
        .unwrap_or(0);
    let reused = {
        let mut cache = crate::lock_or_recover!(cache.lock());
        let reused = match cache.get(session_id) {
            Some(entry)
                if live_alive
                    && seq_before != 0
                    && attachment_started_at == Some(entry.attachment_started_at)
                    && entry.live_output_seq == seq_before
                    && entry.error_line_limit == error_line_limit
                    && entry.captured_at.elapsed() < PROBE_SNAPSHOT_MAX_AGE =>
            {
                Some((entry.snapshot.clone(), entry.snapshot_fingerprint))
            }
            _ => None,
        };
        if reused.is_none() && live_session.is_none() {
            cache.remove(session_id);
        }
        reused
    };
    if let Some(reused) = reused {
        return reused;
    }

    let snapshot = capture();
    let snapshot_fingerprint = snapshot.as_deref().map(terminal_output_fingerprint);
    let seq_after = live_session
        .map(|session| session.current_output_seq())
        .unwrap_or(0);
    let still_alive = live_session.is_some_and(|session| session.is_alive());
    let mut cache = crate::lock_or_recover!(cache.lock());
    if snapshot.is_some()
        && still_alive
        && seq_before != 0
        && seq_before == seq_after
        && let Some(attachment_started_at) = attachment_started_at
    {
        // 只有抓取前后 seq 一致且非 0 的存活 attachment 才写缓存：抓取
        // 期间的输出推进意味着快照不再反映当前 pane。
        cache.insert(
            session_id.to_string(),
            ProbeSnapshotCacheEntry {
                live_output_seq: seq_after,
                attachment_started_at,
                captured_at: Instant::now(),
                error_line_limit,
                snapshot: snapshot.clone(),
                snapshot_fingerprint,
            },
        );
    } else if snapshot.is_none() {
        // 抓取失败清除旧条目：下一轮必须重试，不得复用更旧的快照。
        cache.remove(session_id);
    }
    drop(cache);
    (snapshot, snapshot_fingerprint)
}

pub(super) fn collect_session_infos_from_probes_locked(
    state: &mut TerminalState,
    base_dir: &Path,
    display_root: &Path,
    probes: Vec<TerminalActivityProbe>,
) -> (Vec<TerminalSessionInfo>, bool) {
    let mut sessions = Vec::with_capacity(probes.len());
    let mut dirty = false;

    for probe in probes {
        let activity = terminal_activity_snapshot_from_probe_locked(state, &probe);
        let session_id = &probe.session_id;
        let live_session = state
            .live_sessions
            .get(session_id)
            .filter(|session| session.is_alive())
            .cloned();

        if let Some(stored) = state.sessions_by_id.get_mut(session_id) {
            if let Some(session) = live_session.as_ref() {
                let live_name = session.name();
                if !stored.manually_renamed && stored.name != live_name {
                    stored.name = live_name;
                    dirty = true;
                }

                let live_title = session.title().unwrap_or_default();
                if stored.title != live_title {
                    stored.title = live_title;
                    dirty = true;
                }
            }

            let connected = live_session.is_some();
            sessions.push(stored.info(base_dir, display_root, activity, connected));
        }
    }

    (sessions, dirty)
}

/// Reassemble the production list in the caller's requested order after the
/// activity probe pass. Idle and hidden sessions are deliberately absent from
/// that pass: they still need to be represented in the list, but inspecting
/// their tmux panes or agent processes would make a list refresh pay the cost
/// of sessions the user has explicitly taken out of the active set.
fn merge_session_infos_preserving_order(
    state: &TerminalState,
    base_dir: &Path,
    display_root: &Path,
    session_ids: &[String],
    probed_sessions: Vec<TerminalSessionInfo>,
) -> Vec<TerminalSessionInfo> {
    let mut probed_by_id: HashMap<String, TerminalSessionInfo> = probed_sessions
        .into_iter()
        .map(|session| (session.id.clone(), session))
        .collect();

    session_ids
        .iter()
        .filter_map(|session_id| {
            let stored = state.sessions_by_id.get(session_id)?;
            if stored.idle || stored.hidden {
                let last_output_at = state
                    .output_observations
                    .get(session_id)
                    .map(|observation| observation.last_output_at)
                    .unwrap_or(0);
                let connected = state
                    .live_sessions
                    .get(session_id)
                    .is_some_and(|session| session.is_alive());
                return Some(stored.info(
                    base_dir,
                    display_root,
                    TerminalActivitySnapshot::idle(last_output_at),
                    connected,
                ));
            }

            probed_by_id.remove(session_id)
        })
        .collect()
}

/// Codex 预设只在没有压缩态、且没有识别到错误时生效：
/// 报错面板必须继续走错误/重试状态，不能被“缺少 Worked for 完成行”改写为工作中。
pub(super) fn apply_codex_turn_preset(
    working_status: bool,
    compacting_status: bool,
    error_detected: bool,
    preset_match: bool,
) -> bool {
    working_status || (preset_match && !compacting_status && !error_detected)
}

pub(super) fn terminal_attach_baseline_is_working(snapshot: &[u8]) -> bool {
    terminal_explicit_working_status_match_from_snapshot(snapshot, 10)
        || terminal_codex_turn_in_progress_from_snapshot(
            snapshot,
            TERMINAL_CODEX_PRESET_LINE_LIMIT as u32,
            false,
        )
}

fn terminal_activity_snapshot_from_probe_locked(
    state: &mut TerminalState,
    probe: &TerminalActivityProbe,
) -> TerminalActivitySnapshot {
    let attach_replay = restore_replay_ends_on_working_locked(state, &probe.session_id);
    if attach_replay && probe.explicit_working_status {
        clear_restore_replay_output_locked(state, &probe.session_id);
    }
    let last_output_at = observe_terminal_output_locked(
        state,
        &probe.session_id,
        probe.live_last_output_at,
        probe.snapshot_fingerprint,
        probe.snapshot_probe_sequence,
    );
    // 恢复回放只吸收“重建历史画面”的输出。压缩/错误是确定的真实信号，直接
    // 结束窗口。resume 回放不能用 working 作判据，因为 Codex 的 turn 预设可能
    // 误报；保活 tmux 的 attach 窗口则用 working 放行仍在运行的真实任务输出。
    if probe.compacting_status || probe.error_match.is_some() {
        clear_restore_replay_output_locked(state, &probe.session_id);
    }
    let activity_agent = probe
        .agent_activity
        .is_active()
        .then(|| probe.agent_activity.agents.join("/"))
        .or_else(|| {
            let kw = probe.error_match.as_ref().map(|m| m.keyword.as_str())?;
            if kw.contains("Individual quota reached")
                || kw.contains("Third-party quota reached")
                || kw.contains("exhausted your quota on this model")
                || kw.contains("increase your limits")
                || kw.contains("There was a network issue connecting to the server")
                || kw.contains("Our servers are experiencing high traffic right now")
                || kw.contains("Authentication expired. Please log back in.")
            {
                Some("AGY".to_string())
            } else if kw.contains("您的使用量已超出频率限制") || kw.contains("额度已用尽")
            {
                Some("CodeBuddy".to_string())
            } else {
                None
            }
        });

    // Compaction outranks the generic working state: Claude renders its
    // compaction progress with the same spinner family it uses for a turn, and
    // the selector should report "压缩中" for as long as the pane shows it.
    if probe.compacting_status {
        return TerminalActivitySnapshot::compacting(last_output_at)
            .with_agent(activity_agent)
            .with_model_family(probe.model_family.clone());
    }

    if probe.working_status {
        return TerminalActivitySnapshot::working(last_output_at)
            .with_agent(activity_agent)
            .with_model_family(probe.model_family.clone());
    }

    if let Some(error_match) = probe.error_match.as_ref() {
        if error_match.continue_sent {
            return TerminalActivitySnapshot::retrying(
                error_match.keyword.clone(),
                error_match.signature.clone(),
                error_match.auto_continue_at.clone(),
                last_output_at,
            )
            .with_agent(activity_agent)
            .with_model_family(probe.model_family.clone());
        }
        return TerminalActivitySnapshot::error(
            error_match.keyword.clone(),
            error_match.signature.clone(),
            error_match.continue_sent,
            error_match.input_queued,
            error_match.auto_continue_at.clone(),
            last_output_at,
        )
        .with_agent(activity_agent)
        .with_model_family(probe.model_family.clone());
    }

    if probe.cline_idle_prompt || probe.codex_idle_prompt {
        mark_session_output_viewed_locked(
            state,
            &probe.session_id,
            probe.snapshot_fingerprint,
            probe.snapshot_probe_sequence,
        );
        return TerminalActivitySnapshot::agent(activity_agent, last_output_at)
            .with_model_family(probe.model_family.clone());
    }

    let last_viewed_output_at = state
        .output_observations
        .get(&probe.session_id)
        .map(|observation| observation.last_viewed_output_at)
        .unwrap_or(0);
    let now = current_timestamp_millis();

    if probe.pending_build {
        return TerminalActivitySnapshot::building(last_output_at)
            .with_agent(activity_agent)
            .with_model_family(probe.model_family.clone());
    }

    if probe.worked_status && last_output_at > last_viewed_output_at {
        let snapshot = (|| {
            return TerminalActivitySnapshot::completed(last_output_at).with_agent(activity_agent);
        })()
        .with_model_family(probe.model_family.clone());
        return snapshot;
    }

    let snapshot = if last_output_at > last_viewed_output_at
        && now >= last_output_at
        && now.saturating_sub(last_output_at) <= TERMINAL_RECENT_OUTPUT_ACTIVE_MS
    {
        TerminalActivitySnapshot::recent_output(last_output_at).with_agent(activity_agent)
    } else if last_output_at > last_viewed_output_at {
        let is_codex = activity_agent
            .as_deref()
            .is_some_and(|agent| agent.eq_ignore_ascii_case("codex"))
            || probe
                .agent_activity
                .agents
                .iter()
                .any(|agent| agent.eq_ignore_ascii_case("codex"));
        if is_codex && !probe.worked_status && !probe.codex_idle_prompt {
            TerminalActivitySnapshot::working(last_output_at).with_agent(activity_agent)
        } else {
            TerminalActivitySnapshot::completed(last_output_at).with_agent(activity_agent)
        }
    } else if probe.agent_activity.has_descendant_agents() {
        TerminalActivitySnapshot::agent(activity_agent, last_output_at)
    } else if probe.agent_activity.has_orphaned_agents() {
        TerminalActivitySnapshot::orphaned_agent(activity_agent, last_output_at)
    } else if probe.agent_activity.is_active() {
        TerminalActivitySnapshot::agent(activity_agent, last_output_at)
    } else {
        TerminalActivitySnapshot::idle(last_output_at)
    };

    snapshot.with_model_family(probe.model_family.clone())
}

pub(super) fn load_terminal_registry(path: &Path) -> Result<StoredTerminalRegistry> {
    if !path.exists() {
        return Ok(StoredTerminalRegistry::default());
    }

    let content = std::fs::read(path).with_context(|| format!("cannot read {}", path.display()))?;
    let registry = serde_json::from_slice(&content)
        .with_context(|| format!("cannot decode {}", path.display()))?;
    Ok(registry)
}

fn persist_terminal_registry(path: &Path, registry: &StoredTerminalRegistry) -> Result<()> {
    let content =
        serde_json::to_vec_pretty(registry).context("cannot encode terminal session registry")?;
    atomic_file::write_atomic(path, &content)
        .with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

fn load_terminal_workspace_restore_registry(
    path: &Path,
) -> Result<TerminalWorkspaceRestoreRegistry> {
    if !path.exists() {
        return Ok(TerminalWorkspaceRestoreRegistry::default());
    }
    let content = fs::read(path)
        .with_context(|| format!("cannot read terminal workspace restores {}", path.display()))?;
    let mut registry: TerminalWorkspaceRestoreRegistry = serde_json::from_slice(&content)
        .with_context(|| format!("cannot decode terminal workspace restores {}", path.display()))?;
    registry
        .records
        .sort_by(|left, right| left.session_id.cmp(&right.session_id));
    registry
        .records
        .dedup_by(|left, right| left.session_id == right.session_id);
    Ok(registry)
}

fn persist_terminal_workspace_restore_registry(
    path: &Path,
    registry: &TerminalWorkspaceRestoreRegistry,
) -> Result<()> {
    let content =
        serde_json::to_vec_pretty(registry).context("cannot encode terminal workspace restores")?;
    atomic_file::write_atomic(path, &content)
        .with_context(|| format!("cannot write {}", path.display()))?;
    Ok(())
}

fn sort_terminal_workspace_restore_records(records: &mut [TerminalWorkspaceRestoreRecord]) {
    records.sort_by(|left, right| {
        right
            .updated_at
            .cmp(&left.updated_at)
            .then_with(|| right.created_at.cmp(&left.created_at))
            .then_with(|| left.name.cmp(&right.name))
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
}

fn increment_workspace_restore_counts(
    records: &mut [TerminalWorkspaceRestoreRecord],
    restored_ids: &HashSet<String>,
    updated_at: u64,
) -> usize {
    let mut updated = 0;
    for record in records {
        if restored_ids.contains(&record.session_id) {
            record.restore_count = record.restore_count.saturating_add(1);
            record.updated_at = updated_at;
            updated += 1;
        }
    }
    updated
}

#[cfg(test)]
mod workspace_restore_registry_tests {
    use super::*;

    fn unique_temp_path(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after epoch")
            .as_nanos();
        std::env::temp_dir()
            .join(format!("webclx-workspace-restore-{label}-{}-{nonce}.json", std::process::id()))
    }

    fn registry_from_json(json: &str) -> TerminalWorkspaceRestoreRegistry {
        serde_json::from_str(json).expect("workspace restore fixture should decode")
    }

    #[test]
    fn workspace_restore_load_deduplicates_without_rewriting_source() {
        let path = unique_temp_path("deduplicate");
        let original = br#"{
            "records": [
                {"session_id":"s1","path":"/tmp","user_name":"root","name":"first"},
                {"session_id":"s1","path":"/tmp","user_name":"root","name":"second"}
            ]
        }"#;
        fs::write(&path, original).expect("write duplicate fixture");

        let registry = load_terminal_workspace_restore_registry(&path)
            .expect("duplicate registry should load");

        assert_eq!(registry.records.len(), 1);
        assert_eq!(registry.records[0].name, "first");
        assert_eq!(fs::read(&path).expect("read fixture"), original);
        fs::remove_file(path).expect("remove fixture");
    }

    #[test]
    fn workspace_restore_persist_replaces_file_without_fixed_temp_artifact() {
        let path = unique_temp_path("atomic");
        let registry = registry_from_json(
            r#"{"records":[{"session_id":"s2","path":"/tmp","user_name":"root","name":"saved"}]}"#,
        );

        persist_terminal_workspace_restore_registry(&path, &registry)
            .expect("persist workspace restore registry");

        let loaded = load_terminal_workspace_restore_registry(&path).expect("reload registry");
        assert_eq!(loaded.records[0].name, "saved");
        let fixed_temp = path.with_extension("json.webclx-tmp");
        assert!(!fixed_temp.exists(), "legacy fixed temp file must not be used");
        fs::remove_file(path).expect("remove fixture");
    }

    #[test]
    fn workspace_restore_count_only_tracks_successful_ids() {
        let mut registry = registry_from_json(
            r#"{"records":[
                {"session_id":"ok","path":"/tmp","user_name":"root","name":"ok","restore_count":2},
                {"session_id":"failed","path":"/tmp","user_name":"root","name":"failed","restore_count":4}
            ]}"#,
        );
        let restored_ids = HashSet::from(["ok".to_string()]);

        let updated =
            increment_workspace_restore_counts(&mut registry.records, &restored_ids, 123_456);

        assert_eq!(updated, 1);
        let ok = registry
            .records
            .iter()
            .find(|record| record.session_id == "ok")
            .expect("successful record");
        let failed = registry
            .records
            .iter()
            .find(|record| record.session_id == "failed")
            .expect("failed record");
        assert_eq!((ok.restore_count, ok.updated_at), (3, 123_456));
        assert_eq!((failed.restore_count, failed.updated_at), (4, 0));
    }

    #[test]
    fn workspace_restore_corrupt_json_is_reported() {
        let path = unique_temp_path("corrupt");
        fs::write(&path, b"{not-json").expect("write corrupt fixture");

        let error = load_terminal_workspace_restore_registry(&path)
            .expect_err("corrupt registry must be distinguishable from an empty registry");

        assert!(error.to_string().contains("cannot decode"));
        assert_eq!(fs::read(&path).expect("read corrupt fixture"), b"{not-json");
        fs::remove_file(path).expect("remove fixture");
    }

    #[tokio::test(flavor = "current_thread")]
    async fn workspace_restore_delete_only_removes_orphan_target_record() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time should be after epoch")
            .as_nanos();
        let base_dir = std::env::temp_dir()
            .join(format!("webclx-workspace-restore-delete-{}-{unique}", std::process::id()));
        fs::create_dir_all(&base_dir).expect("create test directory");
        let state_file = base_dir.join("terminal-sessions.json");
        let registry_file = base_dir.join(TERMINAL_WORKSPACE_RESTORE_FILE_NAME);
        let registry = registry_from_json(
            r#"{"records":[
                {"session_id":"orphan-a","path":"/tmp","user_name":"root","name":"fixture-a","updated_at":30},
                {"session_id":"orphan-b","path":"/tmp","user_name":"root","name":"fixture-b","updated_at":20},
                {"session_id":"live-session","path":"/tmp","user_name":"root","name":"fixture-live","updated_at":10}
            ]}"#,
        );
        persist_terminal_workspace_restore_registry(&registry_file, &registry)
            .expect("write registry fixture");

        let manager = TerminalManager::new_with_environment_deferred_restore(
            state_file,
            TerminalEnvironmentSnapshot {
                workspace_root: base_dir.clone(),
                display_root: base_dir.clone(),
                user_profile: crate::runtime_paths::resolve_current_user_profile().unwrap_or_else(
                    || {
                        crate::runtime_paths::resolve_user_profile(
                            crate::runtime_paths::DEFAULT_USER_NAME,
                        )
                        .expect("default user should resolve")
                    },
                ),
                proxy_env: Vec::new(),
            },
            crate::quota_reset_cache::QuotaResetCache::new(),
        );

        // 孤儿记录可删除，且只影响目标记录。
        let removed = manager
            .delete_workspace_restore_record("orphan-a")
            .expect("delete orphan record");
        assert!(removed);
        let remaining =
            load_terminal_workspace_restore_registry(&registry_file).expect("reload registry");
        assert_eq!(remaining.records.len(), 2);
        assert!(
            remaining
                .records
                .iter()
                .all(|record| record.session_id != "orphan-a")
        );
        assert!(
            remaining
                .records
                .iter()
                .any(|record| record.session_id == "orphan-b")
        );
        assert!(
            remaining
                .records
                .iter()
                .any(|record| record.session_id == "live-session")
        );

        // 重复删除同一记录：幂等返回未删除。
        let repeated = manager
            .delete_workspace_restore_record("orphan-a")
            .expect("repeat delete should not fail");
        assert!(!repeated);

        // 存活会话的记录必须由删除会话流程清理，直接删除被拒绝。
        {
            let mut state = crate::lock_or_recover!(manager.state.write());
            state.sessions_by_id.insert(
                "live-session".to_string(),
                StoredTerminalSession {
                    auto_compact_disabled: false,
                    id: "live-session".to_string(),
                    path: base_dir.clone(),
                    user_name: default_terminal_user_name(),
                    name: "fixture-live".to_string(),
                    previous_names: Vec::new(),
                    title: String::new(),
                    codex_api_preset_name: String::new(),
                    codex_api_base_url: String::new(),
                    origin: TerminalSessionOrigin::Normal,
                    owner_key: String::new(),
                    manually_renamed: false,
                    idle: false,
                    created_at: 1,
                    last_opened_at: 1,
                    group_token: String::new(),
                    group_color: String::new(),
                    group_name: String::new(),
                    group_role: String::new(),
                    group_order: 0,
                    group_fixed_order: false,
                    hidden: false,
                },
            );
        }
        let error = manager
            .delete_workspace_restore_record("live-session")
            .expect_err("live session record deletion must be refused");
        assert!(error.to_string().contains("仍存在"), "unexpected error: {error}");
        let after = load_terminal_workspace_restore_registry(&registry_file)
            .expect("reload registry after refusal");
        assert!(
            after
                .records
                .iter()
                .any(|record| record.session_id == "live-session")
        );

        fs::remove_dir_all(base_dir).expect("remove test directory");
    }
}

fn reserve_session_locked(
    state: &mut TerminalState,
    next_id: &AtomicU64,
    path: PathBuf,
    user_profile: &runtime_paths::UserProfile,
    codex_api_preset_name: String,
    codex_api_base_url: String,
    origin: TerminalSessionOrigin,
    owner_key: String,
) -> Result<StoredTerminalSession> {
    let ordinal = next_id.fetch_add(1, Ordering::SeqCst);
    let session_id = format!("s{ordinal}");
    let name_claims = used_auto_session_name_claims(state, &path, None);
    let initial_index = next_auto_session_start_index_for_create(state, &path);
    let (session_name, _) = next_available_auto_session_name(&path, initial_index, &name_claims)
        .ok_or_else(|| anyhow::anyhow!("1-100 范围内没有可用的自动终端编号。"))?;
    let session = StoredTerminalSession::new(
        session_id.clone(),
        path.clone(),
        user_profile.name.clone(),
        session_name,
        codex_api_preset_name,
        codex_api_base_url,
        origin,
        owner_key,
    );
    state
        .sessions_by_path
        .entry(path)
        .or_default()
        .push(session_id.clone());
    state.sessions_by_id.insert(session_id, session.clone());
    Ok(session)
}

pub(super) fn mark_session_opened_locked(state: &mut TerminalState, session_id: &str) -> bool {
    let Some(session) = state.sessions_by_id.get(session_id) else {
        return false;
    };
    let next_timestamp = current_timestamp_millis().max(session.created_at);
    if session.last_opened_at == next_timestamp {
        return false;
    }
    let group_token = session.group_token.clone();
    let group_fixed_order = session.group_fixed_order;
    if let Some(session) = state.sessions_by_id.get_mut(session_id) {
        session.last_opened_at = next_timestamp;
    }
    if !group_token.is_empty() && !group_fixed_order {
        let mut members: Vec<String> = state
            .sessions_by_id
            .values()
            .filter(|candidate| candidate.group_token == group_token)
            .map(|candidate| candidate.id.clone())
            .collect();
        if members.len() > 1 {
            members.sort_by(|left, right| {
                session_group_order(state, left)
                    .cmp(&session_group_order(state, right))
                    .then_with(|| compare_session_ids(left, right))
            });
            if let Some(index) = members.iter().position(|id| id == session_id) {
                let activated = members.remove(index);
                members.insert(0, activated);
                for (index, id) in members.iter().enumerate() {
                    if let Some(member) = state.sessions_by_id.get_mut(id) {
                        member.group_order = index as u64 + 1;
                    }
                }
            }
        }
    }
    true
}

fn create_session_locked(
    state: &mut TerminalState,
    next_id: &AtomicU64,
    path: PathBuf,
    user_profile: runtime_paths::UserProfile,
    terminal_startup_script: Option<String>,
    codex_api_preset_name: String,
    codex_api_base_url: String,
    origin: TerminalSessionOrigin,
    owner_key: String,
) -> Result<StoredTerminalSession> {
    let ordinal = next_id.fetch_add(1, Ordering::SeqCst);
    let session_id = format!("s{ordinal}");
    let name_claims = used_auto_session_name_claims(state, &path, None);
    let initial_index = next_auto_session_start_index_for_create(state, &path);
    let (session_name, _) = next_available_auto_session_name(&path, initial_index, &name_claims)
        .ok_or_else(|| anyhow::anyhow!("1-100 范围内没有可用的自动终端编号。"))?;
    create_fresh_backend_session(&session_id, &path, &user_profile)?;
    if let Some(script) = terminal_startup_script
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        send_backend_startup_script(&session_id, script)?;
    }
    let session = StoredTerminalSession::new(
        session_id.clone(),
        path.clone(),
        user_profile.name.clone(),
        session_name,
        codex_api_preset_name,
        codex_api_base_url,
        origin,
        owner_key,
    );

    state
        .sessions_by_path
        .entry(path)
        .or_default()
        .push(session_id.clone());
    state.sessions_by_id.insert(session_id, session.clone());

    Ok(session)
}

fn cleanup_legacy_command_env_dir(state_file: &Path) {
    let directory = state_file
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(".terminal-command-env");
    match fs::remove_dir_all(&directory) {
        Ok(()) => info!(
            path = %directory.display(),
            "removed legacy terminal command environment directory"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => warn!(
            "remove legacy terminal command environment directory {} failed: {error}",
            directory.display()
        ),
    }
}

pub(in crate::terminal) fn remove_legacy_codex_command_env_launchers(
    user_profile: &runtime_paths::UserProfile,
) -> Result<Vec<PathBuf>> {
    let bin_dir = user_profile.home.join(".local/bin");
    let mut removed = Vec::new();
    for file_name in ["codex", "webclx-codex"] {
        let path = bin_dir.join(file_name);
        let Ok(contents) = fs::read_to_string(&path) else {
            continue;
        };
        if !contents.starts_with(CODEX_COMMAND_ENV_WRAPPER_HEADER) {
            continue;
        }
        fs::remove_file(&path)
            .with_context(|| format!("删除旧 Codex 环境 wrapper 失败: {}", path.display()))?;
        removed.push(path);
    }
    Ok(removed)
}

fn cleanup_legacy_codex_launchers(user_profile: &runtime_paths::UserProfile) {
    match remove_legacy_codex_command_env_launchers(user_profile) {
        Ok(paths) => {
            for path in paths {
                info!(path = %path.display(), "removed legacy Codex command environment wrapper");
            }
        }
        Err(error) => warn!(
            "remove legacy Codex command environment wrapper for user {} failed: {error}",
            user_profile.name
        ),
    }
}

pub(super) fn next_auto_session_start_index_for_create(
    state: &TerminalState,
    path: &Path,
) -> usize {
    state
        .sessions_by_id
        .values()
        .filter(|session| session.path == path)
        .flat_map(|session| session_name_auto_indices(&session.name))
        .max()
        .map(|index| index.saturating_add(1))
        .unwrap_or(1)
}

fn ensure_live_session_locked(
    state: &mut TerminalState,
    stored: &StoredTerminalSession,
    user_profile: runtime_paths::UserProfile,
    proxy_env: Vec<(String, String)>,
    terminal_startup_script: Option<String>,
) -> Result<Arc<TerminalSession>> {
    if let Some(session) = state
        .live_sessions
        .get(&stored.id)
        .filter(|session| session.is_alive())
    {
        return Ok(session.clone());
    }

    ensure_backend_session(&stored.id, &stored.path, &user_profile)?;
    let session = TerminalSession::attach(stored, proxy_env, terminal_startup_script)?;
    state
        .live_sessions
        .insert(stored.id.clone(), session.clone());
    Ok(session)
}

fn stored_session_user_profile(
    stored: &StoredTerminalSession,
    fallback: &runtime_paths::UserProfile,
) -> runtime_paths::UserProfile {
    runtime_paths::resolve_user_profile(&stored.user_name).unwrap_or_else(|error| {
        warn!(
            "resolve stored terminal user {} for {} failed: {error}; fallback to {}",
            stored.user_name, stored.id, fallback.name
        );
        fallback.clone()
    })
}

#[cfg(windows)]
pub(super) fn stored_session_survives_process_restart(_session_id: &str) -> bool {
    false
}

#[cfg(not(windows))]
pub(super) fn stored_session_survives_process_restart(session_id: &str) -> bool {
    !matches!(tmux_session_status(session_id), TmuxSessionStatus::Missing)
}

#[cfg(windows)]
fn ensure_backend_session(
    _session_id: &str,
    _path: &Path,
    _user_profile: &runtime_paths::UserProfile,
) -> Result<()> {
    Ok(())
}

#[cfg(not(windows))]
fn ensure_backend_session(
    session_id: &str,
    path: &Path,
    user_profile: &runtime_paths::UserProfile,
) -> Result<()> {
    ensure_tmux_session(session_id, path, user_profile)
}

#[cfg(windows)]
fn create_fresh_backend_session(
    _session_id: &str,
    _path: &Path,
    _user_profile: &runtime_paths::UserProfile,
) -> Result<()> {
    Ok(())
}

#[cfg(not(windows))]
fn create_fresh_backend_session(
    session_id: &str,
    path: &Path,
    user_profile: &runtime_paths::UserProfile,
) -> Result<()> {
    create_fresh_tmux_session(session_id, path, user_profile)
}

#[cfg(windows)]
fn send_backend_startup_script(_session_id: &str, _script: &str) -> Result<()> {
    Ok(())
}

#[cfg(not(windows))]
fn send_backend_startup_script(session_id: &str, script: &str) -> Result<()> {
    super::tmux::send_tmux_startup_script(session_id, script)
}

#[cfg(windows)]
fn send_backend_input(state: &TerminalState, session_id: &str, data: &str) -> Result<()> {
    let Some(session) = state.live_sessions.get(session_id) else {
        anyhow::bail!("terminal session is not connected");
    };
    let writer = session.writer.clone();
    let mut writer = crate::lock_or_recover!(writer.lock());
    use std::io::Write;
    writer.write_all(data.as_bytes())?;
    writer.flush()?;
    Ok(())
}

#[cfg(not(windows))]
fn send_backend_input(_state: &TerminalState, session_id: &str, data: &str) -> Result<()> {
    send_tmux_input(session_id, data)
}

#[cfg(windows)]
fn kill_backend_session(_session_id: &str) -> Result<()> {
    Ok(())
}

#[cfg(not(windows))]
fn kill_backend_session(session_id: &str) -> Result<()> {
    destroy_tmux_session(session_id)
}

fn remove_session_from_path_locked(state: &mut TerminalState, path: &Path, session_id: &str) {
    let Some(existing_ids) = state.sessions_by_path.get(path).cloned() else {
        return;
    };

    let retained_ids: Vec<String> = existing_ids
        .into_iter()
        .filter(|existing_id| existing_id != session_id)
        .collect();

    if retained_ids.is_empty() {
        state.sessions_by_path.remove(path);
    } else {
        state
            .sessions_by_path
            .insert(path.to_path_buf(), retained_ids);
        refresh_auto_session_names_for_path_locked(state, path);
    }
}

#[cfg(test)]
mod explicit_session_tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[allow(clippy::await_holding_lock)] // Deliberate disk-stall injection, released before assertions.
    #[tokio::test(flavor = "current_thread")]
    async fn terminal_persistence_slow_writer_does_not_block_input_or_state() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!("webclx-persistence-{unique}"));
        fs::create_dir_all(&base_dir).unwrap();
        let manager = TerminalManager::new(base_dir.join("sessions.json"));
        let session_id = {
            let mut state = manager.state.write().unwrap();
            reserve_session_locked(
                &mut state,
                &manager.next_id,
                base_dir.clone(),
                &manager.env_snapshot.user_profile,
                String::new(),
                String::new(),
                TerminalSessionOrigin::Normal,
                String::new(),
            )
            .unwrap()
            .id
        };
        // Simulate a stalled disk writer without starting PTYs or tmux processes.
        let writer_guard = manager.registry_write_lock.lock().unwrap();
        let input_manager = manager.clone();
        let input_id = session_id.clone();
        let input = tokio::task::spawn_blocking(move || {
            for index in 0..32 {
                input_manager
                    .record_session_input_deferred(&input_id, &format!("prompt {index}\r"));
            }
        });
        let completed = tokio::time::timeout(Duration::from_secs(5), input).await;
        let state_available = manager.state.try_write().is_ok();
        let worker_running = manager.input_persist_work.lock().unwrap().0;
        // Release the injected stall before assertions, including failure paths.
        drop(writer_guard);
        assert!(completed.is_ok_and(|result| result.is_ok()), "input waited for persistence");
        assert!(state_available, "disk writer retained the global state lock");
        assert!(worker_running, "committed history must schedule persistence");
        let flush_manager = manager.clone();
        tokio::time::timeout(
            Duration::from_secs(2),
            tokio::task::spawn_blocking(move || {
                flush_manager.persist_state();
            }),
        )
        .await
        .unwrap()
        .unwrap();
        let registry = load_terminal_registry(&manager.state_file).unwrap();
        let entries = &registry.input_histories[&session_id];
        assert_eq!(entries.len(), 32);
        assert_eq!(entries.last().unwrap().text, "prompt 31");
        // Wait for the coalesced worker to retire before removing its directory.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !manager.input_persist_work.lock().unwrap().0 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        fs::remove_dir_all(base_dir).unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn terminal_input_capture_queue_does_not_block_on_state_lock() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!("webclx-input-capture-queue-{unique}"));
        fs::create_dir_all(&base_dir).unwrap();
        let manager = TerminalManager::new(base_dir.join("sessions.json"));
        let session_id = {
            let mut state = manager.state.write().unwrap();
            reserve_session_locked(
                &mut state,
                &manager.next_id,
                base_dir.clone(),
                &manager.env_snapshot.user_profile,
                String::new(),
                String::new(),
                TerminalSessionOrigin::Normal,
                String::new(),
            )
            .unwrap()
            .id
        };

        let state_guard = manager.state.write().unwrap();
        let started = Instant::now();
        manager.enqueue_session_input_capture(&session_id, "first ");
        manager.enqueue_session_input_capture(&session_id, "line\r");
        manager.enqueue_session_input_capture(&session_id, "second\r");
        assert!(
            started.elapsed() < Duration::from_millis(100),
            "enqueueing keystrokes blocked behind state lock: {:?}",
            started.elapsed()
        );
        drop(state_guard);

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let capture_busy = manager.input_capture_work.lock().unwrap().0;
                let persist_busy = manager.input_persist_work.lock().unwrap().0;
                if !capture_busy && !persist_busy {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();

        let state = manager.state.read().unwrap();
        let texts = state.input_histories[&session_id]
            .entries
            .iter()
            .map(|entry| entry.text.as_str())
            .collect::<Vec<_>>();
        assert_eq!(texts, vec!["first line", "second"]);
        drop(state);
        fs::remove_dir_all(base_dir).unwrap();
    }

    #[test]
    fn terminal_input_history_has_no_entry_capacity_limit() {
        let mut history = TerminalInputHistoryCapture::default();
        for index in 0..600 {
            assert!(capture_terminal_input_history(&mut history, &format!("prompt {index}\r")));
        }
        assert!(capture_terminal_input_history(&mut history, "newest prompt\r"));
        assert_eq!(history.entries.len(), 601);
        assert_eq!(history.entries[0].text, "prompt 0");
        assert_eq!(history.entries.last().unwrap().text, "newest prompt");
        assert!(!capture_terminal_input_history(&mut history, "unfinished"));
    }

    #[test]
    fn payload_too_large_is_always_a_compact_recovery_error() {
        assert!(terminal_error_keyword_is_payload_too_large(
            "unexpected status 413 Payload Too Large: Failed to buffer the request body: length limit exceeded"
        ));
        assert!(terminal_error_keyword_is_payload_too_large(
            "request body length limit exceeded"
        ));
        assert!(!terminal_error_keyword_is_payload_too_large("429 Too Many Requests"));
    }

    #[test]
    fn compact_signature_guard_suppresses_only_the_sent_error() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before unix epoch")
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!("webclx-compact-guard-{unique}"));
        fs::create_dir_all(&base_dir).expect("create compact guard test directory");
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));
        let session_id = "s-compact-guard";
        let signature = "payload-error-signature";

        assert!(!manager.error_matches_previous_compact(session_id, signature));
        crate::lock_or_recover!(manager.per_session_runtime.lock())
            .entry(session_id.to_string())
            .or_default()
            .auto_compact_signature = Some(signature.to_string());
        assert!(manager.error_matches_previous_compact(session_id, signature));
        assert!(!manager.error_matches_previous_compact(session_id, "new-error-signature"));

        let _ = fs::remove_dir_all(base_dir);
    }

    #[test]
    fn deleted_explicit_session_does_not_create_replacement() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before unix epoch")
            .as_nanos();
        let base_dir =
            std::env::temp_dir().join(format!("webclx-deleted-session-connect-test-{unique}"));
        let workspace_dir = base_dir.join("workspace");
        fs::create_dir_all(&workspace_dir).expect("create test workspace");
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));

        let result = manager.get_session(
            &workspace_dir,
            "s-deleted",
            runtime_paths::resolve_user_profile(runtime_paths::DEFAULT_USER_NAME)
                .expect("resolve default terminal user"),
            Vec::new(),
            None,
            false,
        );

        assert!(
            result
                .as_ref()
                .is_err_and(|error| error.to_string().contains("s-deleted")
                    && error.to_string().contains("不存在")),
            "deleted explicit session id should be rejected"
        );
        assert!(
            manager
                .state
                .read()
                .expect("terminal session map poisoned")
                .sessions_by_id
                .is_empty(),
            "a rejected stale connection must not register a replacement session"
        );

        let _ = fs::remove_dir_all(base_dir);
    }
}

#[cfg(test)]
mod group_idle_tests {
    use super::*;

    fn make_stored_session(id: &str, group_token: &str, idle: bool) -> StoredTerminalSession {
        let mut session = StoredTerminalSession {
            idle,
            group_token: group_token.to_string(),
            ..crate::terminal::tests::stored_test_terminal_session(id)
        };
        session.name = format!("{id}_name");
        session
    }

    #[test]
    fn idling_one_member_moves_its_active_group_members_to_idle() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!("webclx-group-idle-{unique}"));
        fs::create_dir_all(&base_dir).unwrap();
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));
        {
            let mut state = manager.state.write().unwrap();
            state
                .sessions_by_id
                .insert("s1".to_string(), make_stored_session("s1", "", false));
            state
                .sessions_by_id
                .insert("s2".to_string(), make_stored_session("s2", "pair", false));
            state
                .sessions_by_id
                .insert("s3".to_string(), make_stored_session("s3", "pair", false));
            state
                .sessions_by_id
                .insert("s4".to_string(), make_stored_session("s4", "pair", true));
        }

        manager
            .set_session_idle(&base_dir, &base_dir, "s2", true)
            .unwrap();
        let state = manager.state.read().unwrap();
        assert!(!state.sessions_by_id["s1"].idle);
        assert!(state.sessions_by_id["s2"].idle);
        assert!(state.sessions_by_id["s3"].idle);
        assert!(state.sessions_by_id["s4"].idle);
    }

    #[test]
    fn idling_group_preserves_hidden_members_and_hidden_target() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!(
            "webclx-group-idle-hidden-{unique}"
        ));
        fs::create_dir_all(&base_dir).unwrap();
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));
        {
            let mut state = manager.state.write().unwrap();
            state
                .sessions_by_id
                .insert("active".to_string(), make_stored_session("active", "pair", false));
            let mut hidden_peer = make_stored_session("hidden-peer", "pair", false);
            hidden_peer.hidden = true;
            state
                .sessions_by_id
                .insert("hidden-peer".to_string(), hidden_peer);
        }

        manager
            .set_session_idle(&base_dir, &base_dir, "active", true)
            .unwrap();
        {
            let state = manager.state.read().unwrap();
            assert!(state.sessions_by_id["active"].idle);
            assert!(!state.sessions_by_id["active"].hidden);
            assert!(state.sessions_by_id["hidden-peer"].hidden);
            assert!(!state.sessions_by_id["hidden-peer"].idle);
        }

        manager
            .set_session_idle(&base_dir, &base_dir, "hidden-peer", true)
            .unwrap();
        let state = manager.state.read().unwrap();
        assert!(state.sessions_by_id["hidden-peer"].hidden);
        assert!(!state.sessions_by_id["hidden-peer"].idle);

        fs::remove_dir_all(base_dir).unwrap();
    }

    #[test]
    fn restoring_one_member_does_not_restore_its_group() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!("webclx-group-restore-{unique}"));
        fs::create_dir_all(&base_dir).unwrap();
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));
        {
            let mut state = manager.state.write().unwrap();
            state
                .sessions_by_id
                .insert("s2".to_string(), make_stored_session("s2", "pair", true));
            state
                .sessions_by_id
                .insert("s3".to_string(), make_stored_session("s3", "pair", true));
        }

        manager
            .set_session_idle(&base_dir, &base_dir, "s2", false)
            .unwrap();
        let state = manager.state.read().unwrap();
        assert!(!state.sessions_by_id["s2"].idle);
        assert!(state.sessions_by_id["s3"].idle);
    }
}

#[cfg(test)]
mod session_hide_tests {
    use super::*;

    fn make_stored_session(id: &str, group_token: &str, idle: bool) -> StoredTerminalSession {
        StoredTerminalSession {
            idle,
            group_token: group_token.to_string(),
            ..crate::terminal::tests::stored_test_terminal_session(id)
        }
    }

    #[test]
    fn hiding_one_group_member_only_hides_that_session() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!("webclx-single-hide-{unique}"));
        fs::create_dir_all(&base_dir).unwrap();
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));
        {
            let mut state = manager.state.write().unwrap();
            state
                .sessions_by_id
                .insert("s1".to_string(), make_stored_session("s1", "pair", false));
            state
                .sessions_by_id
                .insert("s2".to_string(), make_stored_session("s2", "pair", false));
        }

        manager
            .set_session_hidden(&base_dir, &base_dir, "s1", true)
            .unwrap();
        let state = manager.state.read().unwrap();
        assert!(state.sessions_by_id["s1"].hidden);
        assert!(!state.sessions_by_id["s1"].idle);
        assert!(!state.sessions_by_id["s2"].hidden);
        assert!(!state.sessions_by_id["s2"].idle);
    }
}

#[cfg(test)]
mod inactive_session_list_tests {
    use super::*;

    #[test]
    fn production_list_keeps_idle_and_hidden_without_activity_probe() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock before unix epoch")
            .as_nanos();
        let base_dir = std::env::temp_dir().join(format!(
            "webclx-inactive-session-list-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&base_dir).expect("create test workspace");
        let manager = TerminalManager::new(base_dir.join("terminal-sessions.json"));

        let mut idle = crate::terminal::tests::stored_test_terminal_session("idle");
        idle.path = base_dir.clone();
        idle.idle = true;
        let mut hidden = crate::terminal::tests::stored_test_terminal_session("hidden");
        hidden.path = base_dir.clone();
        hidden.hidden = true;
        {
            let mut state = manager.state.write().unwrap();
            state
                .sessions_by_id
                .insert(hidden.id.clone(), hidden.clone());
            state.sessions_by_id.insert(idle.id.clone(), idle.clone());
            state.sessions_by_path.insert(
                base_dir.clone(),
                vec![hidden.id.clone(), idle.id.clone()],
            );
            state.output_observations.insert(
                hidden.id.clone(),
                TerminalOutputObservation {
                    last_output_at: 41,
                    ..Default::default()
                },
            );
            state.output_observations.insert(
                idle.id.clone(),
                TerminalOutputObservation {
                    last_output_at: 73,
                    ..Default::default()
                },
            );
        }

        let (sessions, updated) = manager.collect_session_infos_without_manager_lock(
            &base_dir,
            &base_dir,
            vec![hidden.id.clone(), idle.id.clone()],
            80,
            &[],
            &[],
            true,
        );

        assert!(!updated);
        assert_eq!(
            sessions
                .iter()
                .map(|session| session.id.as_str())
                .collect::<Vec<_>>(),
            vec!["hidden", "idle"]
        );
        assert_eq!(sessions[0].activity_state, "idle");
        assert_eq!(sessions[0].last_output_at, 41);
        assert!(sessions[0].hidden);
        assert_eq!(sessions[1].activity_state, "idle");
        assert_eq!(sessions[1].last_output_at, 73);
        assert!(sessions[1].idle);
        assert!(sessions.iter().all(|session| !session.connected));

        fs::remove_dir_all(base_dir).expect("remove test workspace");
    }
}

#[cfg(test)]
mod composer_draft_isolation_tests {
    use super::*;

    #[test]
    fn unclearable_draft_no_longer_blocks_delivery() {
        let mut writes = 0;
        let cleared = TerminalManager::try_clear_composer_draft(
            1,
            |_| {
                writes += 1;
                Ok(())
            },
            || Ok(ComposerScan::Draft(vec!["用户草稿".to_string()])),
        )
        .expect("清空失败是已知状态，不应返回错误阻断投递");
        assert!(!cleared);
        assert_eq!(writes, COMPOSER_DRAFT_CLEAR_ATTEMPTS);
    }

    #[test]
    fn clearable_draft_still_isolated() {
        let mut scans = 0;
        let cleared = TerminalManager::try_clear_composer_draft(
            1,
            |_| Ok(()),
            || {
                scans += 1;
                Ok(ComposerScan::Empty)
            },
        )
        .unwrap();
        assert!(cleared);
        assert_eq!(scans, 1);
    }

    #[test]
    fn post_submit_settle_waits_for_draft_to_clear_before_releasing() {
        let mut scans = 0usize;
        let mut sleeps = 0usize;
        let settled = TerminalManager::wait_for_composer_submit_settle(
            Duration::from_secs(2),
            Duration::from_millis(50),
            || {
                scans += 1;
                if scans < 3 {
                    Ok(ComposerScan::Draft(vec!["[webclx-callback:complete:1]".into()]))
                } else {
                    Ok(ComposerScan::Empty)
                }
            },
            |_| sleeps += 1,
        );
        assert!(settled);
        assert_eq!(scans, 3);
        assert_eq!(sleeps, 2);
    }

    #[test]
    fn post_submit_settle_exits_immediately_on_unrecognized_or_error() {
        let mut unrecognized_sleeps = 0usize;
        let settled_unrecognized = TerminalManager::wait_for_composer_submit_settle(
            Duration::from_secs(2),
            Duration::from_millis(50),
            || Ok(ComposerScan::Unrecognized),
            |_| unrecognized_sleeps += 1,
        );
        assert!(!settled_unrecognized);
        assert_eq!(unrecognized_sleeps, 0);

        let mut error_sleeps = 0usize;
        let settled_err = TerminalManager::wait_for_composer_submit_settle(
            Duration::from_secs(2),
            Duration::from_millis(50),
            || anyhow::bail!("tmux pane unavailable"),
            |_| error_sleeps += 1,
        );
        assert!(!settled_err);
        assert_eq!(error_sleeps, 0);
    }

    #[test]
    fn post_submit_settle_stops_at_timeout_when_draft_remains() {
        let mut scans = 0usize;
        let settled = TerminalManager::wait_for_composer_submit_settle(
            Duration::from_millis(40),
            Duration::from_millis(10),
            || {
                scans += 1;
                Ok(ComposerScan::Draft(vec!["still in composer".into()]))
            },
            |duration| thread::sleep(duration),
        );
        assert!(!settled);
        assert!(scans >= 2, "expected repeated polls before timeout, got {scans}");
    }
}

#[cfg(test)]
mod terminal_auto_continue_scan_tests {
    use super::*;

    struct TempDirGuard(PathBuf);

    impl TempDirGuard {
        fn new(label: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system time after epoch")
                .as_nanos();
            let path = std::env::temp_dir()
                .join(format!("webclx-{label}-{}-{unique}", std::process::id()));
            fs::create_dir_all(&path).expect("create temp test dir");
            Self(path)
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn make_session_info(id: &str) -> TerminalSessionInfo {
        TerminalSessionInfo {
            id: id.to_string(),
            name: format!("term-{id}"),
            previous_names: Vec::new(),
            title: None,
            user_name: default_terminal_user_name(),
            codex_api_preset_name: String::new(),
            codex_api_base_url: String::new(),
            origin: TerminalSessionOrigin::Normal,
            owner_key: String::new(),
            path: "/tmp".to_string(),
            icon_project_path: "/tmp".to_string(),
            display_path: "/tmp".to_string(),
            alive: true,
            connected: true,
            busy: false,
            activity_state: "error".to_string(),
            activity_label: "错误".to_string(),
            activity_agent: Some("Codex".to_string()),
            model_family: String::new(),
            activity_error_keyword: Some("429 Too Many Requests".to_string()),
            activity_error_signature: Some(format!("sig-{id}")),
            activity_error_continue_sent: false,
            activity_error_input_queued: false,
            activity_error_auto_continue_at: None,
            last_output_at: 1,
            idle: false,
            auto_compact_disabled: false,
            created_at: 1,
            last_opened_at: 1,
            group_token: String::new(),
            group_color: String::new(),
            group_name: String::new(),
            group_role: String::new(),
            group_order: 0,
            group_fixed_order: false,
            hidden: false,
        }
    }

    fn make_api_preset(id: &str, name: &str, base_url: &str) -> auth_core::StoredApiPreset {
        auth_core::StoredApiPreset {
            interchange_source: None,
            id: id.to_string(),
            name: name.to_string(),
            saved_at: 1,
            provider_name: String::new(),
            base_url: base_url.to_string(),
            management_url: None,
            wire_api: None,
            responses_proxy: None,
            apply_upstream_proxy_on_switch: false,
            config_overrides: Vec::new(),
            legacy_config_key: None,
            legacy_config_value: None,
            legacy_secondary_config_key: None,
            legacy_secondary_config_value: None,
            terminal_env: Vec::new(),
            terminal_startup_script: None,
            api_key: String::new(),
            access_token: String::new(),
            account_id: String::new(),
            access_mode: None,
            favorite: false,
            disabled: false,
            note: None,
            switch_count: 0,
            last_switch_at: None,
            switch_history: Vec::new(),
        }
    }

    fn test_env_snapshot(root: &Path) -> TerminalEnvironmentSnapshot {
        TerminalEnvironmentSnapshot {
            workspace_root: root.to_path_buf(),
            display_root: root.to_path_buf(),
            user_profile: runtime_paths::resolve_current_user_profile().unwrap_or_else(|| {
                runtime_paths::resolve_user_profile(runtime_paths::DEFAULT_USER_NAME)
                    .expect("default user profile")
            }),
            proxy_env: Vec::new(),
        }
    }

    #[test]
    fn terminal_auto_continue_glm_session_ids_respects_family_and_probe_boundaries() {
        let presets = vec![
            make_api_preset("preset-zhipu", "GLM-5", "https://open.bigmodel.cn/api/coding/paas/v4"),
            make_api_preset("preset-openai", "OpenAI", "https://api.openai.com/v1"),
        ];

        let mut s_family = make_session_info("s-family");
        s_family.model_family = "GLM-5".to_string();

        let s_probe_preset = make_session_info("s-probe-preset");
        let s_probe_output = make_session_info("s-probe-output");

        let mut s_non_zhipu = make_session_info("s-non-zhipu");
        s_non_zhipu.codex_api_base_url = "https://api.openai.com/v1".to_string();

        let mut s_has_reset = make_session_info("s-has-reset");
        s_has_reset.model_family = "glm".to_string();
        s_has_reset.activity_error_auto_continue_at = Some("2099-06-21 10:27:11".to_string());

        let mut s_claude = make_session_info("s-claude");
        s_claude.activity_agent = Some("Claude".to_string());
        s_claude.model_family = "glm".to_string();

        let s_probe_none = make_session_info("s-probe-none");

        let sessions = vec![
            s_family,
            s_probe_preset,
            s_probe_output,
            s_non_zhipu,
            s_has_reset,
            s_claude,
            s_probe_none,
        ];

        let mut probed = Vec::new();
        let selected =
            collect_glm_quota_preflight_session_ids_with_probe(&sessions, &presets, |id| {
                probed.push(id.to_string());
                match id {
                    "s-probe-preset" => {
                        Some((b"429 Too Many Requests".to_vec(), Some("preset-zhipu".to_string())))
                    }
                    "s-probe-output" => Some((b"GLM-5.3 xhigh\n".to_vec(), None)),
                    "s-non-zhipu" => {
                        Some((b"gpt-5.4 xhigh\n".to_vec(), Some("preset-openai".to_string())))
                    }
                    "s-probe-none" => None,
                    other => panic!("unexpected probe for session {other}"),
                }
            });

        assert_eq!(
            selected,
            HashSet::from([
                "s-family".to_string(),
                "s-probe-preset".to_string(),
                "s-probe-output".to_string(),
            ])
        );
        assert!(
            !probed.contains(&"s-family".to_string()),
            "known glm model_family must skip tmux pane probe"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn terminal_auto_continue_backfill_glm_handles_empty_and_fresh_cache() {
        let dir = TempDirGuard::new("glm-backfill");
        let cache = crate::quota_reset_cache::QuotaResetCache::new();
        let manager = TerminalManager::new_with_environment_deferred_restore(
            dir.0.join("terminal-sessions.json"),
            test_env_snapshot(&dir.0),
            cache.clone(),
        );

        let mut session = make_session_info("s-glm");
        session.codex_api_preset_name = "GLM-5".to_string();
        session.codex_api_base_url = "https://open.bigmodel.cn/api/coding/paas/v4".to_string();
        let mut sessions = vec![session];

        let blocked_empty = manager
            .backfill_glm_model_quota_reset_times(&mut sessions, HashSet::new(), &[])
            .await;
        assert!(blocked_empty.is_empty());
        assert_eq!(sessions[0].activity_error_auto_continue_at, None);

        let reset_at = "2099-06-21 10:27:11".to_string();
        cache.record_latest_zhipu_reset(reset_at.clone());
        let blocked_fresh = manager
            .backfill_glm_model_quota_reset_times(
                &mut sessions,
                HashSet::from(["s-glm".to_string()]),
                &[],
            )
            .await;
        assert!(blocked_fresh.is_empty());
        assert_eq!(sessions[0].activity_error_auto_continue_at.as_deref(), Some(reset_at.as_str()));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn terminal_auto_continue_three_stage_scan_runs_off_worker_and_prunes_runtime() {
        let dir = TempDirGuard::new("scan-stages");
        let cache = crate::quota_reset_cache::QuotaResetCache::new();
        let manager = TerminalManager::new_with_environment_deferred_restore(
            dir.0.join("terminal-sessions.json"),
            test_env_snapshot(&dir.0),
            cache,
        );
        let settings = SettingsManager::load(&dir.0).expect("load temp settings");
        let codebuddy = crate::codebuddy::CodeBuddyManager::load(dir.0.clone(), dir.0.clone())
            .expect("load codebuddy");
        let agy = crate::agy::Manager::load(dir.0.clone(), dir.0.clone());
        let qoder = crate::qoder::QoderManager::load(dir.0.clone(), dir.0.clone());

        {
            let mut runtime = crate::lock_or_recover!(manager.per_session_runtime.lock());
            let stale = runtime.entry("stale-session".to_string()).or_default();
            stale.error_auto_continue = Some(TerminalErrorAutoContinueRecord {
                key: "stale-key".to_string(),
                sent_at_millis: 1,
                reset_at: String::new(),
                consecutive_attempts: 2,
            });
            stale.auto_continue_last_sent_at = Some(1);
        }

        manager
            .scan_error_auto_continue_sessions(&settings, &[], &codebuddy, &agy, &qoder)
            .await;

        assert_eq!(
            manager
                .auto_continue_interval_seconds
                .load(Ordering::Relaxed),
            u64::from(settings.terminal_auto_continue_interval_seconds().max(1))
        );
        assert!(
            !crate::lock_or_recover!(manager.per_session_runtime.lock())
                .contains_key("stale-session"),
            "stage 3 must prune inactive error and last-sent records"
        );

        let prepared = manager.prepare_error_auto_continue_scan(&settings, &[]);
        assert!(prepared.sessions.is_empty());
        assert!(prepared.glm_session_ids.is_empty());

        // When immediate auto-continue is disabled, stage 3 must clear active error records.
        {
            let mut runtime = crate::lock_or_recover!(manager.per_session_runtime.lock());
            runtime
                .entry("gated-session".to_string())
                .or_default()
                .error_auto_continue = Some(TerminalErrorAutoContinueRecord {
                key: "k".to_string(),
                sent_at_millis: 10,
                reset_at: String::new(),
                consecutive_attempts: 1,
            });
        }
        let mut gated = prepared;
        gated.immediate_auto_continue_enabled = false;
        manager.finish_error_auto_continue_scan(gated, HashSet::new(), &codebuddy, &agy, &qoder);
        assert!(
            !crate::lock_or_recover!(manager.per_session_runtime.lock())
                .contains_key("gated-session"),
            "gated stage 3 must clear error_auto_continue and prune empty entries"
        );
    }
}
