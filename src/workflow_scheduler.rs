//! 后台工作流与无终端 Codex 周期任务调度器。
//!
//! 独立于终端定时输入系统，按每天、每周、固定间隔等周期在后台直接执行
//! 无需打开终端的工作流（如 `activate_agy_timers`、`codex_exec`）或指定预设的
//! `codex exec` 单次任务，并将调度与最近执行结果持久化。

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use auth_core::{ApiPresetLookup, StoredApiPreset, select_api_preset_index};
use axum::{
    Json, Router,
    extract::{Path as AxumPath, State},
    http::StatusCode,
    routing::{get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use settings_core::{
    PRESET_MATCH_EXACT_NAME, PRESET_MATCH_ID, PRESET_MATCH_UNIQUE_CONTAINS,
    TERMINAL_TOOL_ACTION_ACTIVATE_AGY_TIMERS, TERMINAL_TOOL_ACTION_CODEX_EXEC,
    TERMINAL_TOOL_ACTION_RUN_WORKFLOW, TERMINAL_TOOL_ACTION_SWITCH_API_PRESET,
    TERMINAL_TOOL_ACTION_SWITCH_API_PRESET_REVERT, TERMINAL_TOOL_ACTION_WAIT, TerminalToolEntry,
};
use terminal_core::current_timestamp_millis;
use time::Weekday;
use tokio::sync::Notify;
use tracing::{info, warn};

use crate::{
    ApiResult, AppError, AppState,
    codex_task::{
        CodexTaskMode, CodexTaskPresetSelector, CodexTaskStatus, CreateCodexTaskRequest,
        submit_task_and_wait,
    },
};

const WORKFLOW_SCHEDULE_FILE_NAME: &str = ".webclx-workflow-schedules.json";
const MAX_NESTED_WORKFLOW_DEPTH: usize = 8;
const MAX_WAIT_ACTION_SECS: f64 = 300.0;
const CODEX_EXEC_TIMEOUT_SECS: u64 = 180;
pub const AGY_WEEKLY_ACTIVATE_BUFFER_MS: u64 = 60_000;
const AGY_WEEKLY_SAME_CYCLE_TOLERANCE_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowTaskKind {
    #[default]
    Workflow,
    CodexExec,
    AgyActivateAccount,
    AccountWarmup,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowScheduleType {
    Daily,
    Weekly,
    Interval,
    Once,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct WorkflowScheduleParams {
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub weekdays: Vec<u32>,
    #[serde(default)]
    pub interval_minutes: u64,
    #[serde(default)]
    pub fire_at_millis: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowSchedule {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub task_kind: WorkflowTaskKind,
    #[serde(default)]
    pub workflow_id: String,
    #[serde(default)]
    pub workflow_label: String,
    #[serde(default)]
    pub preset_id: String,
    #[serde(default)]
    pub preset_name: String,
    #[serde(default)]
    pub agy_account_id: String,
    #[serde(default)]
    pub agy_account_name: String,
    #[serde(default)]
    pub auto_managed: bool,
    #[serde(default)]
    pub warmup_kind: String,
    #[serde(default)]
    pub warmup_account_ids: Vec<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub cwd: String,
    pub schedule_type: WorkflowScheduleType,
    pub schedule_params: WorkflowScheduleParams,
    pub enabled: bool,
    pub created_at_millis: u64,
    #[serde(default)]
    pub last_fired_at_millis: u64,
    #[serde(default)]
    pub next_fire_at_millis: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkflowScheduleResult {
    pub schedule_id: String,
    pub fired_at_millis: u64,
    pub ok: bool,
    pub summary: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredWorkflowScheduleRegistry {
    #[serde(default)]
    schedules: Vec<WorkflowSchedule>,
    #[serde(default)]
    results: Vec<WorkflowScheduleResult>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WorkflowScheduleInfo {
    pub id: String,
    pub name: String,
    pub task_kind: String,
    pub workflow_id: String,
    pub workflow_label: String,
    pub preset_id: String,
    pub preset_name: String,
    pub agy_account_id: String,
    pub agy_account_name: String,
    pub auto_managed: bool,
    pub warmup_kind: String,
    pub warmup_account_ids: Vec<String>,
    pub prompt: String,
    pub cwd: String,
    pub schedule_type: String,
    pub schedule_desc: String,
    pub time: String,
    pub weekdays: Vec<u32>,
    pub interval_minutes: u64,
    pub fire_at_millis: u64,
    pub enabled: bool,
    pub created_at_millis: u64,
    pub last_fired_at_millis: u64,
    pub next_fire_at_millis: u64,
    pub last_result: Option<WorkflowScheduleResult>,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgyWeeklyActivationSyncResult {
    pub schedule_id: String,
    pub account_id: String,
    pub account_name: String,
    pub fire_at_millis: u64,
    pub action: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct RunnableWorkflowOption {
    pub id: String,
    pub label: String,
    pub summary: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WorkflowScheduleRequest {
    pub name: String,
    #[serde(default)]
    pub task_kind: String,
    #[serde(default)]
    pub workflow_id: String,
    #[serde(default)]
    pub preset_id: String,
    #[serde(default)]
    pub warmup_kind: String,
    #[serde(default)]
    pub warmup_account_ids: Vec<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub cwd: String,
    pub schedule_type: String,
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub weekdays: Vec<u32>,
    #[serde(default)]
    pub interval_minutes: u64,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

#[derive(Debug, Deserialize)]
pub struct WorkflowScheduleUpdateRequest {
    pub name: Option<String>,
    pub workflow_id: Option<String>,
    pub preset_id: Option<String>,
    pub warmup_kind: Option<String>,
    pub warmup_account_ids: Option<Vec<String>>,
    pub prompt: Option<String>,
    pub cwd: Option<String>,
    pub schedule_type: Option<String>,
    pub time: Option<String>,
    pub weekdays: Option<Vec<u32>>,
    pub interval_minutes: Option<u64>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq)]
enum BackendWorkflowAction {
    ActivateAgyTimers { prompt: String },
    Wait { seconds: f64 },
    SwitchApiPreset { selector: String, match_mode: String },
    SwitchApiPresetRevert,
    CodexExec { prompt: String, cwd: String },
}

fn default_true() -> bool {
    true
}

#[derive(Clone)]
pub struct WorkflowScheduler {
    schedules: Arc<Mutex<HashMap<String, WorkflowSchedule>>>,
    results: Arc<Mutex<HashMap<String, WorkflowScheduleResult>>>,
    in_flight: Arc<Mutex<HashSet<String>>>,
    codex_exec_lock: Arc<tokio::sync::Mutex<()>>,
    agy_activate_lock: Arc<tokio::sync::Mutex<()>>,
    notify: Arc<Notify>,
    file: Arc<PathBuf>,
    next_id: Arc<std::sync::atomic::AtomicU64>,
}

impl WorkflowScheduler {
    pub fn agy_weekly_schedule_id(account_id: &str) -> String {
        format!("wfs-agy-weekly-{account_id}")
    }

    pub fn new(state_file: &Path) -> Self {
        let file = state_file.with_file_name(WORKFLOW_SCHEDULE_FILE_NAME);
        let registry = load_registry(&file).unwrap_or_default();
        let schedules: HashMap<String, WorkflowSchedule> = registry
            .schedules
            .into_iter()
            .filter(|s| !s.id.is_empty())
            .map(|s| (s.id.clone(), s))
            .collect();
        let results: HashMap<String, WorkflowScheduleResult> = registry
            .results
            .into_iter()
            .filter(|r| !r.schedule_id.is_empty())
            .map(|r| (r.schedule_id.clone(), r))
            .collect();
        let max_id = schedules
            .keys()
            .filter_map(|id| id.strip_prefix("wfs-").and_then(|n| n.parse::<u64>().ok()))
            .max()
            .unwrap_or(0);
        Self {
            schedules: Arc::new(Mutex::new(schedules)),
            results: Arc::new(Mutex::new(results)),
            in_flight: Arc::new(Mutex::new(HashSet::new())),
            codex_exec_lock: Arc::new(tokio::sync::Mutex::new(())),
            agy_activate_lock: Arc::new(tokio::sync::Mutex::new(())),
            notify: Arc::new(Notify::new()),
            file: Arc::new(file),
            next_id: Arc::new(std::sync::atomic::AtomicU64::new(max_id + 1)),
        }
    }

    pub fn spawn_runner(&self, state: AppState) {
        if tokio::runtime::Handle::try_current().is_err() {
            return;
        }
        let scheduler = self.clone();
        tokio::spawn(async move {
            scheduler.run_loop(state).await;
        });
    }

    async fn run_loop(self, state: AppState) {
        info!("workflow scheduler loop started");
        loop {
            let now = current_timestamp_millis();
            let due_schedules: Vec<WorkflowSchedule> = {
                let schedules = crate::lock_or_recover!(self.schedules.lock());
                schedules
                    .values()
                    .filter(|s| {
                        s.enabled && s.next_fire_at_millis > 0 && s.next_fire_at_millis <= now
                    })
                    .cloned()
                    .collect()
            };

            for schedule in due_schedules {
                if !self.try_mark_in_flight(&schedule.id) {
                    continue;
                }
                let fired_at = current_timestamp_millis();
                {
                    let mut schedules = crate::lock_or_recover!(self.schedules.lock());
                    if let Some(s) = schedules.get_mut(&schedule.id) {
                        s.last_fired_at_millis = fired_at;
                        if s.schedule_type == WorkflowScheduleType::Once {
                            s.next_fire_at_millis = 0;
                            s.enabled = false;
                        } else {
                            s.next_fire_at_millis = compute_next_fire_at(s, fired_at);
                        }
                    }
                    self.persist_locked(&schedules);
                }
                let scheduler = self.clone();
                let run_state = state.clone();
                tokio::spawn(async move {
                    scheduler
                        .execute_and_record(schedule, fired_at, &run_state)
                        .await;
                });
            }

            let sleep_ms = {
                let schedules = crate::lock_or_recover!(self.schedules.lock());
                schedules
                    .values()
                    .filter(|s| s.enabled && s.next_fire_at_millis > 0)
                    .map(|s| s.next_fire_at_millis)
                    .min()
                    .map(|next| next.saturating_sub(current_timestamp_millis()).clamp(1000, 60_000))
                    .unwrap_or(60_000)
            };

            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(sleep_ms)) => {}
                _ = self.notify.notified() => {}
            }
        }
    }

    fn try_mark_in_flight(&self, id: &str) -> bool {
        let mut in_flight = crate::lock_or_recover!(self.in_flight.lock());
        in_flight.insert(id.to_string())
    }

    fn clear_in_flight(&self, id: &str) {
        let mut in_flight = crate::lock_or_recover!(self.in_flight.lock());
        in_flight.remove(id);
    }

    async fn execute_and_record(
        &self,
        schedule: WorkflowSchedule,
        fired_at_millis: u64,
        state: &AppState,
    ) {
        let started = Instant::now();
        let outcome = match schedule.task_kind {
            WorkflowTaskKind::CodexExec => {
                run_codex_exec_step(
                    state,
                    &self.codex_exec_lock,
                    &schedule.preset_id,
                    &schedule.cwd,
                    &schedule.prompt,
                )
                .await
            }
            WorkflowTaskKind::Workflow => {
                let entries = state.workspace_settings.terminal_tool_entries();
                match resolve_backend_workflow_actions(&entries, &schedule.workflow_id) {
                    Ok((_label, actions)) => {
                        execute_workflow_actions(
                            &actions,
                            state,
                            &self.codex_exec_lock,
                            &self.agy_activate_lock,
                        )
                        .await
                    }
                    Err(err) => Err(err),
                }
            }
            WorkflowTaskKind::AgyActivateAccount => {
                let account_id = schedule.agy_account_id.trim();
                if account_id.is_empty() {
                    Err("缺少目标 AGY 账号 ID".to_string())
                } else {
                    let res = run_activate_agy_timers_step(
                        &state.agy_manager,
                        &self.agy_activate_lock,
                        Some(vec![account_id.to_string()]),
                        &schedule.prompt,
                    )
                    .await;
                    if res.is_ok() {
                        let _ = state.agy_manager.quota_detached(account_id).await;
                    }
                    res
                }
            }
            WorkflowTaskKind::AccountWarmup => {
                run_account_warmup_step(
                    state,
                    &self.codex_exec_lock,
                    &self.agy_activate_lock,
                    &schedule.warmup_kind,
                    &schedule.warmup_account_ids,
                    &schedule.cwd,
                    &schedule.prompt,
                )
                .await
            }
        };
        let duration_ms = started.elapsed().as_millis() as u64;
        let record = match outcome {
            Ok(summary) => WorkflowScheduleResult {
                schedule_id: schedule.id.clone(),
                fired_at_millis,
                ok: true,
                summary,
                duration_ms,
            },
            Err(err) => WorkflowScheduleResult {
                schedule_id: schedule.id.clone(),
                fired_at_millis,
                ok: false,
                summary: err,
                duration_ms,
            },
        };
        self.clear_in_flight(&schedule.id);
        self.store_result(&schedule.id, record);
    }

    pub fn store_result(&self, schedule_id: &str, record: WorkflowScheduleResult) {
        {
            let mut schedules = crate::lock_or_recover!(self.schedules.lock());
            if let Some(s) = schedules.get_mut(schedule_id) {
                s.last_fired_at_millis = s.last_fired_at_millis.max(record.fired_at_millis);
            }
            let mut results = crate::lock_or_recover!(self.results.lock());
            results.insert(schedule_id.to_string(), record);
            self.persist_results_locked(&schedules, &results);
        }
        self.notify.notify_one();
    }

    pub fn get(&self, id: &str) -> Option<WorkflowSchedule> {
        let schedules = crate::lock_or_recover!(self.schedules.lock());
        schedules.get(id).cloned()
    }

    pub fn list(
        &self,
        entries: &[TerminalToolEntry],
        presets: &[StoredApiPreset],
    ) -> Vec<WorkflowScheduleInfo> {
        let label_map: HashMap<&str, &str> = entries
            .iter()
            .map(|e| (e.id(), e.label()))
            .collect();
        let preset_map: HashMap<&str, &str> = presets
            .iter()
            .map(|p| (p.id.as_str(), p.name.as_str()))
            .collect();
        let schedules = crate::lock_or_recover!(self.schedules.lock());
        let results = crate::lock_or_recover!(self.results.lock());
        let in_flight = crate::lock_or_recover!(self.in_flight.lock());
        let mut infos: Vec<WorkflowScheduleInfo> = schedules
            .values()
            .map(|s| {
                let live_label = label_map
                    .get(s.workflow_id.as_str())
                    .copied()
                    .unwrap_or(s.workflow_label.as_str());
                let live_preset_name = preset_map
                    .get(s.preset_id.as_str())
                    .copied()
                    .unwrap_or(s.preset_name.as_str());
                schedule_to_info(
                    s,
                    live_label,
                    live_preset_name,
                    results.get(&s.id).cloned(),
                    in_flight.contains(&s.id),
                )
            })
            .collect();
        infos.sort_by(|a, b| a.next_fire_at_millis.cmp(&b.next_fire_at_millis));
        infos
    }

    pub fn create(
        &self,
        req: WorkflowScheduleRequest,
        workflow_label: String,
        preset_name: String,
    ) -> Result<WorkflowScheduleInfo> {
        let (task_kind, sched_type) = validate_request(&req)?;
        let now = current_timestamp_millis();
        let id = format!(
            "wfs-{}",
            self.next_id.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        );
        let normalized_prompt = normalize_prompt(&req.prompt);
        let mut schedule = WorkflowSchedule {
            id: id.clone(),
            name: req.name.trim().to_string(),
            task_kind,
            workflow_id: req.workflow_id.trim().to_string(),
            workflow_label,
            preset_id: req.preset_id.trim().to_string(),
            preset_name,
            agy_account_id: String::new(),
            agy_account_name: String::new(),
            auto_managed: false,
            warmup_kind: req.warmup_kind.trim().to_string(),
            warmup_account_ids: normalize_warmup_account_ids(&req.warmup_account_ids),
            prompt: normalized_prompt,
            cwd: req.cwd.trim().to_string(),
            schedule_type: sched_type,
            schedule_params: WorkflowScheduleParams {
                time: req.time.trim().to_string(),
                weekdays: req.weekdays.clone(),
                interval_minutes: req.interval_minutes,
                fire_at_millis: 0,
            },
            enabled: req.enabled,
            created_at_millis: now,
            last_fired_at_millis: 0,
            next_fire_at_millis: 0,
        };
        schedule.next_fire_at_millis = if schedule.enabled {
            compute_next_fire_at(&schedule, now)
        } else {
            0
        };
        let info = schedule_to_info(
            &schedule,
            &schedule.workflow_label,
            &schedule.preset_name,
            None,
            false,
        );
        {
            let mut schedules = crate::lock_or_recover!(self.schedules.lock());
            schedules.insert(id, schedule);
            self.persist_locked(&schedules);
        }
        self.notify.notify_one();
        Ok(info)
    }

    pub fn update(
        &self,
        id: &str,
        req: WorkflowScheduleUpdateRequest,
        entries: &[TerminalToolEntry],
        presets: &[StoredApiPreset],
    ) -> Result<WorkflowScheduleInfo> {
        let mut validated_workflow_label: Option<String> = None;
        if let Some(ref workflow_id) = req.workflow_id {
            let trimmed = workflow_id.trim();
            if !trimmed.is_empty() {
                let (label, _) = resolve_backend_workflow_actions(entries, trimmed)
                    .map_err(|msg| anyhow::anyhow!(msg))?;
                validated_workflow_label = Some(label);
            }
        }
        let mut validated_preset_name: Option<String> = None;
        if let Some(ref preset_id) = req.preset_id {
            let trimmed = preset_id.trim();
            if !trimmed.is_empty() {
                let preset = find_enabled_api_preset(presets, trimmed)
                    .map_err(|msg| anyhow::anyhow!(msg))?;
                validated_preset_name = Some(preset.name.clone());
            }
        }

        let mut schedules = crate::lock_or_recover!(self.schedules.lock());
        let schedule = schedules
            .get_mut(id)
            .ok_or_else(|| anyhow::anyhow!("工作流定时任务不存在"))?;

        if let Some(name) = req.name {
            let trimmed = name.trim().to_string();
            if trimmed.is_empty() {
                anyhow::bail!("任务名称不能为空");
            }
            schedule.name = trimmed;
        }
        let needs_recompute = req.schedule_type.is_some()
            || req.time.is_some()
            || req.weekdays.is_some()
            || req.interval_minutes.is_some()
            || req.enabled.is_some();

        match schedule.task_kind {
            WorkflowTaskKind::Workflow => {
                if let Some(workflow_id) = req.workflow_id {
                    let trimmed = workflow_id.trim().to_string();
                    if trimmed.is_empty() {
                        anyhow::bail!("工作流 ID 不能为空");
                    }
                    schedule.workflow_id = trimmed;
                    if let Some(label) = validated_workflow_label {
                        schedule.workflow_label = label;
                    }
                }
            }
            WorkflowTaskKind::CodexExec => {
                if let Some(preset_id) = req.preset_id {
                    let trimmed = preset_id.trim().to_string();
                    if trimmed.is_empty() {
                        anyhow::bail!("目标预设 ID 不能为空");
                    }
                    schedule.preset_id = trimmed;
                    if let Some(pname) = validated_preset_name {
                        schedule.preset_name = pname;
                    }
                }
                if let Some(prompt) = req.prompt {
                    schedule.prompt = normalize_prompt(&prompt);
                }
                if let Some(cwd) = req.cwd {
                    schedule.cwd = cwd.trim().to_string();
                }
            }
            WorkflowTaskKind::AgyActivateAccount => {
                if let Some(prompt) = req.prompt {
                    schedule.prompt = normalize_prompt(&prompt);
                }
            }
            WorkflowTaskKind::AccountWarmup => {
                if let Some(ref warmup_kind) = req.warmup_kind {
                    let trimmed = warmup_kind.trim();
                    if !trimmed.is_empty() {
                        let normalized_kind = parse_warmup_kind(trimmed)
                            .map_err(|msg| anyhow::anyhow!(msg))?;
                        schedule.warmup_kind = normalized_kind.to_string();
                    }
                }
                if let Some(ref account_ids) = req.warmup_account_ids {
                    let normalized_ids = normalize_warmup_account_ids(account_ids);
                    if schedule.warmup_kind == "api" && normalized_ids.is_empty() {
                        anyhow::bail!("API 预设预热至少选择一个启用的 API 预设");
                    }
                    if let Some(ref ids) = Some(normalized_ids) {
                        if schedule.warmup_kind == "api" {
                            for pid in ids {
                                find_enabled_api_preset(presets, pid)
                                    .map_err(|msg| anyhow::anyhow!(msg))?;
                            }
                        }
                        schedule.warmup_account_ids = ids.clone();
                    }
                }
                if let Some(prompt) = req.prompt {
                    schedule.prompt = normalize_prompt(&prompt);
                }
                if let Some(cwd) = req.cwd {
                    schedule.cwd = cwd.trim().to_string();
                }
            }
        }

        if let Some(sched_type_str) = req.schedule_type {
            let parsed = parse_schedule_type(&sched_type_str)
                .ok_or_else(|| anyhow::anyhow!("调度类型无效，请使用 daily、weekly 或 interval"))?;
            schedule.schedule_type = parsed;
        }
        if let Some(time) = req.time {
            schedule.schedule_params.time = time.trim().to_string();
        }
        if let Some(weekdays) = req.weekdays {
            schedule.schedule_params.weekdays = weekdays;
        }
        if let Some(interval) = req.interval_minutes {
            schedule.schedule_params.interval_minutes = interval;
        }
        if let Some(enabled) = req.enabled {
            schedule.enabled = enabled;
        }

        validate_schedule_params(&schedule.schedule_type, &schedule.schedule_params)?;

        let now = current_timestamp_millis();
        if schedule.enabled {
            if needs_recompute
                || schedule.next_fire_at_millis == 0
                || schedule.next_fire_at_millis <= now
            {
                schedule.next_fire_at_millis = compute_next_fire_at(schedule, now);
            }
        } else {
            schedule.next_fire_at_millis = 0;
        }

        let results = crate::lock_or_recover!(self.results.lock());
        let in_flight = crate::lock_or_recover!(self.in_flight.lock());
        let info = schedule_to_info(
            schedule,
            &schedule.workflow_label,
            &schedule.preset_name,
            results.get(id).cloned(),
            in_flight.contains(id),
        );
        self.persist_results_locked(&schedules, &results);
        drop(in_flight);
        drop(results);
        drop(schedules);
        self.notify.notify_one();
        Ok(info)
    }

    pub fn delete(&self, id: &str) -> bool {
        let removed = {
            let mut schedules = crate::lock_or_recover!(self.schedules.lock());
            schedules.remove(id).is_some()
        };
        if removed {
            let mut results = crate::lock_or_recover!(self.results.lock());
            results.remove(id);
            let schedules = crate::lock_or_recover!(self.schedules.lock());
            self.persist_results_locked(&schedules, &results);
            self.notify.notify_one();
        }
        removed
    }

    pub fn sync_agy_weekly_activation(
        &self,
        account_id: &str,
        account_label: &str,
        weekly_reset_at_millis: Option<u64>,
        account_enabled: bool,
    ) -> Option<AgyWeeklyActivationSyncResult> {
        let trimmed_id = account_id.trim();
        if trimmed_id.is_empty() {
            return None;
        }
        let id = Self::agy_weekly_schedule_id(trimmed_id);
        let now = current_timestamp_millis();
        let display_name = if account_label.trim().is_empty() {
            trimmed_id.to_string()
        } else {
            account_label.trim().to_string()
        };
        let mut notify = false;
        let mut outcome: Option<AgyWeeklyActivationSyncResult> = None;
        {
            let mut schedules = crate::lock_or_recover!(self.schedules.lock());
            if !account_enabled {
                if let Some(s) = schedules.get_mut(&id) {
                    if s.auto_managed && (s.enabled || s.next_fire_at_millis != 0) {
                        s.enabled = false;
                        s.next_fire_at_millis = 0;
                        self.persist_locked(&schedules);
                        notify = true;
                    }
                }
            } else if let Some(reset_ms) = weekly_reset_at_millis.filter(|&ms| ms > now) {
                let target_fire_at = reset_ms.saturating_add(AGY_WEEKLY_ACTIVATE_BUFFER_MS);
                let title = format!("AGY 周限恢复激活 · {display_name}");
                if let Some(s) = schedules.get_mut(&id) {
                    let mut changed = false;
                    let mut updated_cycle = false;
                    if s.agy_account_name != display_name {
                        s.agy_account_name = display_name.clone();
                        changed = true;
                    }
                    if s.name != title {
                        s.name = title;
                        changed = true;
                    }
                    if s.schedule_params.fire_at_millis.abs_diff(target_fire_at)
                        > AGY_WEEKLY_SAME_CYCLE_TOLERANCE_MS
                    {
                        s.schedule_type = WorkflowScheduleType::Once;
                        s.schedule_params.fire_at_millis = target_fire_at;
                        s.next_fire_at_millis = target_fire_at;
                        s.enabled = true;
                        changed = true;
                        updated_cycle = true;
                    }
                    let fire_at_millis = if s.enabled && s.next_fire_at_millis > 0 {
                        s.next_fire_at_millis
                    } else {
                        s.schedule_params.fire_at_millis
                    };
                    let enabled = s.enabled && s.next_fire_at_millis > now;
                    if changed {
                        self.persist_locked(&schedules);
                        notify = true;
                    }
                    outcome = Some(AgyWeeklyActivationSyncResult {
                        schedule_id: id,
                        account_id: trimmed_id.to_string(),
                        account_name: display_name,
                        fire_at_millis,
                        action: if updated_cycle {
                            "updated".to_string()
                        } else {
                            "unchanged".to_string()
                        },
                        enabled,
                    });
                } else {
                    schedules.insert(
                        id.clone(),
                        WorkflowSchedule {
                            id: id.clone(),
                            name: title,
                            task_kind: WorkflowTaskKind::AgyActivateAccount,
                            workflow_id: String::new(),
                            workflow_label: String::new(),
                            preset_id: String::new(),
                            preset_name: String::new(),
                            agy_account_id: trimmed_id.to_string(),
                            agy_account_name: display_name.clone(),
                            auto_managed: true,
                            warmup_kind: String::new(),
                            warmup_account_ids: Vec::new(),
                            prompt: "回复OK".to_string(),
                            cwd: String::new(),
                            schedule_type: WorkflowScheduleType::Once,
                            schedule_params: WorkflowScheduleParams {
                                fire_at_millis: target_fire_at,
                                ..Default::default()
                            },
                            enabled: true,
                            created_at_millis: now,
                            last_fired_at_millis: 0,
                            next_fire_at_millis: target_fire_at,
                        },
                    );
                    self.persist_locked(&schedules);
                    notify = true;
                    outcome = Some(AgyWeeklyActivationSyncResult {
                        schedule_id: id,
                        account_id: trimmed_id.to_string(),
                        account_name: display_name,
                        fire_at_millis: target_fire_at,
                        action: "created".to_string(),
                        enabled: true,
                    });
                }
            }
        }
        if notify {
            self.notify.notify_one();
        }
        outcome
    }

    pub fn remove_agy_weekly_activation(&self, account_id: &str) {
        let trimmed_id = account_id.trim();
        if trimmed_id.is_empty() {
            return;
        }
        self.delete(&Self::agy_weekly_schedule_id(trimmed_id));
    }

    fn persist_locked(&self, schedules: &HashMap<String, WorkflowSchedule>) {
        let results = crate::lock_or_recover!(self.results.lock());
        self.persist_results_locked(schedules, &results);
    }

    fn persist_results_locked(
        &self,
        schedules: &HashMap<String, WorkflowSchedule>,
        results: &HashMap<String, WorkflowScheduleResult>,
    ) {
        let registry = StoredWorkflowScheduleRegistry {
            schedules: schedules.values().cloned().collect(),
            results: results.values().cloned().collect(),
        };
        if let Err(e) = persist_registry(&self.file, &registry) {
            warn!("persist workflow schedule registry failed: {e}");
        }
    }
}

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/workflow-schedules",
            get(list_workflow_schedules).post(create_workflow_schedule),
        )
        .route(
            "/api/workflow-schedules/{schedule_id}",
            put(update_workflow_schedule).delete(delete_workflow_schedule),
        )
        .route(
            "/api/workflow-schedules/{schedule_id}/run",
            post(run_workflow_schedule_now),
        )
}

async fn list_workflow_schedules(State(state): State<AppState>) -> Json<Value> {
    let entries = state.workspace_settings.terminal_tool_entries();
    let presets = state.auth_manager.api_presets_snapshot();
    Json(json!({
        "ok": true,
        "schedules": state.workflow_scheduler.list(&entries, &presets),
        "workflows": list_runnable_workflows(&entries),
    }))
}

async fn create_workflow_schedule(
    State(state): State<AppState>,
    Json(mut payload): Json<WorkflowScheduleRequest>,
) -> ApiResult<Json<Value>> {
    let entries = state.workspace_settings.terminal_tool_entries();
    let presets = state.auth_manager.api_presets_snapshot();
    let task_kind = parse_task_kind(&payload.task_kind)
        .map_err(|msg| AppError::bad_request(msg))?;
    let (workflow_label, preset_name) = match task_kind {
        WorkflowTaskKind::Workflow => {
            let (label, _) =
                resolve_backend_workflow_actions(&entries, payload.workflow_id.trim())
                    .map_err(AppError::bad_request)?;
            (label, String::new())
        }
        WorkflowTaskKind::CodexExec => {
            let preset = find_enabled_api_preset(&presets, payload.preset_id.trim())
                .map_err(AppError::bad_request)?;
            (String::new(), preset.name.clone())
        }
        WorkflowTaskKind::AgyActivateAccount => {
            return Err(AppError::bad_request(
                "AGY 单账号定时激活任务由额度刷新自动管理，不能手动新建",
            ));
        }
        WorkflowTaskKind::AccountWarmup => {
            let kind = parse_warmup_kind(&payload.warmup_kind).map_err(AppError::bad_request)?;
            let (normalized_ids, summary_name) =
                validate_warmup_targets(&state, kind, &payload.warmup_account_ids, &presets)
                    .map_err(AppError::bad_request)?;
            payload.warmup_kind = kind.to_string();
            payload.warmup_account_ids = normalized_ids;
            (String::new(), summary_name)
        }
    };
    let schedule = state
        .workflow_scheduler
        .create(payload, workflow_label, preset_name)
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(Json(json!({
        "ok": true,
        "schedule": schedule,
        "schedules": state.workflow_scheduler.list(&entries, &presets),
        "workflows": list_runnable_workflows(&entries),
    })))
}

async fn update_workflow_schedule(
    State(state): State<AppState>,
    AxumPath(schedule_id): AxumPath<String>,
    Json(mut payload): Json<WorkflowScheduleUpdateRequest>,
) -> ApiResult<Json<Value>> {
    let entries = state.workspace_settings.terminal_tool_entries();
    let presets = state.auth_manager.api_presets_snapshot();
    if let Some(existing) = state.workflow_scheduler.get(&schedule_id) {
        if existing.task_kind == WorkflowTaskKind::AccountWarmup {
            let target_kind = match payload.warmup_kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                Some(raw) => parse_warmup_kind(raw).map_err(AppError::bad_request)?,
                None => existing.warmup_kind.as_str(),
            };
            if let Some(ref raw_ids) = payload.warmup_account_ids {
                let (normalized_ids, _) =
                    validate_warmup_targets(&state, target_kind, raw_ids, &presets)
                        .map_err(AppError::bad_request)?;
                payload.warmup_account_ids = Some(normalized_ids);
            }
        }
    }
    let schedule = state
        .workflow_scheduler
        .update(&schedule_id, payload, &entries, &presets)
        .map_err(|err| {
            let msg = err.to_string();
            if msg.contains("不存在") {
                AppError::not_found(msg)
            } else {
                AppError::bad_request(msg)
            }
        })?;
    Ok(Json(json!({
        "ok": true,
        "schedule": schedule,
        "schedules": state.workflow_scheduler.list(&entries, &presets),
        "workflows": list_runnable_workflows(&entries),
    })))
}

async fn delete_workflow_schedule(
    State(state): State<AppState>,
    AxumPath(schedule_id): AxumPath<String>,
) -> ApiResult<Json<Value>> {
    if !state.workflow_scheduler.delete(&schedule_id) {
        return Err(AppError::not_found("工作流定时任务不存在"));
    }
    let entries = state.workspace_settings.terminal_tool_entries();
    let presets = state.auth_manager.api_presets_snapshot();
    Ok(Json(json!({
        "ok": true,
        "schedules": state.workflow_scheduler.list(&entries, &presets),
        "workflows": list_runnable_workflows(&entries),
    })))
}

async fn run_workflow_schedule_now(
    State(state): State<AppState>,
    AxumPath(schedule_id): AxumPath<String>,
) -> ApiResult<Json<Value>> {
    let schedule = state
        .workflow_scheduler
        .get(&schedule_id)
        .ok_or_else(|| AppError::not_found("工作流定时任务不存在"))?;
    match schedule.task_kind {
        WorkflowTaskKind::Workflow => {
            let entries = state.workspace_settings.terminal_tool_entries();
            resolve_backend_workflow_actions(&entries, &schedule.workflow_id)
                .map_err(AppError::bad_request)?;
        }
        WorkflowTaskKind::CodexExec => {
            let presets = state.auth_manager.api_presets_snapshot();
            find_enabled_api_preset(&presets, &schedule.preset_id)
                .map_err(AppError::bad_request)?;
        }
        WorkflowTaskKind::AgyActivateAccount => {
            if schedule.agy_account_id.trim().is_empty() {
                return Err(AppError::bad_request("缺少目标 AGY 账号 ID"));
            }
            if !state.agy_manager.has_enabled_account(&schedule.agy_account_id) {
                return Err(AppError::bad_request("目标 AGY 账号不存在或已禁用"));
            }
        }
        WorkflowTaskKind::AccountWarmup => {
            let presets = state.auth_manager.api_presets_snapshot();
            let kind = parse_warmup_kind(&schedule.warmup_kind).map_err(AppError::bad_request)?;
            validate_warmup_targets(&state, kind, &schedule.warmup_account_ids, &presets)
                .map_err(AppError::bad_request)?;
        }
    }
    if !state.workflow_scheduler.try_mark_in_flight(&schedule.id) {
        return Err(AppError {
            status: StatusCode::CONFLICT,
            message: "该工作流定时任务正在执行中，请稍后刷新查看结果。".to_string(),
        });
    }

    let scheduler = state.workflow_scheduler.clone();
    let run_state = state.clone();
    let fired_at = current_timestamp_millis();
    tokio::spawn(async move {
        scheduler
            .execute_and_record(schedule, fired_at, &run_state)
            .await;
    });

    Ok(Json(json!({
        "ok": true,
        "message": "任务已触发，请稍后刷新查看结果。",
    })))
}

fn find_enabled_api_preset<'a>(
    presets: &'a [StoredApiPreset],
    preset_id: &str,
) -> std::result::Result<&'a StoredApiPreset, String> {
    let trimmed = preset_id.trim();
    if trimmed.is_empty() {
        return Err("目标预设 ID 不能为空".to_string());
    }
    let preset = presets
        .iter()
        .find(|p| p.id == trimmed)
        .ok_or_else(|| format!("找不到 API 预设 `{trimmed}`"))?;
    if preset.disabled {
        return Err(format!("API 预设 `{}` 已禁用", preset.name));
    }
    Ok(preset)
}

fn select_preset_for_workflow(
    presets: &[StoredApiPreset],
    selector: &str,
    match_mode: &str,
) -> std::result::Result<String, String> {
    let trimmed = selector.trim();
    if trimmed.is_empty() {
        return Err("指定预设动作缺少 preset_selector".to_string());
    }
    let mode = match_mode.trim().to_lowercase();
    let idx = if mode == PRESET_MATCH_ID {
        select_api_preset_index(presets, ApiPresetLookup::Id(trimmed))
            .map_err(|e| e.to_string())?
    } else if mode == PRESET_MATCH_EXACT_NAME {
        select_api_preset_index(presets, ApiPresetLookup::Name(trimmed))
            .map_err(|e| e.to_string())?
    } else if mode == PRESET_MATCH_UNIQUE_CONTAINS {
        let lower = trimmed.to_lowercase();
        let matched: Vec<usize> = presets
            .iter()
            .enumerate()
            .filter(|(_, p)| !p.disabled && p.name.to_lowercase().contains(&lower))
            .map(|(i, _)| i)
            .collect();
        match matched.len() {
            0 => return Err(format!("未找到名称包含 `{trimmed}` 的可用预设")),
            1 => matched[0],
            _ => return Err(format!("名称包含 `{trimmed}` 的可用预设不唯一")),
        }
    } else {
        select_api_preset_index(presets, ApiPresetLookup::Auto(trimmed))
            .map_err(|e| e.to_string())?
    };
    let preset = presets
        .get(idx)
        .ok_or_else(|| format!("找不到匹配的 API 预设 `{trimmed}`"))?;
    if preset.disabled {
        return Err(format!("API 预设 `{}` 已禁用", preset.name));
    }
    Ok(preset.id.clone())
}

pub fn list_runnable_workflows(entries: &[TerminalToolEntry]) -> Vec<RunnableWorkflowOption> {
    let mut options = Vec::new();
    for entry in entries {
        if entry.kind() != "action" {
            continue;
        }
        if let Ok((label, actions)) = resolve_backend_workflow_actions(entries, entry.id()) {
            let summary = summarize_backend_actions(&actions);
            options.push(RunnableWorkflowOption {
                id: entry.id().to_string(),
                label,
                summary,
            });
        }
    }
    options
}

fn summarize_backend_actions(actions: &[BackendWorkflowAction]) -> String {
    let parts: Vec<String> = actions
        .iter()
        .map(|action| match action {
            BackendWorkflowAction::ActivateAgyTimers { prompt } => {
                format!("激活 AGY 计时（{prompt}）")
            }
            BackendWorkflowAction::Wait { seconds } => format!("等待 {seconds} 秒"),
            BackendWorkflowAction::SwitchApiPreset { selector, .. } => {
                format!("指定预设 {selector}")
            }
            BackendWorkflowAction::SwitchApiPresetRevert => "恢复上一预设".to_string(),
            BackendWorkflowAction::CodexExec { prompt, .. } => {
                format!("Codex 无终端任务（{}）", preview_text(prompt, 24))
            }
        })
        .collect();
    parts.join(" -> ")
}

fn resolve_backend_workflow_actions(
    entries: &[TerminalToolEntry],
    workflow_id: &str,
) -> std::result::Result<(String, Vec<BackendWorkflowAction>), String> {
    let by_id: HashMap<&str, &TerminalToolEntry> =
        entries.iter().map(|entry| (entry.id(), entry)).collect();
    let entry = by_id
        .get(workflow_id)
        .copied()
        .ok_or_else(|| format!("找不到工作流 `{workflow_id}`"))?;
    if entry.kind() != "action" {
        return Err(format!("`{}` 不是可执行工作流动作", entry.label()));
    }
    let mut visiting = HashSet::new();
    let mut resolved = Vec::new();
    collect_backend_actions(&by_id, entry, 0, &mut visiting, &mut resolved)?;
    if resolved.is_empty() {
        return Err(format!("工作流 `{}` 不包含可执行动作", entry.label()));
    }
    Ok((entry.label().to_string(), resolved))
}

fn collect_backend_actions<'a>(
    by_id: &HashMap<&'a str, &'a TerminalToolEntry>,
    entry: &'a TerminalToolEntry,
    depth: usize,
    visiting: &mut HashSet<&'a str>,
    out: &mut Vec<BackendWorkflowAction>,
) -> std::result::Result<(), String> {
    if depth >= MAX_NESTED_WORKFLOW_DEPTH {
        return Err("工作流嵌套层数过深".to_string());
    }
    if !visiting.insert(entry.id()) {
        return Err(format!("工作流存在循环引用：{}", entry.label()));
    }
    for action in entry.actions() {
        match action.kind() {
            TERMINAL_TOOL_ACTION_ACTIVATE_AGY_TIMERS => {
                out.push(BackendWorkflowAction::ActivateAgyTimers {
                    prompt: normalize_prompt(action.value()),
                });
            }
            TERMINAL_TOOL_ACTION_WAIT => {
                let seconds = if action.seconds().is_finite() && action.seconds() > 0.0 {
                    action.seconds().min(MAX_WAIT_ACTION_SECS)
                } else {
                    0.0
                };
                out.push(BackendWorkflowAction::Wait { seconds });
            }
            TERMINAL_TOOL_ACTION_SWITCH_API_PRESET => {
                let selector = action.preset_selector().trim();
                let fallback = action.value().trim();
                let chosen = if selector.is_empty() { fallback } else { selector };
                out.push(BackendWorkflowAction::SwitchApiPreset {
                    selector: chosen.to_string(),
                    match_mode: action.preset_match().trim().to_string(),
                });
            }
            TERMINAL_TOOL_ACTION_SWITCH_API_PRESET_REVERT => {
                out.push(BackendWorkflowAction::SwitchApiPresetRevert);
            }
            TERMINAL_TOOL_ACTION_CODEX_EXEC => {
                out.push(BackendWorkflowAction::CodexExec {
                    prompt: normalize_prompt(action.value()),
                    cwd: action.cwd().trim().to_string(),
                });
            }
            TERMINAL_TOOL_ACTION_RUN_WORKFLOW => {
                let target_id = action.target_entry_id().trim();
                let target = by_id
                    .get(target_id)
                    .copied()
                    .ok_or_else(|| format!("嵌套工作流 `{target_id}` 不存在"))?;
                if target.kind() != "action" {
                    return Err(format!("嵌套目标 `{}` 不是可执行工作流", target.label()));
                }
                collect_backend_actions(by_id, target, depth + 1, visiting, out)?;
            }
            other => {
                visiting.remove(entry.id());
                return Err(format!(
                    "工作流 `{}` 包含仅限活动终端执行的动作 `{other}`，暂不支持后台定时调度",
                    entry.label()
                ));
            }
        }
    }
    visiting.remove(entry.id());
    Ok(())
}

async fn execute_workflow_actions(
    actions: &[BackendWorkflowAction],
    state: &AppState,
    codex_exec_lock: &tokio::sync::Mutex<()>,
    agy_activate_lock: &tokio::sync::Mutex<()>,
) -> std::result::Result<String, String> {
    let mut summaries = Vec::new();
    let mut current_preset_id: Option<String> = None;
    let mut previous_preset_id: Option<String> = None;
    for action in actions {
        match action {
            BackendWorkflowAction::Wait { seconds } => {
                if *seconds > 0.0 {
                    tokio::time::sleep(Duration::from_secs_f64(*seconds)).await;
                }
            }
            BackendWorkflowAction::SwitchApiPreset {
                selector,
                match_mode,
            } => {
                let presets = state.auth_manager.api_presets_snapshot();
                let next_id = select_preset_for_workflow(&presets, selector, match_mode)?;
                if current_preset_id.is_some() {
                    previous_preset_id = current_preset_id.clone();
                }
                current_preset_id = Some(next_id);
            }
            BackendWorkflowAction::SwitchApiPresetRevert => {
                current_preset_id = previous_preset_id.clone();
            }
            BackendWorkflowAction::CodexExec { prompt, cwd } => {
                let preset_id = current_preset_id
                    .as_deref()
                    .ok_or_else(|| "工作流中 `codex_exec` 前缺少 `switch_api_preset`".to_string())?;
                let summary =
                    run_codex_exec_step(state, codex_exec_lock, preset_id, cwd, prompt).await?;
                summaries.push(summary);
            }
            BackendWorkflowAction::ActivateAgyTimers { prompt } => {
                let summary = run_agy_warmup_step(state, agy_activate_lock, &[], prompt).await?;
                summaries.push(summary);
            }
        }
    }
    if summaries.is_empty() {
        Ok("工作流执行完成".to_string())
    } else {
        Ok(summaries.join("；"))
    }
}

async fn run_codex_exec_step(
    state: &AppState,
    codex_exec_lock: &tokio::sync::Mutex<()>,
    preset_id: &str,
    cwd: &str,
    prompt: &str,
) -> std::result::Result<String, String> {
    let _guard = codex_exec_lock.lock().await;
    let resolved_cwd = if cwd.trim().is_empty() {
        state.workspace_root().display().to_string()
    } else {
        cwd.trim().to_string()
    };
    let req = CreateCodexTaskRequest::new(
        CodexTaskMode::Exec,
        CodexTaskPresetSelector::by_id(preset_id),
        resolved_cwd,
        normalize_prompt(prompt),
        Some(CODEX_EXEC_TIMEOUT_SECS),
        None,
    );
    let record = submit_task_and_wait(state, req)
        .await
        .map_err(|err| err.to_string())?;
    if record.status == CodexTaskStatus::Succeeded {
        let model = record.actual_model.as_deref().unwrap_or("-");
        let reply = preview_text(&record.result, 60);
        if reply.is_empty() {
            Ok(format!("model={model} · OK"))
        } else {
            Ok(format!("model={model} · {reply}"))
        }
    } else {
        Err(record
            .error
            .unwrap_or_else(|| format!("codex exec 失败: {:?}", record.status)))
    }
}

async fn run_activate_agy_timers_step(
    agy_manager: &crate::agy::Manager,
    agy_activate_lock: &tokio::sync::Mutex<()>,
    account_ids: Option<Vec<String>>,
    prompt: &str,
) -> std::result::Result<String, String> {
    let _guard = agy_activate_lock.lock().await;
    run_activate_agy_timers_locked(agy_manager, account_ids, prompt).await
}

async fn run_activate_agy_timers_locked(
    agy_manager: &crate::agy::Manager,
    account_ids: Option<Vec<String>>,
    prompt: &str,
) -> std::result::Result<String, String> {
    let wait_deadline = tokio::time::Instant::now() + Duration::from_secs(120);
    let start_res = loop {
        let res = agy_manager.start_activate_timers(
            account_ids.clone(),
            Some(prompt.to_string()),
            500,
        );
        if res.get("already_running").and_then(Value::as_bool) != Some(true) {
            break res;
        }
        if tokio::time::Instant::now() >= wait_deadline {
            return Err("AGY 计时激活任务长时间占用，等待超时".to_string());
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    };
    let total = start_res
        .get("task")
        .and_then(|t| t.get("total"))
        .and_then(Value::as_u64)
        .unwrap_or(0);
    if total == 0 {
        return Err("没有可用的 AGY 账号".to_string());
    }

    let max_wait_secs = total.saturating_mul(90).max(120);
    let deadline = tokio::time::Instant::now() + Duration::from_secs(max_wait_secs);
    loop {
        let status = agy_manager.task_status();
        let Some(task) = status.get("activate_timers") else {
            return Err("无法读取 AGY 计时激活任务状态".to_string());
        };
        if task.get("running").and_then(Value::as_bool) != Some(true) {
            let succeeded = task.get("succeeded").and_then(Value::as_u64).unwrap_or(0);
            let failed = task.get("failed").and_then(Value::as_u64).unwrap_or(0);
            let final_total = task.get("total").and_then(Value::as_u64).unwrap_or(total);
            let restored = task
                .get("restored_original")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let restore_note = if restored {
                "，已恢复原账号"
            } else {
                "，恢复原账号失败"
            };
            if failed > 0 {
                let err_preview: Vec<&str> = task
                    .get("errors")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(Value::as_str)
                            .take(3)
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default();
                let suffix = if err_preview.is_empty() {
                    String::new()
                } else {
                    format!("（{}）", err_preview.join("；"))
                };
                return Err(format!(
                    "激活失败 {failed}/{final_total}（成功 {succeeded}{restore_note}）{suffix}"
                ));
            }
            return Ok(format!("已激活 {succeeded}/{final_total} 个 AGY 账号计时{restore_note}"));
        }
        if tokio::time::Instant::now() >= deadline {
            return Err(format!("AGY 计时激活等待超时（>{max_wait_secs} 秒）"));
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

fn weekly_percentage_is_exhausted(pct: Option<u64>) -> bool {
    pct == Some(0)
}

fn weekly_fraction_is_exhausted(frac: Option<f64>) -> bool {
    frac.is_some_and(|v| v.is_finite() && v <= 0.0001)
}

async fn run_codex_oauth_prompt_once(
    state: &AppState,
    cwd: &str,
    prompt: &str,
) -> std::result::Result<String, String> {
    let user = state
        .workspace_settings
        .terminal_user_profile()
        .map_err(|error| format!("终端用户无效: {error}"))?;
    let current_user = crate::runtime_paths::resolve_current_user_profile();
    let codex = crate::auth::resolve_codex_executable(&crate::auth::codex_command_path_for_user(&user));
    let resolved_cwd = if cwd.trim().is_empty() {
        state.workspace_root().display().to_string()
    } else {
        cwd.trim().to_string()
    };
    let normalized_prompt = normalize_prompt(prompt);
    let mut command = if current_user
        .as_ref()
        .is_some_and(|current| current.uid == user.uid)
    {
        tokio::process::Command::new(&codex)
    } else {
        #[cfg(unix)]
        {
            let mut cmd = tokio::process::Command::new("runuser");
            cmd.arg("-u").arg(&user.name).arg("--").arg(&codex);
            cmd
        }
        #[cfg(not(unix))]
        {
            return Err("当前平台不支持以其他终端用户执行 Codex 任务".to_string());
        }
    };
    command
        .arg("exec")
        .arg("--ephemeral")
        .arg("--skip-git-repo-check")
        .arg("--color")
        .arg("never")
        .arg("--cd")
        .arg(&resolved_cwd)
        .arg(&normalized_prompt)
        .current_dir(&resolved_cwd)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    let child = command
        .spawn()
        .map_err(|err| format!("启动 codex exec 失败: {err}"))?;
    let output = tokio::time::timeout(Duration::from_secs(60), child.wait_with_output())
        .await
        .map_err(|_| "codex exec 预热超时（>60 秒）".to_string())?
        .map_err(|err| format!("等待 codex exec 结束失败: {err}"))?;
    if output.status.success() {
        let reply = preview_text(&String::from_utf8_lossy(&output.stdout), 60);
        Ok(if reply.is_empty() {
            "OK".to_string()
        } else {
            reply
        })
    } else {
        let stderr = preview_text(&String::from_utf8_lossy(&output.stderr), 120);
        let stdout = preview_text(&String::from_utf8_lossy(&output.stdout), 120);
        let detail = if !stderr.is_empty() { stderr } else { stdout };
        if detail.is_empty() {
            Err(format!("codex exec 退出码 {:?}", output.status.code()))
        } else {
            Err(detail)
        }
    }
}

async fn run_codex_oauth_warmup_step(
    state: &AppState,
    codex_exec_lock: &tokio::sync::Mutex<()>,
    account_ids: &[String],
    cwd: &str,
    prompt: &str,
) -> std::result::Result<String, String> {
    let _guard = codex_exec_lock.lock().await;
    let resolved_cwd = if cwd.trim().is_empty() {
        state.workspace_root().display().to_string()
    } else {
        cwd.trim().to_string()
    };
    let all_presets = state.auth_manager.auth_presets_snapshot();
    let targets: Vec<_> = if account_ids.is_empty() {
        all_presets.into_iter().filter(|p| !p.disabled).collect()
    } else {
        let mut selected = Vec::new();
        for id in account_ids {
            if let Some(p) = all_presets.iter().find(|p| p.id == *id && !p.disabled) {
                selected.push(p.clone());
            }
        }
        selected
    };
    if targets.is_empty() {
        return Err("没有可用的 Codex OAuth 账号".to_string());
    }

    let mut live_snapshot: Option<crate::auth::LiveCodexPresetSnapshot> = None;
    let mut succeeded = 0usize;
    let mut skipped_exhausted = 0usize;
    let mut failures: Vec<String> = Vec::new();

    for preset in &targets {
        let label = if !preset.name.trim().is_empty() {
            preset.name.trim()
        } else {
            preset.id.as_str()
        };
        if weekly_percentage_is_exhausted(preset.details.weekly_percentage) {
            match crate::auth::refresh_auth_preset_quota_internal(state, &preset.id).await {
                Ok(refreshed) => {
                    if weekly_percentage_is_exhausted(refreshed.details.weekly_percentage) {
                        skipped_exhausted += 1;
                        continue;
                    }
                }
                Err(err) => {
                    failures.push(format!("{label}：刷新额度失败 ({})", err.message));
                    continue;
                }
            }
        }

        if live_snapshot.is_none() {
            match crate::auth::snapshot_live_codex_preset(state).await {
                Ok(snap) => live_snapshot = Some(snap),
                Err(err) => {
                    failures.push(format!("读取原 Codex 配置失败 ({})", err.message));
                    break;
                }
            }
        }

        if let Err(err) =
            crate::auth::apply_auth_preset_for_run(state, &preset.id, &resolved_cwd).await
        {
            failures.push(format!("{label}：切换账号失败 ({})", err.message));
            continue;
        }

        match run_codex_oauth_prompt_once(state, &resolved_cwd, prompt).await {
            Ok(_) => {
                succeeded += 1;
                let _ = crate::auth::refresh_auth_preset_quota_internal(state, &preset.id).await;
            }
            Err(err) => {
                failures.push(format!("{label}：{err}"));
            }
        }
    }

    let mut restore_err_note = String::new();
    if let Some(snap) = live_snapshot.as_ref() {
        if let Err(err) = crate::auth::restore_live_codex_preset(state, snap, &resolved_cwd).await {
            restore_err_note = format!("；恢复原配置失败: {}", err.message);
        }
    }

    let total = targets.len();
    if !failures.is_empty() || !restore_err_note.is_empty() {
        let preview = failures.iter().take(3).cloned().collect::<Vec<_>>().join("；");
        let suffix = if preview.is_empty() {
            String::new()
        } else {
            format!("（{preview}）")
        };
        Err(format!(
            "Codex OAuth 预热部分失败：成功 {succeeded}/{total}，周限为 0 跳过 {skipped_exhausted}，失败 {}{}{restore_err_note}",
            failures.len(),
            suffix
        ))
    } else if skipped_exhausted > 0 {
        Ok(format!(
            "Codex OAuth 预热完成：成功 {succeeded}/{total}，周限仍为 0% 已刷新并跳过 {skipped_exhausted}"
        ))
    } else {
        Ok(format!("已预热 {succeeded}/{total} 个 Codex OAuth 账号"))
    }
}

async fn run_agy_warmup_step(
    state: &AppState,
    agy_activate_lock: &tokio::sync::Mutex<()>,
    account_ids: &[String],
    prompt: &str,
) -> std::result::Result<String, String> {
    let _guard = agy_activate_lock.lock().await;
    let filter = (!account_ids.is_empty()).then_some(account_ids);
    let targets = state.agy_manager.enabled_account_snapshots(filter);
    if targets.is_empty() {
        return Err("没有可用的 AGY 账号".to_string());
    }

    let mut ready_ids = Vec::new();
    let mut skipped_exhausted = 0usize;
    let mut refresh_errors: Vec<String> = Vec::new();

    for acc in &targets {
        let cached_frac = crate::agy::extract_weekly_remaining_fraction(&acc.quota_cache);
        if weekly_fraction_is_exhausted(cached_frac) {
            let res = state.agy_manager.quota_detached(&acc.id).await;
            if res.get("ok").and_then(Value::as_bool) != Some(true) {
                let err_msg = res
                    .get("error")
                    .and_then(|v| {
                        v.as_str()
                            .map(str::to_string)
                            .or_else(|| v.get("message").and_then(Value::as_str).map(str::to_string))
                    })
                    .unwrap_or_else(|| "额度刷新失败".to_string());
                refresh_errors.push(format!("{}：{}", acc.name, err_msg));
                continue;
            }
            let fresh_frac = crate::agy::extract_weekly_remaining_fraction(&res);
            if weekly_fraction_is_exhausted(fresh_frac) {
                skipped_exhausted += 1;
                continue;
            }
        }
        ready_ids.push(acc.id.clone());
    }

    if ready_ids.is_empty() {
        if refresh_errors.is_empty() {
            return Ok(format!(
                "全部 {skipped_exhausted} 个 AGY 账号周限仍为 0%，已刷新额度并跳过预热"
            ));
        }
        let preview = refresh_errors
            .iter()
            .take(3)
            .cloned()
            .collect::<Vec<_>>()
            .join("；");
        return Err(format!(
            "AGY 预热无可激活账号：周限为 0 跳过 {skipped_exhausted}，刷新失败 {}（{preview}）",
            refresh_errors.len()
        ));
    }

    let activate_res =
        run_activate_agy_timers_locked(&state.agy_manager, Some(ready_ids), prompt).await;
    match activate_res {
        Ok(msg) => {
            if skipped_exhausted == 0 && refresh_errors.is_empty() {
                Ok(msg)
            } else if refresh_errors.is_empty() {
                Ok(format!("{msg}；周限仍为 0% 已刷新并跳过 {skipped_exhausted} 个"))
            } else {
                let preview = refresh_errors
                    .iter()
                    .take(2)
                    .cloned()
                    .collect::<Vec<_>>()
                    .join("；");
                Err(format!(
                    "{msg}；周限为 0 跳过 {skipped_exhausted} 个，刷新失败 {} 个（{preview}）",
                    refresh_errors.len()
                ))
            }
        }
        Err(err) => {
            if skipped_exhausted > 0 {
                Err(format!("{err}；另已跳过周限为 0% 的 {skipped_exhausted} 个账号"))
            } else {
                Err(err)
            }
        }
    }
}

async fn run_account_warmup_step(
    state: &AppState,
    codex_exec_lock: &tokio::sync::Mutex<()>,
    agy_activate_lock: &tokio::sync::Mutex<()>,
    warmup_kind: &str,
    account_ids: &[String],
    cwd: &str,
    prompt: &str,
) -> std::result::Result<String, String> {
    match warmup_kind.trim() {
        "codex_oauth" => {
            run_codex_oauth_warmup_step(state, codex_exec_lock, account_ids, cwd, prompt).await
        }
        "agy" => run_agy_warmup_step(state, agy_activate_lock, account_ids, prompt).await,
        "api" => {
            if account_ids.is_empty() {
                return Err("API 预设预热缺少目标预设".to_string());
            }
            let mut succeeded = 0usize;
            let mut failures: Vec<String> = Vec::new();
            for pid in account_ids {
                match run_codex_exec_step(state, codex_exec_lock, pid, cwd, prompt).await {
                    Ok(_) => succeeded += 1,
                    Err(err) => failures.push(format!("{pid}：{err}")),
                }
            }
            let total = account_ids.len();
            if failures.is_empty() {
                Ok(format!("已预热 {succeeded}/{total} 个 API 预设"))
            } else {
                Err(format!(
                    "API 预设预热失败 {}/{total}（{}）",
                    failures.len(),
                    failures.iter().take(3).cloned().collect::<Vec<_>>().join("；")
                ))
            }
        }
        other => Err(format!("不支持的账号预热类型: {other}")),
    }
}

fn normalize_prompt(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        "回复OK".to_string()
    } else {
        trimmed.chars().take(500).collect()
    }
}

fn preview_text(raw: &str, max_chars: usize) -> String {
    let single_line: String = raw
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out: String = single_line.chars().take(max_chars).collect();
    if single_line.chars().count() > max_chars {
        out.push('…');
    }
    out
}

fn schedule_to_info(
    schedule: &WorkflowSchedule,
    live_workflow_label: &str,
    live_preset_name: &str,
    last_result: Option<WorkflowScheduleResult>,
    running: bool,
) -> WorkflowScheduleInfo {
    WorkflowScheduleInfo {
        id: schedule.id.clone(),
        name: schedule.name.clone(),
        task_kind: match schedule.task_kind {
            WorkflowTaskKind::Workflow => "workflow".to_string(),
            WorkflowTaskKind::CodexExec => "codex_exec".to_string(),
            WorkflowTaskKind::AgyActivateAccount => "agy_activate_account".to_string(),
            WorkflowTaskKind::AccountWarmup => "account_warmup".to_string(),
        },
        workflow_id: schedule.workflow_id.clone(),
        workflow_label: live_workflow_label.to_string(),
        preset_id: schedule.preset_id.clone(),
        preset_name: live_preset_name.to_string(),
        agy_account_id: schedule.agy_account_id.clone(),
        agy_account_name: schedule.agy_account_name.clone(),
        auto_managed: schedule.auto_managed,
        warmup_kind: schedule.warmup_kind.clone(),
        warmup_account_ids: schedule.warmup_account_ids.clone(),
        prompt: schedule.prompt.clone(),
        cwd: schedule.cwd.clone(),
        schedule_type: match schedule.schedule_type {
            WorkflowScheduleType::Daily => "daily".to_string(),
            WorkflowScheduleType::Weekly => "weekly".to_string(),
            WorkflowScheduleType::Interval => "interval".to_string(),
            WorkflowScheduleType::Once => "once".to_string(),
        },
        schedule_desc: describe_schedule(schedule),
        time: schedule.schedule_params.time.clone(),
        weekdays: schedule.schedule_params.weekdays.clone(),
        interval_minutes: schedule.schedule_params.interval_minutes,
        fire_at_millis: schedule.schedule_params.fire_at_millis,
        enabled: schedule.enabled,
        created_at_millis: schedule.created_at_millis,
        last_fired_at_millis: schedule.last_fired_at_millis,
        next_fire_at_millis: schedule.next_fire_at_millis,
        last_result,
        running,
    }
}

fn describe_schedule(schedule: &WorkflowSchedule) -> String {
    match schedule.schedule_type {
        WorkflowScheduleType::Daily => format!("每天 {}", schedule.schedule_params.time),
        WorkflowScheduleType::Weekly => format!(
            "每周{} {}",
            weekdays_desc(&schedule.schedule_params.weekdays),
            schedule.schedule_params.time
        ),
        WorkflowScheduleType::Interval => {
            let mins = schedule.schedule_params.interval_minutes;
            if mins >= 60 && mins % 60 == 0 {
                format!("每 {} 小时", mins / 60)
            } else {
                format!("每 {mins} 分钟")
            }
        }
        WorkflowScheduleType::Once => {
            if schedule.auto_managed {
                "单次（周限恢复）".to_string()
            } else {
                "单次".to_string()
            }
        }
    }
}

fn weekday_name(weekday: u32) -> &'static str {
    match weekday {
        0 => "日",
        1 => "一",
        2 => "二",
        3 => "三",
        4 => "四",
        5 => "五",
        6 => "六",
        _ => "?",
    }
}

fn weekdays_desc(weekdays: &[u32]) -> String {
    if weekdays.is_empty() {
        return String::new();
    }
    let mut sorted: Vec<u32> = weekdays.to_vec();
    sorted.sort();
    sorted.dedup();
    sorted.sort_by_key(|&d| if d == 0 { 7 } else { d });
    sorted
        .iter()
        .map(|&d| format!("周{}", weekday_name(d)))
        .collect::<Vec<_>>()
        .join("、")
}

fn parse_task_kind(raw: &str) -> std::result::Result<WorkflowTaskKind, String> {
    match raw.trim().to_lowercase().as_str() {
        "" | "workflow" => Ok(WorkflowTaskKind::Workflow),
        "codex_exec" | "codex-exec" => Ok(WorkflowTaskKind::CodexExec),
        "agy_activate_account" | "agy-activate-account" => {
            Ok(WorkflowTaskKind::AgyActivateAccount)
        }
        "account_warmup" | "account-warmup" => Ok(WorkflowTaskKind::AccountWarmup),
        other => Err(format!(
            "不支持的任务子类型 `{other}`，请使用 workflow、codex_exec、account_warmup 或 agy_activate_account"
        )),
    }
}

fn parse_warmup_kind(raw: &str) -> std::result::Result<&'static str, String> {
    match raw.trim().to_lowercase().as_str() {
        "codex_oauth" | "codex-oauth" | "oauth" => Ok("codex_oauth"),
        "agy" => Ok("agy"),
        "api" => Ok("api"),
        other => Err(format!(
            "不支持的预热账号类型 `{other}`，请使用 codex_oauth、agy 或 api"
        )),
    }
}

fn normalize_warmup_account_ids(ids: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for raw in ids {
        let trimmed = raw.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn validate_warmup_targets(
    state: &AppState,
    warmup_kind: &str,
    account_ids: &[String],
    api_presets: &[StoredApiPreset],
) -> std::result::Result<(Vec<String>, String), String> {
    let normalized_ids = normalize_warmup_account_ids(account_ids);
    match warmup_kind {
        "codex_oauth" => {
            let auth_presets = state.auth_manager.auth_presets_snapshot();
            if normalized_ids.is_empty() {
                if !auth_presets.iter().any(|p| !p.disabled) {
                    return Err("没有已启用的 Codex OAuth 账号".to_string());
                }
                Ok((normalized_ids, "全部启用 Codex OAuth".to_string()))
            } else {
                let mut names = Vec::new();
                for id in &normalized_ids {
                    let Some(found) = auth_presets.iter().find(|p| p.id == *id && !p.disabled) else {
                        return Err(format!("Codex OAuth 账号 `{id}` 不存在或已禁用"));
                    };
                    names.push(if !found.name.trim().is_empty() {
                        found.name.trim().to_string()
                    } else {
                        found.id.clone()
                    });
                }
                Ok((normalized_ids, names.join("、")))
            }
        }
        "agy" => {
            if normalized_ids.is_empty() {
                let all = state.agy_manager.enabled_account_snapshots(None);
                if all.is_empty() {
                    return Err("没有已启用的 AGY 账号".to_string());
                }
                Ok((normalized_ids, "全部启用 AGY".to_string()))
            } else {
                let matched = state.agy_manager.enabled_account_snapshots(Some(&normalized_ids));
                if matched.len() != normalized_ids.len() {
                    return Err("所选 AGY 账号中包含不存在或已禁用的账号".to_string());
                }
                let names: Vec<String> = matched.into_iter().map(|a| a.name).collect();
                Ok((normalized_ids, names.join("、")))
            }
        }
        "api" => {
            if normalized_ids.is_empty() {
                return Err("API 预设预热至少选择一个启用的 API 预设".to_string());
            }
            let mut names = Vec::new();
            for id in &normalized_ids {
                let preset = find_enabled_api_preset(api_presets, id)?;
                names.push(preset.name.clone());
            }
            Ok((normalized_ids, names.join("、")))
        }
        other => Err(format!("不支持的预热账号类型 `{other}`")),
    }
}

fn parse_schedule_type(s: &str) -> Option<WorkflowScheduleType> {
    match s.trim().to_lowercase().as_str() {
        "daily" => Some(WorkflowScheduleType::Daily),
        "weekly" => Some(WorkflowScheduleType::Weekly),
        "interval" => Some(WorkflowScheduleType::Interval),
        "once" => Some(WorkflowScheduleType::Once),
        _ => None,
    }
}

fn validate_request(req: &WorkflowScheduleRequest) -> Result<(WorkflowTaskKind, WorkflowScheduleType)> {
    if req.name.trim().is_empty() {
        anyhow::bail!("任务名称不能为空");
    }
    let kind = parse_task_kind(&req.task_kind).map_err(|msg| anyhow::anyhow!(msg))?;
    match kind {
        WorkflowTaskKind::Workflow => {
            if req.workflow_id.trim().is_empty() {
                anyhow::bail!("工作流 ID 不能为空");
            }
        }
        WorkflowTaskKind::CodexExec => {
            if req.preset_id.trim().is_empty() {
                anyhow::bail!("目标预设 ID 不能为空");
            }
        }
        WorkflowTaskKind::AgyActivateAccount => {
            anyhow::bail!("AGY 单账号定时激活任务由额度刷新自动管理，不能手动新建");
        }
        WorkflowTaskKind::AccountWarmup => {
            let kind = parse_warmup_kind(&req.warmup_kind).map_err(|msg| anyhow::anyhow!(msg))?;
            if kind == "api" && normalize_warmup_account_ids(&req.warmup_account_ids).is_empty() {
                anyhow::bail!("API 预设预热至少选择一个启用的 API 预设");
            }
        }
    }
    let sched_type = parse_schedule_type(&req.schedule_type)
        .ok_or_else(|| anyhow::anyhow!("调度类型无效，请使用 daily、weekly、interval 或 once"))?;
    let params = WorkflowScheduleParams {
        time: req.time.clone(),
        weekdays: req.weekdays.clone(),
        interval_minutes: req.interval_minutes,
        fire_at_millis: 0,
    };
    validate_schedule_params(&sched_type, &params)?;
    Ok((kind, sched_type))
}

fn validate_schedule_params(
    sched_type: &WorkflowScheduleType,
    params: &WorkflowScheduleParams,
) -> Result<()> {
    match sched_type {
        WorkflowScheduleType::Daily | WorkflowScheduleType::Weekly => {
            if parse_hhmm(&params.time).is_none() {
                anyhow::bail!("时间格式无效，请使用 HH:MM 格式");
            }
            if *sched_type == WorkflowScheduleType::Weekly && params.weekdays.is_empty() {
                anyhow::bail!("每周模式至少选择一个星期");
            }
            if *sched_type == WorkflowScheduleType::Weekly
                && params.weekdays.iter().any(|&d| d > 6)
            {
                anyhow::bail!("星期无效，请使用 0-6（0=周日）");
            }
        }
        WorkflowScheduleType::Interval => {
            if params.interval_minutes == 0 {
                anyhow::bail!("间隔分钟数必须大于 0");
            }
        }
        WorkflowScheduleType::Once => {
            if params.fire_at_millis == 0 {
                anyhow::bail!("单次执行时间不能为空");
            }
        }
    }
    Ok(())
}

fn parse_hhmm(s: &str) -> Option<(u8, u8)> {
    let (h, m) = s.trim().split_once(':')?;
    let h: u8 = h.parse().ok()?;
    let m: u8 = m.parse().ok()?;
    (h < 24 && m < 60).then_some((h, m))
}

fn compute_next_fire_at(schedule: &WorkflowSchedule, now_millis: u64) -> u64 {
    match schedule.schedule_type {
        WorkflowScheduleType::Daily => {
            let Some((h, m)) = parse_hhmm(&schedule.schedule_params.time) else {
                return 0;
            };
            next_daily_fire(now_millis, h, m)
        }
        WorkflowScheduleType::Weekly => {
            let Some((h, m)) = parse_hhmm(&schedule.schedule_params.time) else {
                return 0;
            };
            if schedule.schedule_params.weekdays.is_empty() {
                return 0;
            }
            schedule
                .schedule_params
                .weekdays
                .iter()
                .filter_map(|&d| {
                    let t = next_weekly_fire(now_millis, weekday_from_u32(d), h, m);
                    (t > 0).then_some(t)
                })
                .min()
                .unwrap_or(0)
        }
        WorkflowScheduleType::Interval => {
            let interval_ms = schedule.schedule_params.interval_minutes * 60 * 1000;
            if interval_ms == 0 {
                return 0;
            }
            let base = if schedule.last_fired_at_millis > 0 {
                schedule.last_fired_at_millis
            } else {
                now_millis
            };
            let mut result = base + interval_ms;
            while result <= now_millis {
                result += interval_ms;
            }
            result
        }
        WorkflowScheduleType::Once => {
            if schedule.schedule_params.fire_at_millis > now_millis {
                schedule.schedule_params.fire_at_millis
            } else {
                0
            }
        }
    }
}

fn weekday_from_u32(n: u32) -> Weekday {
    match n {
        0 => Weekday::Sunday,
        1 => Weekday::Monday,
        2 => Weekday::Tuesday,
        3 => Weekday::Wednesday,
        4 => Weekday::Thursday,
        5 => Weekday::Friday,
        6 => Weekday::Saturday,
        _ => Weekday::Sunday,
    }
}

fn next_daily_fire(now_millis: u64, hour: u8, minute: u8) -> u64 {
    let now = runtime_paths_core::local_time::now_local_offset_datetime();
    let target_time = time::Time::from_hms(hour, minute, 0).unwrap_or(time::Time::MIDNIGHT);
    let today_ms = now
        .date()
        .with_time(target_time)
        .assume_offset(now.offset())
        .unix_timestamp() as u64
        * 1000;
    if today_ms > now_millis {
        today_ms
    } else {
        now.date()
            .next_day()
            .unwrap_or(now.date())
            .with_time(target_time)
            .assume_offset(now.offset())
            .unix_timestamp() as u64
            * 1000
    }
}

fn next_weekly_fire(now_millis: u64, target_weekday: Weekday, hour: u8, minute: u8) -> u64 {
    let now = runtime_paths_core::local_time::now_local_offset_datetime();
    let target_time = time::Time::from_hms(hour, minute, 0).unwrap_or(time::Time::MIDNIGHT);
    let mut candidate = now
        .date()
        .with_time(target_time)
        .assume_offset(now.offset());
    for _ in 0..8 {
        if candidate.weekday() == target_weekday
            && (candidate.unix_timestamp() as u64 * 1000) > now_millis
        {
            return candidate.unix_timestamp() as u64 * 1000;
        }
        candidate = candidate
            .date()
            .next_day()
            .unwrap_or(candidate.date())
            .with_time(target_time)
            .assume_offset(now.offset());
    }
    now_millis + 7 * 24 * 60 * 60 * 1000
}

fn load_registry(file: &Path) -> Result<StoredWorkflowScheduleRegistry> {
    if !file.exists() {
        return Ok(StoredWorkflowScheduleRegistry::default());
    }
    let content = fs::read(file)
        .with_context(|| format!("cannot read workflow schedule registry {}", file.display()))?;
    serde_json::from_slice(&content)
        .with_context(|| format!("cannot parse workflow schedule registry {}", file.display()))
}

fn persist_registry(file: &Path, registry: &StoredWorkflowScheduleRegistry) -> Result<()> {
    let content = serde_json::to_vec_pretty(registry)
        .context("cannot serialize workflow schedule registry")?;
    crate::private_file::write_atomic_with_parent(file, &content)
        .with_context(|| format!("cannot write workflow schedule registry {}", file.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempCleanup(PathBuf);
    impl Drop for TempCleanup {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir().join(format!("{label}-{}-{nanos}", std::process::id()))
    }

    fn sample_entries() -> Vec<TerminalToolEntry> {
        serde_json::from_value(json!([
            {
                "id": "activate_agy_timers_workflow",
                "root_key": "tools",
                "kind": "action",
                "label": "激活agy计时",
                "actions": [
                    { "kind": "activate_agy_timers", "value": "回复OK", "seconds": 0 }
                ]
            },
            {
                "id": "nested_agy_wait",
                "root_key": "tools",
                "kind": "action",
                "label": "等待后激活agy",
                "actions": [
                    { "kind": "wait", "seconds": 1.5 },
                    { "kind": "run_workflow", "target_entry_id": "activate_agy_timers_workflow" }
                ]
            },
            {
                "id": "switch_and_exec",
                "root_key": "tools",
                "kind": "action",
                "label": "定时Codex执行",
                "actions": [
                    { "kind": "switch_api_preset", "preset_selector": "sub2api_glm5.3-flash", "preset_match": "exact_name" },
                    { "kind": "codex_exec", "value": "回复OK", "cwd": "/home/codes/tools/webClx" }
                ]
            },
            {
                "id": "interactive_fork",
                "root_key": "tools",
                "kind": "action",
                "label": "fork",
                "actions": [
                    { "kind": "fork_session" }
                ]
            },
            {
                "id": "cycle_a",
                "root_key": "tools",
                "kind": "action",
                "label": "循环A",
                "actions": [
                    { "kind": "run_workflow", "target_entry_id": "cycle_b" }
                ]
            },
            {
                "id": "cycle_b",
                "root_key": "tools",
                "kind": "action",
                "label": "循环B",
                "actions": [
                    { "kind": "run_workflow", "target_entry_id": "cycle_a" }
                ]
            }
        ]))
        .unwrap()
    }

    #[test]
    fn next_daily_and_weekly_fire_use_local_timezone() {
        let now = runtime_paths_core::local_time::now_local_offset_datetime();
        let now_ms = current_timestamp_millis();
        let daily_ms = next_daily_fire(now_ms, now.hour(), now.minute());
        assert!(daily_ms > now_ms);
        assert!(daily_ms <= now_ms + 25 * 3600 * 1000);
        let daily_parts =
            runtime_paths_core::local_time::unix_epoch_to_local_parts((daily_ms / 1000) as i64)
                .unwrap();
        assert_eq!(daily_parts.hour, now.hour());
        assert_eq!(daily_parts.minute, now.minute());

        let weekly_ms = next_weekly_fire(now_ms, now.weekday(), now.hour(), now.minute());
        assert!(weekly_ms > now_ms);
        assert!(weekly_ms <= now_ms + 8 * 24 * 3600 * 1000);
    }

    #[test]
    fn list_runnable_workflows_includes_agy_and_excludes_interactive_entries() {
        let entries = sample_entries();
        let options = list_runnable_workflows(&entries);
        let ids: Vec<&str> = options.iter().map(|o| o.id.as_str()).collect();
        assert!(ids.contains(&"activate_agy_timers_workflow"));
        assert!(ids.contains(&"nested_agy_wait"));
        assert!(ids.contains(&"switch_and_exec"));
        assert!(!ids.contains(&"interactive_fork"));
        assert!(!ids.contains(&"cycle_a"));
    }

    #[test]
    fn resolve_backend_workflow_actions_expands_nested_and_rejects_cycles() {
        let entries = sample_entries();
        let (label, actions) =
            resolve_backend_workflow_actions(&entries, "nested_agy_wait").unwrap();
        assert_eq!(label, "等待后激活agy");
        assert_eq!(
            actions,
            vec![
                BackendWorkflowAction::Wait { seconds: 1.5 },
                BackendWorkflowAction::ActivateAgyTimers {
                    prompt: "回复OK".to_string()
                }
            ]
        );
        let err = resolve_backend_workflow_actions(&entries, "cycle_a").unwrap_err();
        assert!(err.contains("循环引用"), "unexpected error: {err}");
    }

    #[test]
    fn resolve_backend_workflow_actions_supports_switch_and_codex_exec() {
        let entries = sample_entries();
        let (label, actions) =
            resolve_backend_workflow_actions(&entries, "switch_and_exec").unwrap();
        assert_eq!(label, "定时Codex执行");
        assert_eq!(
            actions,
            vec![
                BackendWorkflowAction::SwitchApiPreset {
                    selector: "sub2api_glm5.3-flash".to_string(),
                    match_mode: "exact_name".to_string(),
                },
                BackendWorkflowAction::CodexExec {
                    prompt: "回复OK".to_string(),
                    cwd: "/home/codes/tools/webClx".to_string(),
                },
            ]
        );
    }

    #[test]
    fn workflow_scheduler_crud_persists_and_reloads() {
        let tmp = unique_temp_dir("webclx-workflow-scheduler-test");
        fs::create_dir_all(&tmp).unwrap();
        let _cleanup = TempCleanup(tmp.clone());
        let state_file = tmp.join(".webclx-terminal-sessions.json");
        let entries = sample_entries();

        let scheduler = WorkflowScheduler::new(&state_file);
        let created = scheduler
            .create(
                WorkflowScheduleRequest {
                    name: "每日 05:00 激活 AGY 计时".to_string(),
                    task_kind: "workflow".to_string(),
                    workflow_id: "activate_agy_timers_workflow".to_string(),
                    preset_id: String::new(),
                    warmup_kind: String::new(),
                    warmup_account_ids: Vec::new(),
                    prompt: String::new(),
                    cwd: String::new(),
                    schedule_type: "daily".to_string(),
                    time: "05:00".to_string(),
                    weekdays: Vec::new(),
                    interval_minutes: 0,
                    enabled: true,
                },
                "激活agy计时".to_string(),
                String::new(),
            )
            .unwrap();
        assert_eq!(created.id, "wfs-1");
        assert_eq!(created.task_kind, "workflow");
        assert_eq!(created.schedule_desc, "每天 05:00");
        assert!(created.next_fire_at_millis > 0);

        let updated = scheduler
            .update(
                &created.id,
                WorkflowScheduleUpdateRequest {
                    name: None,
                    workflow_id: None,
                    preset_id: None,
                    warmup_kind: None,
                    warmup_account_ids: None,
                    prompt: None,
                    cwd: None,
                    schedule_type: None,
                    time: Some("05:30".to_string()),
                    weekdays: None,
                    interval_minutes: None,
                    enabled: Some(false),
                },
                &entries,
                &[],
            )
            .unwrap();
        assert_eq!(updated.time, "05:30");
        assert!(!updated.enabled);
        assert_eq!(updated.next_fire_at_millis, 0);

        let reloaded = WorkflowScheduler::new(&state_file);
        let list = reloaded.list(&entries, &[]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "wfs-1");
        assert_eq!(list[0].time, "05:30");
        assert!(!list[0].enabled);

        assert!(reloaded.delete(&created.id));
        assert!(reloaded.list(&entries, &[]).is_empty());
    }

    #[test]
    fn workflow_scheduler_codex_exec_crud_persists_and_reloads() {
        let tmp = unique_temp_dir("webclx-workflow-codex-exec-test");
        fs::create_dir_all(&tmp).unwrap();
        let _cleanup = TempCleanup(tmp.clone());
        let state_file = tmp.join(".webclx-terminal-sessions.json");

        let scheduler = WorkflowScheduler::new(&state_file);
        let created = scheduler
            .create(
                WorkflowScheduleRequest {
                    name: "每日 05:00 激活 GLM".to_string(),
                    task_kind: "codex_exec".to_string(),
                    workflow_id: String::new(),
                    preset_id: "api-1788531741229".to_string(),
                    warmup_kind: String::new(),
                    warmup_account_ids: Vec::new(),
                    prompt: "  ".to_string(),
                    cwd: "/home/codes/tools/webClx".to_string(),
                    schedule_type: "daily".to_string(),
                    time: "05:00".to_string(),
                    weekdays: Vec::new(),
                    interval_minutes: 0,
                    enabled: true,
                },
                String::new(),
                "sub2api_glm5.3-flash".to_string(),
            )
            .unwrap();
        assert_eq!(created.id, "wfs-1");
        assert_eq!(created.task_kind, "codex_exec");
        assert_eq!(created.preset_id, "api-1788531741229");
        assert_eq!(created.preset_name, "sub2api_glm5.3-flash");
        assert_eq!(created.prompt, "回复OK");
        assert_eq!(created.schedule_desc, "每天 05:00");

        let reloaded = WorkflowScheduler::new(&state_file);
        let list = reloaded.list(&[], &[]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].task_kind, "codex_exec");
        assert_eq!(list[0].preset_id, "api-1788531741229");
        assert_eq!(list[0].prompt, "回复OK");
    }

    #[test]
    fn once_schedule_computes_next_and_describes_properly() {
        let now_ms = current_timestamp_millis();
        let future_ms = now_ms + 300_000;
        let past_ms = now_ms.saturating_sub(60_000);

        let auto_schedule = WorkflowSchedule {
            id: WorkflowScheduler::agy_weekly_schedule_id("acc-1"),
            name: "AGY 周限恢复激活 · acc-1".to_string(),
            task_kind: WorkflowTaskKind::AgyActivateAccount,
            workflow_id: String::new(),
            workflow_label: String::new(),
            preset_id: String::new(),
            preset_name: String::new(),
            agy_account_id: "acc-1".to_string(),
            agy_account_name: "acc-1@example.com".to_string(),
            auto_managed: true,
            warmup_kind: String::new(),
            warmup_account_ids: Vec::new(),
            prompt: "回复OK".to_string(),
            cwd: String::new(),
            schedule_type: WorkflowScheduleType::Once,
            schedule_params: WorkflowScheduleParams {
                fire_at_millis: future_ms,
                ..Default::default()
            },
            enabled: true,
            created_at_millis: now_ms,
            last_fired_at_millis: 0,
            next_fire_at_millis: future_ms,
        };
        assert_eq!(compute_next_fire_at(&auto_schedule, now_ms), future_ms);
        assert_eq!(describe_schedule(&auto_schedule), "单次（周限恢复）");

        let info = schedule_to_info(&auto_schedule, "", "", None, false);
        assert_eq!(info.task_kind, "agy_activate_account");
        assert_eq!(info.schedule_type, "once");
        assert_eq!(info.agy_account_id, "acc-1");
        assert_eq!(info.agy_account_name, "acc-1@example.com");
        assert!(info.auto_managed);
        assert_eq!(info.fire_at_millis, future_ms);

        let mut manual_once = auto_schedule.clone();
        manual_once.auto_managed = false;
        manual_once.schedule_params.fire_at_millis = past_ms;
        assert_eq!(compute_next_fire_at(&manual_once, now_ms), 0);
        assert_eq!(describe_schedule(&manual_once), "单次");
    }

    #[test]
    fn sync_agy_weekly_activation_handles_cycles_disable_and_removal() {
        let tmp = unique_temp_dir("webclx-agy-weekly-sync-test");
        fs::create_dir_all(&tmp).unwrap();
        let _cleanup = TempCleanup(tmp.clone());
        let state_file = tmp.join(".webclx-terminal-sessions.json");
        let scheduler = WorkflowScheduler::new(&state_file);

        let now_ms = current_timestamp_millis();
        let cycle1_reset = now_ms + 3_600_000;
        let cycle1_expected_fire = cycle1_reset + AGY_WEEKLY_ACTIVATE_BUFFER_MS;

        // Past reset time is ignored and creates nothing.
        let past_res = scheduler.sync_agy_weekly_activation(
            "acc-1",
            "Acc One",
            Some(now_ms.saturating_sub(1000)),
            true,
        );
        assert!(past_res.is_none());
        assert!(scheduler.list(&[], &[]).is_empty());

        // Future reset time creates deterministic schedule.
        let created_res = scheduler
            .sync_agy_weekly_activation("acc-1", "Acc One", Some(cycle1_reset), true)
            .expect("created result expected");
        assert_eq!(created_res.action, "created");
        assert!(created_res.enabled);
        assert_eq!(created_res.fire_at_millis, cycle1_expected_fire);
        let sched_id = WorkflowScheduler::agy_weekly_schedule_id("acc-1");
        let list = scheduler.list(&[], &[]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, sched_id);
        assert_eq!(list[0].task_kind, "agy_activate_account");
        assert_eq!(list[0].schedule_type, "once");
        assert_eq!(list[0].next_fire_at_millis, cycle1_expected_fire);
        assert!(list[0].enabled);
        assert!(list[0].auto_managed);

        // User disables the schedule for the current cycle; refreshing within tolerance preserves disabled state.
        scheduler
            .update(
                &sched_id,
                WorkflowScheduleUpdateRequest {
                    name: None,
                    workflow_id: None,
                    preset_id: None,
                    warmup_kind: None,
                    warmup_account_ids: None,
                    prompt: None,
                    cwd: None,
                    schedule_type: None,
                    time: None,
                    weekdays: None,
                    interval_minutes: None,
                    enabled: Some(false),
                },
                &[],
                &[],
            )
            .unwrap();
        let disabled_cycle_res = scheduler
            .sync_agy_weekly_activation(
                "acc-1",
                "Acc One Renamed",
                Some(cycle1_reset + 5_000),
                true,
            )
            .expect("unchanged result expected");
        assert_eq!(disabled_cycle_res.action, "unchanged");
        assert!(!disabled_cycle_res.enabled);
        let item = scheduler.get(&sched_id).unwrap();
        assert!(!item.enabled);
        assert_eq!(item.agy_account_name, "Acc One Renamed");
        assert_eq!(item.next_fire_at_millis, 0);

        // Next week's reset cycle updates fire_at_millis and re-enables automatically.
        let cycle2_reset = now_ms + 7 * 24 * 3_600_000;
        let cycle2_expected_fire = cycle2_reset + AGY_WEEKLY_ACTIVATE_BUFFER_MS;
        let updated_res = scheduler
            .sync_agy_weekly_activation("acc-1", "Acc One Renamed", Some(cycle2_reset), true)
            .expect("updated result expected");
        assert_eq!(updated_res.action, "updated");
        assert!(updated_res.enabled);
        assert_eq!(updated_res.fire_at_millis, cycle2_expected_fire);
        let item2 = scheduler.get(&sched_id).unwrap();
        assert!(item2.enabled);
        assert_eq!(item2.schedule_params.fire_at_millis, cycle2_expected_fire);
        assert_eq!(item2.next_fire_at_millis, cycle2_expected_fire);

        // Disabling the AGY account disables the auto-managed schedule.
        let account_disabled_res =
            scheduler.sync_agy_weekly_activation("acc-1", "Acc One Renamed", None, false);
        assert!(account_disabled_res.is_none());
        let item3 = scheduler.get(&sched_id).unwrap();
        assert!(!item3.enabled);
        assert_eq!(item3.next_fire_at_millis, 0);

        // Removing the AGY account removes its auto-managed schedule.
        scheduler.remove_agy_weekly_activation("acc-1");
        assert!(scheduler.list(&[], &[]).is_empty());
    }

    #[test]
    fn account_warmup_crud_validation_and_exhaustion_checks() {
        let tmp = unique_temp_dir("webclx-account-warmup-test");
        fs::create_dir_all(&tmp).unwrap();
        let _cleanup = TempCleanup(tmp.clone());
        let state_file = tmp.join(".webclx-terminal-sessions.json");
        let scheduler = WorkflowScheduler::new(&state_file);

        // API warmup requires at least one preset id
        let api_empty_err = scheduler.create(
            WorkflowScheduleRequest {
                name: "API 空预热".to_string(),
                task_kind: "account_warmup".to_string(),
                workflow_id: String::new(),
                preset_id: String::new(),
                warmup_kind: "api".to_string(),
                warmup_account_ids: Vec::new(),
                prompt: String::new(),
                cwd: String::new(),
                schedule_type: "daily".to_string(),
                time: "05:00".to_string(),
                weekdays: Vec::new(),
                interval_minutes: 0,
                enabled: true,
            },
            String::new(),
            String::new(),
        );
        assert!(api_empty_err.is_err());

        // Codex OAuth warmup accepts empty warmup_account_ids (all enabled) and deduplicates ids
        let created = scheduler
            .create(
                WorkflowScheduleRequest {
                    name: "每日 05:00 预热 Codex OAuth".to_string(),
                    task_kind: "account_warmup".to_string(),
                    workflow_id: String::new(),
                    preset_id: String::new(),
                    warmup_kind: "codex_oauth".to_string(),
                    warmup_account_ids: vec![
                        " auth-1 ".to_string(),
                        "auth-2".to_string(),
                        "auth-1".to_string(),
                    ],
                    prompt: String::new(),
                    cwd: String::new(),
                    schedule_type: "daily".to_string(),
                    time: "05:00".to_string(),
                    weekdays: Vec::new(),
                    interval_minutes: 0,
                    enabled: true,
                },
                String::new(),
                "账号1、账号2".to_string(),
            )
            .unwrap();
        assert_eq!(created.task_kind, "account_warmup");
        assert_eq!(created.warmup_kind, "codex_oauth");
        assert_eq!(created.warmup_account_ids, vec!["auth-1", "auth-2"]);
        assert_eq!(created.schedule_desc, "每天 05:00");
        assert_eq!(created.prompt, "回复OK");

        let reloaded = WorkflowScheduler::new(&state_file);
        let list = reloaded.list(&[], &[]);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].task_kind, "account_warmup");
        assert_eq!(list[0].warmup_kind, "codex_oauth");
        assert_eq!(list[0].warmup_account_ids, vec!["auth-1", "auth-2"]);

        // Weekly exhaustion helper semantics (A2 rule)
        assert!(weekly_percentage_is_exhausted(Some(0)));
        assert!(!weekly_percentage_is_exhausted(Some(1)));
        assert!(!weekly_percentage_is_exhausted(None));
        assert!(weekly_fraction_is_exhausted(Some(0.0)));
        assert!(!weekly_fraction_is_exhausted(Some(0.2)));
        assert!(!weekly_fraction_is_exhausted(None));
    }
}
