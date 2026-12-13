// Unified scheduled task management for the settings panel.
// Loaded before app.js; functions run after app.js globals are initialized.

const UNIFIED_TASK_TYPE_LABELS = {
  paste: "粘贴消息",
  command: "执行命令",
  continue: "发送继续",
  "auto-continue": "自动继续",
  "preset-test": "预设 API 测试",
  workflow: "工作流",
  "codex-exec": "Codex 无终端",
  "account-warmup": "账号预热",
  "agy-activate": "AGY 定时激活",
  agent_message: "排队消息",
  message: "排队消息",
};

const UNIFIED_WEEKDAY_LABELS = {
  1: "一",
  2: "二",
  3: "三",
  4: "四",
  5: "五",
  6: "六",
  0: "日",
};
const UNIFIED_WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const UNIFIED_MAX_REPEAT_INTERVAL_MS = 9_007_199_254_740_991;

function formatUnifiedWeekdays(weekdays) {
  if (!Array.isArray(weekdays) || weekdays.length === 0) return "";
  const seen = new Set(
    weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
  );
  return UNIFIED_WEEKDAY_ORDER
    .filter((day) => seen.has(day))
    .map((day) => UNIFIED_WEEKDAY_LABELS[day])
    .join("、");
}

function parseUnifiedTimeHHMM(raw) {
  const match = String(raw || "").trim().match(/^(\d{2}):(\d{2})$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return {
    hour,
    minute,
    formatted: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
  };
}

function computeNextDailyDueAtMs(hour, minute, nowMs = Date.now()) {
  const base = new Date(nowMs);
  for (let offset = 0; offset <= 3; offset += 1) {
    const candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + offset,
      hour,
      minute,
      0,
      0,
    );
    const ms = candidate.getTime();
    if (Number.isFinite(ms) && ms > nowMs) {
      return ms;
    }
  }
  return nowMs + 86_400_000;
}

function computeNextWeeklyDueAtMs(weekdays, hour, minute, nowMs = Date.now()) {
  const selected = new Set(
    (Array.isArray(weekdays) ? weekdays : [])
      .map(Number)
      .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6),
  );
  if (selected.size === 0) return 0;
  const base = new Date(nowMs);
  for (let offset = 0; offset <= 8; offset += 1) {
    const candidate = new Date(
      base.getFullYear(),
      base.getMonth(),
      base.getDate() + offset,
      hour,
      minute,
      0,
      0,
    );
    const ms = candidate.getTime();
    if (selected.has(candidate.getDay()) && Number.isFinite(ms) && ms > nowMs) {
      return ms;
    }
  }
  return 0;
}

function unifiedTaskIsRecurring(task) {
  return Boolean(
    task
      && (Number(task.repeatIntervalMs) > 0
        || task.repeatMode === "daily"
        || task.repeatMode === "weekly"),
  );
}

// The manager is shared by workspace settings and the terminal dialog, but
// workspace-only app.js loads after it on /terminal.
function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

let unifiedTaskState = {
  pasteTasks: [],
  autoContinueTasks: [],
  presetTestTasks: [],
  workflowTasks: [],
  workflows: [],
  terminals: [],
  workdirs: [],
  apiPresets: [],
  claudePresets: [],
  authPresets: [],
  agyPresets: [],
  editTaskId: null,
  editTaskSource: null,
  editTaskType: null,
  requestToken: 0,
  taskView: document.body?.classList.contains("scheduled-tasks-window") ? "current" : "all",
  showDeliveryRecords: false,
  currentSessionId: new URLSearchParams(window.location.search).get("terminal_session") || "",
  currentWorkdir: "",
  currentWorkdirDisplay: "",
  runtimeCompileStatus: null,
  runtimeAgyStatus: null,
  runtimeCompileError: "",
  runtimeAgyError: "",
  runtimeCompileStale: false,
  runtimeAgyStale: false,
};

function unifiedTaskWindowIsCompact() {
  return document.body?.classList.contains("scheduled-tasks-window") || false;
}

function unifiedTaskDialogUsesWorkdir() {
  return Boolean(document.getElementById("terminal-scheduled-tasks-dialog"))
    && !unifiedTaskWindowIsCompact();
}

function unifiedTaskNormalizeDir(value) {
  let text = String(value || "").trim().replace(/\\/g, "/");
  if (!text) return "";
  if (text.length > 1) text = text.replace(/\/+$/, "");
  return text;
}

function unifiedActiveSessionId() {
  const params = new URLSearchParams(window.location.search);
  if (unifiedTaskWindowIsCompact()) {
    return (params.get("terminal_session") || "").trim();
  }
  if (typeof state !== "undefined" && String(state.activeSessionId || "").trim()) {
    return String(state.activeSessionId).trim();
  }
  return (params.get("session") || params.get("terminal_session") || "").trim();
}

function unifiedTerminalById(sessionId) {
  return unifiedTaskState.terminals.find((terminal) => terminal.id === sessionId) || null;
}

function captureUnifiedCurrentWorkdir() {
  const sessionId = unifiedTaskState.currentSessionId;
  let canonical = "";
  let display = "";
  if (typeof state !== "undefined" && Array.isArray(state.sessions)) {
    const active = state.sessions.find((session) => session.id === sessionId);
    if (active) {
      canonical = active.path || "";
      display = active.display_path || active.displayPath || active.path || "";
    }
  }
  const listed = unifiedTerminalById(sessionId);
  if (listed) {
    canonical = canonical || listed.canonicalPath || "";
    display = display || listed.path || "";
  }
  if (!canonical && !display && typeof state !== "undefined") {
    canonical = state.currentPath || "";
  }
  unifiedTaskState.currentWorkdir = canonical;
  unifiedTaskState.currentWorkdirDisplay = display || canonical;
}

function syncUnifiedCurrentSession() {
  const currentSessionId = unifiedActiveSessionId();
  const changed = currentSessionId !== unifiedTaskState.currentSessionId;
  if (changed) unifiedTaskState.currentSessionId = currentSessionId;
  captureUnifiedCurrentWorkdir();
  const currentTerminal = unifiedTerminalById(currentSessionId);
  const currentLabel = document.getElementById("unified-task-current-label");
  if (currentLabel) {
    currentLabel.textContent = currentTerminal
      ? `当前终端：${currentTerminal.name}`
      : currentSessionId
        ? `当前终端：${currentSessionId}`
        : "未指定当前终端";
  }
  return changed;
}

function unifiedTaskDirectoryKeys() {
  const keys = new Set();
  [unifiedTaskState.currentWorkdir, unifiedTaskState.currentWorkdirDisplay].forEach((value) => {
    const normalized = unifiedTaskNormalizeDir(value);
    if (normalized) keys.add(normalized);
  });
  return keys;
}

function unifiedCurrentWorkdirLabel() {
  return unifiedTaskNormalizeDir(unifiedTaskState.currentWorkdirDisplay)
    || unifiedTaskNormalizeDir(unifiedTaskState.currentWorkdir);
}

function syncUnifiedDialogScopeLabel() {
  const label = document.getElementById("unified-task-dialog-scope");
  if (!label || !unifiedTaskDialogUsesWorkdir()) return;
  if (unifiedTaskState.taskView === "all") {
    label.textContent = "正在显示全部目录。";
    return;
  }
  const directory = unifiedCurrentWorkdirLabel();
  label.textContent = directory
    ? `只显示当前目录 ${directory}。点「全部」查看其他目录。`
    : "未识别当前工作目录。点「全部」查看所有定时任务。";
}

function unifiedTaskMatchesCurrentWorkdir(task) {
  // 当前活动终端的定时/排队任务始终在当前视图可见，避免因不同工作区路径被误过滤
  if (typeof state !== "undefined" && state?.activeSessionId && task?.sessionId === state.activeSessionId) {
    return true;
  }
  const keys = unifiedTaskDirectoryKeys();
  if (!keys.size || !task) return false;
  const values = [task.workingDir];
  const listed = unifiedTerminalById(task.sessionId);
  if (listed) values.push(listed.path, listed.canonicalPath);
  if (typeof state !== "undefined" && Array.isArray(state.sessions)) {
    const session = state.sessions.find((item) => item.id === task.sessionId);
    if (session) values.push(session.path, session.display_path, session.displayPath);
  }
  return values.some((value) => keys.has(unifiedTaskNormalizeDir(value)));
}

function unifiedTaskList() {
  return [
    ...unifiedTaskState.pasteTasks,
    ...unifiedTaskState.autoContinueTasks,
    ...unifiedTaskState.presetTestTasks,
    ...unifiedTaskState.workflowTasks,
  ];
}

function unifiedTaskIsDeliveryRecord(task) {
  return task?.source === "server" && Boolean(task.status) && task.status !== "queued";
}

function unifiedTaskSurfaceSeparatesQueue() {
  return Boolean(document.getElementById("terminal-scheduled-tasks-dialog"))
    || document.body?.classList.contains("scheduled-tasks-window");
}

function unifiedScopedTasks() {
  const tasks = unifiedTaskList();
  if (unifiedTaskState.taskView === "all") return tasks;
  if (unifiedTaskWindowIsCompact()) {
    return tasks.filter((task) => task.sessionId === unifiedTaskState.currentSessionId);
  }
  if (unifiedTaskDialogUsesWorkdir()) {
    return tasks.filter((task) => unifiedTaskMatchesCurrentWorkdir(task));
  }
  return tasks;
}

function unifiedVisibleTasks() {
  const tasks = unifiedScopedTasks();
  if (!unifiedTaskSurfaceSeparatesQueue() || unifiedTaskState.showDeliveryRecords) {
    return tasks;
  }
  return tasks.filter((task) => !unifiedTaskIsDeliveryRecord(task));
}

function syncUnifiedDeliveryToggle() {
  const button = document.getElementById("unified-task-delivery-toggle");
  if (!button) return;
  const deliveryCount = unifiedScopedTasks().filter(unifiedTaskIsDeliveryRecord).length;
  const showing = Boolean(unifiedTaskState.showDeliveryRecords);
  button.classList.toggle("active", showing);
  button.setAttribute("aria-pressed", showing ? "true" : "false");
  button.textContent = showing ? "隐藏投递记录" : `投递记录 ${deliveryCount}`;
}

function syncUnifiedTaskViewButtons() {
  document.querySelectorAll("[data-unified-task-view]").forEach((button) => {
    const active = button.dataset.unifiedTaskView === unifiedTaskState.taskView;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", active ? "true" : "false");
  });
}

function setUnifiedTaskView(view) {
  if (!unifiedTaskWindowIsCompact() && !unifiedTaskDialogUsesWorkdir()) return;
  unifiedTaskState.taskView = view === "all" ? "all" : "current";
  syncUnifiedTaskViewButtons();
  syncUnifiedDialogScopeLabel();
  renderUnifiedTaskTable();
  updateUnifiedTaskListStatus();
}

function updateUnifiedTaskListStatus(errors = {}) {
  const { pasteError, acError, presetTestError, workflowError, crontabError } = errors;
  if (syncUnifiedCurrentSession()) renderUnifiedTaskTable();
  syncUnifiedDialogScopeLabel();
  if (pasteError) {
    setUnifiedListStatus(pasteError.message || "读取粘贴任务失败。", "warn");
  } else if (acError) {
    setUnifiedListStatus(acError.message || "读取自动继续任务失败。", "warn");
  } else if (presetTestError) {
    setUnifiedListStatus(presetTestError.message || "读取预设 API 测试任务失败。", "warn");
  } else if (workflowError) {
    setUnifiedListStatus(workflowError.message || "读取工作流定时任务失败。", "warn");
  } else if (crontabError) {
    setUnifiedListStatus(`crontab 读取异常: ${crontabError}`, "warn");
  } else if (unifiedTaskWindowIsCompact() && unifiedTaskState.taskView === "current") {
    const sessionLabel = document.getElementById("unified-task-current-label")?.textContent || "当前终端";
    const scoped = unifiedScopedTasks();
    setUnifiedListStatus(
      unifiedTaskState.currentSessionId
        ? `${sessionLabel}：待发送 ${scoped.filter(unifiedTaskIsPending).length} 个，投递记录 ${scoped.filter(unifiedTaskIsDeliveryRecord).length} 条。`
        : "未识别当前终端，请切换到“全部任务”管理。",
      scoped.length ? "ok" : "muted",
    );
  } else if (unifiedTaskDialogUsesWorkdir() && unifiedTaskState.taskView === "current") {
    const scoped = unifiedScopedTasks();
    const label = unifiedCurrentWorkdirLabel();
    setUnifiedListStatus(
      label
        ? `当前目录 ${label}：待发送 ${scoped.filter(unifiedTaskIsPending).length} 个，投递记录 ${scoped.filter(unifiedTaskIsDeliveryRecord).length} 条。`
        : "未识别当前工作目录。点「全部」查看所有定时任务。",
      scoped.length ? "ok" : "muted",
    );
  } else {
    const scoped = unifiedScopedTasks();
    const pendingCount = scoped.filter(unifiedTaskIsPending).length;
    const deliveryCount = scoped.filter(unifiedTaskIsDeliveryRecord).length;
    setUnifiedListStatus(
      scoped.length
        ? `待发送队列 ${pendingCount} 个，投递记录 ${deliveryCount} 条。投递记录不在发送队列中。`
        : "当前没有定时任务。",
      scoped.length ? "ok" : "muted",
    );
  }
  syncUnifiedDeliveryToggle();
}

function setUnifiedCreateStatus(message, tone) {
  const el = document.getElementById("unified-task-create-status");
  if (!el) return;
  const text = String(message || "");
  el.textContent = text;
  el.dataset.tone = tone || "muted";
  el.hidden = !text;
}

function setUnifiedListStatus(message, tone) {
  const el = document.getElementById("unified-task-list-status");
  if (!el) return;
  el.textContent = message || "";
  el.dataset.tone = tone || "muted";
}

async function loadUnifiedTerminals() {
  try {
    const response = await requestJson("/api/terminal/sessions?all=true");
    const sessions = Array.isArray(response?.sessions) ? response.sessions : [];
    unifiedTaskState.terminals = sessions.map((s) => ({
      id: s.id,
      name: s.name || s.id,
      path: s.display_path || s.path || "",
      canonicalPath: s.path || "",
    }));
    const currentTerminal = unifiedTaskState.terminals.find(
      (terminal) => terminal.id === unifiedTaskState.currentSessionId,
    );
    const currentLabel = document.getElementById("unified-task-current-label");
    if (currentLabel) {
      currentLabel.textContent = currentTerminal
        ? `当前终端：${currentTerminal.name}`
        : unifiedTaskState.currentSessionId
          ? `当前终端：${unifiedTaskState.currentSessionId}`
          : "未指定当前终端";
    }

    // Build unique working directory list from active terminal paths
    const dirSet = new Map();
    unifiedTaskState.terminals.forEach((t) => {
      if (t.path && !dirSet.has(t.path)) {
        dirSet.set(t.path, true);
      }
    });
    unifiedTaskState.workdirs = Array.from(dirSet.keys()).sort();

    populateUnifiedTerminalSelect();
    if (unifiedTaskState.currentSessionId) {
      const terminalSelect = document.getElementById("unified-task-terminal");
      if (terminalSelect) terminalSelect.value = unifiedTaskState.currentSessionId;
    }
    populateUnifiedWorkdirSelect();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "读取终端列表失败。", "warn");
  }
}

async function openScheduledTasksDialog() {
  const dialog = document.getElementById("terminal-scheduled-tasks-dialog");
  if (!dialog) return;
  if (!dialog.open) dialog.showModal();
  unifiedTaskState.currentSessionId = String(
    (typeof state !== "undefined" && state.activeSessionId) || "",
  ).trim();
  unifiedTaskState.taskView = "current";
  unifiedTaskState.showDeliveryRecords = false;
  syncUnifiedTaskViewButtons();
  syncUnifiedDialogScopeLabel();
  captureUnifiedCurrentWorkdir();
  exitUnifiedEditMode();
  hideUnifiedTaskForm();
  await loadUnifiedTerminals();
  captureUnifiedCurrentWorkdir();
  loadUnifiedPresetTargets();
  await loadUnifiedTasks();
}

async function openScheduledTasksDialogWithDraft(draft = {}) {
  await openScheduledTasksDialog();
  exitUnifiedEditMode();
  clearUnifiedTaskForm();

  const typeSelect = document.getElementById("unified-task-type");
  if (typeSelect) {
    typeSelect.value = draft.taskType || "paste";
  }
  const targetMode = document.getElementById("unified-task-target-mode");
  if (targetMode) {
    targetMode.value = "existing";
  }
  const desiredSessionId = String(
    draft.sessionId || unifiedTaskState.currentSessionId || "",
  ).trim();
  const terminalSelect = document.getElementById("unified-task-terminal");
  if (terminalSelect && desiredSessionId) {
    const hasOption = Array.from(terminalSelect.options || []).some(
      (opt) => opt.value === desiredSessionId,
    );
    if (hasOption) {
      terminalSelect.value = desiredSessionId;
    }
  }
  const textEl = document.getElementById("unified-task-text");
  if (textEl) {
    textEl.value = String(draft.text ?? "");
  }
  const sendEnterEl = document.getElementById("unified-task-send-enter");
  if (sendEnterEl) {
    sendEnterEl.checked = draft.sendEnter ?? true;
  }

  updateUnifiedTaskTypeVisibility();
  updateUnifiedTargetModeVisibility();
  updateUnifiedScheduleModeVisibility();
  showUnifiedTaskForm();

  const hasDraftText = Boolean(String(draft.text || "").trim());
  setUnifiedCreateStatus(
    hasDraftText
      ? "已带入粘贴内容，请选择单次或周期发送计划后点击「创建任务」。"
      : "填写任务信息后点击「创建任务」。",
    "muted",
  );
  document.getElementById("unified-task-form-card")?.scrollIntoView({
    behavior: "smooth",
    block: "center",
  });
}

async function loadUnifiedPresetTargets() {
  const [apiResult, claudeResult, authResult, agyResult] = await Promise.allSettled([
    requestJson("/api/auth/api-presets"),
    requestJson("/api/auth/claude-presets"),
    requestJson("/api/auth/presets"),
    requestJson("/api/agy/presets"),
  ]);
  unifiedTaskState.apiPresets = apiResult.status === "fulfilled"
    ? apiResult.value?.presets || []
    : [];
  unifiedTaskState.claudePresets = claudeResult.status === "fulfilled"
    ? claudeResult.value?.presets || []
    : [];
  unifiedTaskState.authPresets = authResult.status === "fulfilled"
    ? (Array.isArray(authResult.value) ? authResult.value : authResult.value?.presets || [])
    : [];
  unifiedTaskState.agyPresets = agyResult.status === "fulfilled"
    ? (Array.isArray(agyResult.value) ? agyResult.value : agyResult.value?.presets || [])
    : [];
  populateUnifiedPresetSelect();
  populateUnifiedCodexPresetSelect();
  populateUnifiedWarmupAccounts();
  if (
    apiResult.status === "rejected"
    || claudeResult.status === "rejected"
    || authResult.status === "rejected"
    || agyResult.status === "rejected"
  ) {
    setUnifiedCreateStatus("部分预设列表读取失败，请刷新后重试。", "warn");
  }
}

function populateUnifiedWorkflowSelect(selectedId = "") {
  const select = document.getElementById("unified-task-workflow-id");
  if (!select) return;
  const workflows = Array.isArray(unifiedTaskState.workflows)
    ? unifiedTaskState.workflows
    : [];
  if (!workflows.length) {
    select.innerHTML = '<option value="">（无可用后台工作流）</option>';
    return;
  }
  select.innerHTML = workflows
    .map(
      (wf) =>
        `<option value="${escapeHtml(wf.id)}">${escapeHtml(wf.label || wf.id)}${wf.summary ? ` (${escapeHtml(wf.summary)})` : ""}</option>`,
    )
    .join("");
  if (selectedId && workflows.some((wf) => wf.id === selectedId)) {
    select.value = selectedId;
  }
}

function populateUnifiedCodexPresetSelect(selectedId = "") {
  const select = document.getElementById("unified-task-codex-preset-id");
  if (!select) return;
  const presets = Array.isArray(unifiedTaskState.apiPresets)
    ? unifiedTaskState.apiPresets.filter((preset) => !preset?.disabled)
    : [];
  if (!presets.length) {
    select.innerHTML = '<option value="">（无可选 API 预设）</option>';
    return;
  }
  select.innerHTML = presets
    .map((preset) => `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.name || preset.id)}</option>`)
    .join("");
  if (selectedId && presets.some((preset) => preset.id === selectedId)) {
    select.value = selectedId;
  }
}

function populateUnifiedPresetSelect(selectedId = "") {
  const select = document.getElementById("unified-task-preset-id");
  const kind = document.getElementById("unified-task-preset-kind")?.value || "api";
  if (!select) return;
  const presets = kind === "claude"
    ? unifiedTaskState.claudePresets
    : unifiedTaskState.apiPresets;
  if (!presets.length) {
    select.innerHTML = '<option value="">（无可选预设）</option>';
    return;
  }
  select.innerHTML = presets
    .map((preset) => `<option value="${escapeHtml(preset.id)}">${escapeHtml(preset.name || preset.id)}</option>`)
    .join("");
  if (selectedId && presets.some((preset) => preset.id === selectedId)) {
    select.value = selectedId;
  }
}

function populateUnifiedTerminalSelect() {
  const select = document.getElementById("unified-task-terminal");
  if (!select) return;
  if (!unifiedTaskState.terminals.length) {
    select.innerHTML = '<option value="">（无可用终端）</option>';
    return;
  }
  select.innerHTML = unifiedTaskState.terminals
    .map(
      (t) =>
        `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)} (${escapeHtml(t.path || "无路径")})</option>`,
    )
    .join("");
}

function populateUnifiedWorkdirSelect() {
  const input = document.getElementById("unified-task-workdir");
  const datalist = document.getElementById("unified-task-workdir-suggestions");
  if (!input) return;
  const currentPath = (typeof state !== "undefined" && state.currentPath) || "";
  // Populate the datalist with known working directories for quick selection
  const dirs = [...unifiedTaskState.workdirs];
  if (currentPath && !dirs.includes(currentPath)) {
    dirs.unshift(currentPath);
  }
  if (datalist) {
    datalist.innerHTML = dirs
      .map((dir) => `<option value="${escapeHtml(dir)}"></option>`)
      .join("");
  }
  // Only set the input value if empty (don't clobber user edits)
  if (!input.value && currentPath) {
    input.value = currentPath;
  }
}

function updateUnifiedTargetModeVisibility() {
  const modeSelect = document.getElementById("unified-task-target-mode");
  const terminalField = document.getElementById("unified-task-terminal-field");
  const workdirField = document.getElementById("unified-task-workdir-field");
  if (!modeSelect) return;
  const isNew = modeSelect.value === "new";
  if (terminalField) terminalField.classList.toggle("hidden", isNew);
  if (workdirField) workdirField.classList.toggle("hidden", !isNew);
}

function unifiedTaskIsPresetTest() {
  return document.getElementById("unified-task-type")?.value === "preset-test";
}

function unifiedTaskIsWorkflow() {
  return document.getElementById("unified-task-type")?.value === "workflow";
}

function unifiedTaskIsCodexExec() {
  return document.getElementById("unified-task-type")?.value === "codex-exec";
}

function unifiedTaskIsAccountWarmup() {
  return document.getElementById("unified-task-type")?.value === "account-warmup";
}

function unifiedWarmupItemsForKind(kind) {
  if (kind === "codex_oauth") {
    return (Array.isArray(unifiedTaskState.authPresets) ? unifiedTaskState.authPresets : [])
      .filter((item) => item && !item.disabled)
      .map((item) => {
        const weekly = Number.isFinite(Number(item?.details?.weekly_percentage))
          ? ` (周:${item.details.weekly_percentage}%)`
          : "";
        return { id: String(item.id || ""), label: `${item.name || item.id}${weekly}` };
      })
      .filter((item) => item.id);
  }
  if (kind === "agy") {
    return (Array.isArray(unifiedTaskState.agyPresets) ? unifiedTaskState.agyPresets : [])
      .filter((item) => item && !item.disabled)
      .map((item) => ({
        id: String(item.id || ""),
        label: String(item.name || item.email || item.id),
      }))
      .filter((item) => item.id);
  }
  return (Array.isArray(unifiedTaskState.apiPresets) ? unifiedTaskState.apiPresets : [])
    .filter((item) => item && !item.disabled)
    .map((item) => ({
      id: String(item.id || ""),
      label: String(item.name || item.id),
    }))
    .filter((item) => item.id);
}

function populateUnifiedWarmupAccounts(selectedIds = null) {
  const kindEl = document.getElementById("unified-task-warmup-kind");
  const scopeEl = document.getElementById("unified-task-warmup-scope");
  const scopeField = document.getElementById("unified-task-warmup-scope-field");
  const accountsField = document.getElementById("unified-task-warmup-accounts-field");
  const box = document.getElementById("unified-task-warmup-accounts-box");
  if (!kindEl || !box) return;
  const kind = kindEl.value || "codex_oauth";
  const isApi = kind === "api";
  if (scopeEl) {
    if (isApi) {
      scopeEl.value = "selected";
    } else if (Array.isArray(selectedIds)) {
      scopeEl.value = selectedIds.length > 0 ? "selected" : "all";
    }
    scopeEl.disabled = isApi;
  }
  if (scopeField && unifiedTaskIsAccountWarmup()) {
    scopeField.classList.toggle("hidden", isApi);
  }
  const scope = isApi ? "selected" : (scopeEl?.value || "all");
  const items = unifiedWarmupItemsForKind(kind);
  let checkedSet;
  if (Array.isArray(selectedIds)) {
    checkedSet = new Set(selectedIds.map(String));
  } else {
    checkedSet = new Set(
      Array.from(box.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value),
    );
  }
  if (!items.length) {
    box.innerHTML = '<span class="meta-text">（当前类型暂无已启用账号/预设）</span>';
  } else {
    box.innerHTML = items
      .map((item) => {
        const checked = checkedSet.has(item.id) ? " checked" : "";
        return `<label class="weekday-chip"><input type="checkbox" value="${escapeHtml(item.id)}"${checked} /><span>${escapeHtml(item.label)}</span></label>`;
      })
      .join("");
  }
  if (accountsField && unifiedTaskIsAccountWarmup()) {
    accountsField.classList.toggle("hidden", !isApi && scope !== "selected");
  }
}

function updateUnifiedTaskTypeVisibility() {
  const presetTest = unifiedTaskIsPresetTest();
  const workflow = unifiedTaskIsWorkflow();
  const codexExec = unifiedTaskIsCodexExec();
  const accountWarmup = unifiedTaskIsAccountWarmup();
  document.querySelectorAll(".unified-terminal-task-field").forEach((field) => {
    field.classList.toggle("hidden", presetTest || workflow || codexExec || accountWarmup);
  });
  document.querySelectorAll(".unified-preset-test-field").forEach((field) => {
    field.classList.toggle("hidden", !presetTest);
  });
  document.querySelectorAll(".unified-workflow-field").forEach((field) => {
    field.classList.toggle("hidden", !workflow);
  });
  document.querySelectorAll(".unified-codex-exec-field").forEach((field) => {
    field.classList.toggle("hidden", !codexExec);
  });
  document.querySelectorAll(".unified-account-warmup-field").forEach((field) => {
    field.classList.toggle("hidden", !accountWarmup);
  });
  if (presetTest) {
    updateUnifiedPresetScheduleVisibility();
    populateUnifiedPresetSelect(document.getElementById("unified-task-preset-id")?.value || "");
  } else if (workflow) {
    updateUnifiedWorkflowScheduleVisibility();
    populateUnifiedWorkflowSelect(document.getElementById("unified-task-workflow-id")?.value || "");
  } else if (codexExec) {
    updateUnifiedCodexScheduleVisibility();
    populateUnifiedCodexPresetSelect(document.getElementById("unified-task-codex-preset-id")?.value || "");
  } else if (accountWarmup) {
    updateUnifiedWarmupScheduleVisibility();
    populateUnifiedWarmupAccounts();
  } else {
    updateUnifiedTargetModeVisibility();
    updateUnifiedScheduleModeVisibility();
  }
}

function getUnifiedSelectedRepeatWeekdays() {
  const boxes = document.querySelectorAll(
    '#unified-task-repeat-weekdays input[type="checkbox"]:checked',
  );
  const selected = new Set(
    Array.from(boxes)
      .map((cb) => Number(cb.value))
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
  );
  return Array.from(selected).sort((a, b) => a - b);
}

function setUnifiedSelectedRepeatWeekdays(weekdays) {
  const selected = new Set(
    (Array.isArray(weekdays) ? weekdays : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
  );
  document
    .querySelectorAll('#unified-task-repeat-weekdays input[type="checkbox"]')
    .forEach((cb) => {
      cb.checked = selected.has(Number(cb.value));
    });
}

function unifiedDelayUnitMeta(unit) {
  switch (unit) {
    case "seconds":
      return { multiplier: 1000, label: "秒" };
    case "hours":
      return { multiplier: 3_600_000, label: "小时" };
    case "days":
      return { multiplier: 86_400_000, label: "天" };
    default:
      return { multiplier: 60_000, label: "分钟" };
  }
}

function parseUnifiedLocalDatetimeInput(raw) {
  const value = String(raw || "").trim();
  if (!value) return Number.NaN;
  const normalized = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)
    ? `${value}:00`
    : value;
  return Date.parse(normalized);
}

function updateUnifiedScheduleSummary() {
  const summaryEl = document.getElementById("unified-task-schedule-summary");
  if (!summaryEl) return;
  const mode = document.getElementById("unified-task-schedule-mode")?.value || "delay";
  const resolved = resolveUnifiedTaskDueAt();
  if (resolved.error) {
    summaryEl.textContent = resolved.error;
    return;
  }
  const nextAt = formatUnifiedTaskDue(resolved.dueAtMs);
  if (mode === "interval") {
    summaryEl.textContent = `周期发送：${resolved.label} · 首次触发 ${nextAt}`;
  } else if (mode === "daily" || mode === "weekly") {
    summaryEl.textContent = `周期发送：${resolved.label} · 下次触发 ${nextAt}`;
  } else {
    summaryEl.textContent = `单次发送：${resolved.label}（${nextAt}）`;
  }
}

function updateUnifiedScheduleModeVisibility() {
  const modeSelect = document.getElementById("unified-task-schedule-mode");
  const delayValue = document.getElementById("unified-task-delay-value");
  const delayUnit = document.getElementById("unified-task-delay-unit");
  const datetime = document.getElementById("unified-task-datetime");
  const repeatTime = document.getElementById("unified-task-repeat-time");
  const intervalStartRow = document.getElementById("unified-task-interval-start-row");
  const repeatWeekdaysRow = document.getElementById("unified-task-repeat-weekdays-row");
  if (!modeSelect) return;

  const mode = modeSelect.value || "delay";
  const isDelayOrInterval = mode === "delay" || mode === "interval";
  const isDatetime = mode === "datetime";
  const isDailyOrWeekly = mode === "daily" || mode === "weekly";

  if (delayValue) delayValue.classList.toggle("hidden", !isDelayOrInterval);
  if (delayUnit) delayUnit.classList.toggle("hidden", !isDelayOrInterval);
  if (datetime) {
    datetime.classList.toggle("hidden", !isDatetime);
    if (isDatetime) {
      datetime.min = formatUnifiedTaskLocalInputValue(Date.now());
      if (!datetime.value) {
        datetime.value = formatUnifiedTaskLocalInputValue(Date.now() + 5 * 60_000);
      }
    }
  }
  if (repeatTime) {
    repeatTime.classList.toggle("hidden", !isDailyOrWeekly);
    if (isDailyOrWeekly && !repeatTime.value) {
      repeatTime.value = "09:00";
    }
  }
  if (intervalStartRow) {
    intervalStartRow.classList.toggle("hidden", mode !== "interval");
  }
  if (repeatWeekdaysRow) {
    repeatWeekdaysRow.classList.toggle("hidden", mode !== "weekly");
    if (mode === "weekly") {
      const allBoxes = document.querySelectorAll(
        '#unified-task-repeat-weekdays input[type="checkbox"]',
      );
      if (allBoxes.length > 0 && getUnifiedSelectedRepeatWeekdays().length === 0) {
        setUnifiedSelectedRepeatWeekdays([new Date().getDay()]);
      }
    }
  }

  document.querySelectorAll("[data-unified-schedule-mode]").forEach((button) => {
    const active = button.dataset.unifiedScheduleMode === mode;
    button.classList?.toggle("active", active);
    button.setAttribute?.("aria-pressed", active ? "true" : "false");
  });

  updateUnifiedScheduleSummary();
}

function updateUnifiedPresetScheduleVisibility() {
  if (!unifiedTaskIsPresetTest()) return;
  const scheduleType =
    document.getElementById("unified-task-preset-schedule-type")?.value || "daily";
  document
    .getElementById("unified-task-preset-time-field")
    ?.classList.toggle("hidden", scheduleType === "interval");
  document
    .getElementById("unified-task-preset-weekday-field")
    ?.classList.toggle("hidden", scheduleType !== "weekly");
  document
    .getElementById("unified-task-preset-interval-field")
    ?.classList.toggle("hidden", scheduleType !== "interval");
}

function updateUnifiedWorkflowScheduleVisibility() {
  if (!unifiedTaskIsWorkflow()) return;
  const scheduleType =
    document.getElementById("unified-task-workflow-schedule-type")?.value || "daily";
  document
    .getElementById("unified-task-workflow-time-field")
    ?.classList.toggle("hidden", scheduleType === "interval");
  document
    .getElementById("unified-task-workflow-weekday-field")
    ?.classList.toggle("hidden", scheduleType !== "weekly");
  document
    .getElementById("unified-task-workflow-interval-field")
    ?.classList.toggle("hidden", scheduleType !== "interval");
}

function updateUnifiedCodexScheduleVisibility() {
  if (!unifiedTaskIsCodexExec()) return;
  const scheduleType =
    document.getElementById("unified-task-codex-schedule-type")?.value || "daily";
  document
    .getElementById("unified-task-codex-time-field")
    ?.classList.toggle("hidden", scheduleType === "interval");
  document
    .getElementById("unified-task-codex-weekday-field")
    ?.classList.toggle("hidden", scheduleType !== "weekly");
  document
    .getElementById("unified-task-codex-interval-field")
    ?.classList.toggle("hidden", scheduleType !== "interval");
}

function updateUnifiedWarmupScheduleVisibility() {
  if (!unifiedTaskIsAccountWarmup()) return;
  const scheduleType =
    document.getElementById("unified-task-warmup-schedule-type")?.value || "daily";
  document
    .getElementById("unified-task-warmup-time-field")
    ?.classList.toggle("hidden", scheduleType === "interval");
  document
    .getElementById("unified-task-warmup-weekday-field")
    ?.classList.toggle("hidden", scheduleType !== "weekly");
  document
    .getElementById("unified-task-warmup-interval-field")
    ?.classList.toggle("hidden", scheduleType !== "interval");
}

function setUnifiedTaskButtonBusy(button, isBusy, busyLabel = "") {
  if (!button) {
    return;
  }
  if (!button.dataset.defaultLabel) {
    button.dataset.defaultLabel = button.textContent;
  }
  button.disabled = isBusy;
  button.textContent = isBusy && busyLabel ? busyLabel : button.dataset.defaultLabel;
}

function resolveUnifiedTaskDueAt() {
  const mode = document.getElementById("unified-task-schedule-mode")?.value || "delay";
  const now = Date.now();
  if (mode === "datetime") {
    const datetimeEl = document.getElementById("unified-task-datetime");
    if (!datetimeEl?.value) {
      return { error: "请选择一个发送时间。" };
    }
    const dueAtMs = parseUnifiedLocalDatetimeInput(datetimeEl.value);
    if (!Number.isFinite(dueAtMs)) {
      return { error: "时间格式无效。" };
    }
    if (dueAtMs <= now) {
      return { error: "指定时间必须晚于当前时间。" };
    }
    return {
      dueAtMs,
      label: new Date(dueAtMs).toLocaleString(),
      repeatMode: "",
      repeatIntervalMs: 0,
      repeatTime: "",
      repeatWeekdays: [],
    };
  }
  if (mode === "daily") {
    const repeatTimeEl = document.getElementById("unified-task-repeat-time");
    const parsedTime = parseUnifiedTimeHHMM(repeatTimeEl?.value || "");
    if (!parsedTime) {
      return { error: "请选择有效的每天执行时间（HH:MM）。" };
    }
    const dueAtMs = computeNextDailyDueAtMs(parsedTime.hour, parsedTime.minute, now);
    return {
      dueAtMs,
      label: `每天 ${parsedTime.formatted}`,
      repeatMode: "daily",
      repeatIntervalMs: 86_400_000,
      repeatTime: parsedTime.formatted,
      repeatWeekdays: [],
    };
  }
  if (mode === "weekly") {
    const repeatTimeEl = document.getElementById("unified-task-repeat-time");
    const parsedTime = parseUnifiedTimeHHMM(repeatTimeEl?.value || "");
    if (!parsedTime) {
      return { error: "请选择有效的每周执行时间（HH:MM）。" };
    }
    const weekdays = getUnifiedSelectedRepeatWeekdays();
    if (weekdays.length === 0) {
      return { error: "每周定时请至少选择一个星期。" };
    }
    const dueAtMs = computeNextWeeklyDueAtMs(weekdays, parsedTime.hour, parsedTime.minute, now);
    if (!Number.isFinite(dueAtMs) || dueAtMs <= now) {
      return { error: "无法计算每周下次执行时间。" };
    }
    const dayText = formatUnifiedWeekdays(weekdays);
    return {
      dueAtMs,
      label: `每周${dayText} ${parsedTime.formatted}`,
      repeatMode: "weekly",
      repeatIntervalMs: weekdays.length === 1 ? 7 * 86_400_000 : 0,
      repeatTime: parsedTime.formatted,
      repeatWeekdays: weekdays,
    };
  }

  const delayValueEl = document.getElementById("unified-task-delay-value");
  const delayUnitEl = document.getElementById("unified-task-delay-unit");
  const rawDelay = Number.parseFloat(delayValueEl?.value || "");
  if (!Number.isFinite(rawDelay) || rawDelay <= 0) {
    return { error: "请输入有效的延迟数值。" };
  }
  const unit = delayUnitEl?.value || "minutes";
  const { multiplier, label: unitLabel } = unifiedDelayUnitMeta(unit);
  const amountMs = Math.round(rawDelay * multiplier);
  if (mode === "interval") {
    if (
      !Number.isSafeInteger(amountMs)
      || amountMs < 1000
      || amountMs > UNIFIED_MAX_REPEAT_INTERVAL_MS
    ) {
      return { error: "循环间隔必须是至少 1 秒的安全毫秒数。" };
    }
    const intervalStartEl = document.getElementById("unified-task-interval-start");
    let dueAtMs = now + amountMs;
    if (intervalStartEl?.value) {
      const explicitStart = parseUnifiedLocalDatetimeInput(intervalStartEl.value);
      if (!Number.isFinite(explicitStart)) {
        return { error: "首次触发时间格式无效。" };
      }
      if (explicitStart <= now) {
        return { error: "首次触发时间必须晚于当前时间。" };
      }
      dueAtMs = explicitStart;
    }
    if (!Number.isSafeInteger(dueAtMs)) {
      return { error: "循环间隔过大。" };
    }
    return {
      dueAtMs,
      label: `每隔 ${rawDelay} ${unitLabel}`,
      repeatMode: "interval",
      repeatIntervalMs: amountMs,
      repeatTime: "",
      repeatWeekdays: [],
    };
  }
  if (!Number.isSafeInteger(amountMs) || amountMs <= 0 || !Number.isSafeInteger(now + amountMs)) {
    return { error: "延迟时间过大。" };
  }
  const dueAtMs = now + amountMs;
  const label = `${rawDelay} ${unitLabel}后`;
  return {
    dueAtMs,
    label,
    repeatMode: "",
    repeatIntervalMs: 0,
    repeatTime: "",
    repeatWeekdays: [],
  };
}

function buildUnifiedPresetTestPayload() {
  const name = document.getElementById("unified-task-preset-name")?.value.trim() || "";
  const presetKind = document.getElementById("unified-task-preset-kind")?.value || "api";
  const presetId = document.getElementById("unified-task-preset-id")?.value || "";
  const scheduleType =
    document.getElementById("unified-task-preset-schedule-type")?.value || "daily";
  if (!name) return { error: "请输入任务名称。" };
  if (!presetId) return { error: "请选择要测试的预设。" };
  const payload = {
    name,
    preset_kind: presetKind,
    preset_id: presetId,
    schedule_type: scheduleType,
    enabled: document.getElementById("unified-task-preset-enabled")?.checked ?? true,
  };
  if (scheduleType === "daily" || scheduleType === "weekly") {
    payload.time = document.getElementById("unified-task-preset-time")?.value || "";
    if (!payload.time) return { error: "请选择执行时间。" };
  }
  if (scheduleType === "weekly") {
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-preset-weekdays input[type=checkbox]:checked",
    );
    payload.weekdays = Array.from(weekdayBoxes)
      .map((cb) => Number(cb.value))
      .filter((n) => Number.isFinite(n));
    if (payload.weekdays.length === 0) {
      return { error: "每周模式至少选择一个星期。" };
    }
  }
  if (scheduleType === "interval") {
    payload.interval_minutes = Number(
      document.getElementById("unified-task-preset-interval")?.value || 0,
    );
    if (!Number.isFinite(payload.interval_minutes) || payload.interval_minutes <= 0) {
      return { error: "间隔分钟数必须大于 0。" };
    }
  }
  return { payload };
}

async function createUnifiedPresetTestTask(createBtn) {
  const built = buildUnifiedPresetTestPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  setUnifiedTaskButtonBusy(createBtn, true, "创建中...");
  setUnifiedCreateStatus("正在创建预设 API 循环测试任务...", "info");
  try {
    await requestJson("/api/auth/preset-test-schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已创建预设 API 循环测试任务。", "ok");
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "创建预设 API 测试任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(createBtn, false);
  }
}

function buildUnifiedWorkflowPayload() {
  const name = document.getElementById("unified-task-workflow-name")?.value.trim() || "";
  const workflowId = document.getElementById("unified-task-workflow-id")?.value || "";
  const scheduleType =
    document.getElementById("unified-task-workflow-schedule-type")?.value || "daily";
  if (!name) return { error: "请输入任务名称。" };
  if (!workflowId) return { error: "请选择要执行的工作流。" };
  const payload = {
    name,
    workflow_id: workflowId,
    schedule_type: scheduleType,
    enabled: document.getElementById("unified-task-workflow-enabled")?.checked ?? true,
  };
  if (scheduleType === "daily" || scheduleType === "weekly") {
    payload.time = document.getElementById("unified-task-workflow-time")?.value || "";
    if (!payload.time) return { error: "请选择执行时间。" };
  }
  if (scheduleType === "weekly") {
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-workflow-weekdays input[type=checkbox]:checked",
    );
    payload.weekdays = Array.from(weekdayBoxes)
      .map((cb) => Number(cb.value))
      .filter((n) => Number.isFinite(n));
    if (payload.weekdays.length === 0) {
      return { error: "每周模式至少选择一个星期。" };
    }
  }
  if (scheduleType === "interval") {
    payload.interval_minutes = Number(
      document.getElementById("unified-task-workflow-interval")?.value || 0,
    );
    if (!Number.isFinite(payload.interval_minutes) || payload.interval_minutes <= 0) {
      return { error: "间隔分钟数必须大于 0。" };
    }
  }
  return { payload };
}

async function createUnifiedWorkflowTask(createBtn) {
  const built = buildUnifiedWorkflowPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  setUnifiedTaskButtonBusy(createBtn, true, "创建中...");
  setUnifiedCreateStatus("正在创建工作流定时任务...", "info");
  try {
    await requestJson("/api/workflow-schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已创建工作流定时任务。", "ok");
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "创建工作流定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(createBtn, false);
  }
}

function buildUnifiedCodexExecPayload() {
  const name = document.getElementById("unified-task-codex-name")?.value.trim() || "";
  const presetId = document.getElementById("unified-task-codex-preset-id")?.value || "";
  const prompt = document.getElementById("unified-task-codex-prompt")?.value.trim() || "回复OK";
  const scheduleType =
    document.getElementById("unified-task-codex-schedule-type")?.value || "daily";
  if (!name) return { error: "请输入任务名称。" };
  if (!presetId) return { error: "请选择目标 API 预设。" };
  const payload = {
    name,
    task_kind: "codex_exec",
    preset_id: presetId,
    prompt,
    schedule_type: scheduleType,
    enabled: document.getElementById("unified-task-codex-enabled")?.checked ?? true,
  };
  if (scheduleType === "daily" || scheduleType === "weekly") {
    payload.time = document.getElementById("unified-task-codex-time")?.value || "";
    if (!payload.time) return { error: "请选择执行时间。" };
  }
  if (scheduleType === "weekly") {
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-codex-weekdays input[type=checkbox]:checked",
    );
    payload.weekdays = Array.from(weekdayBoxes)
      .map((cb) => Number(cb.value))
      .filter((n) => Number.isFinite(n));
    if (payload.weekdays.length === 0) {
      return { error: "每周模式至少选择一个星期。" };
    }
  }
  if (scheduleType === "interval") {
    payload.interval_minutes = Number(
      document.getElementById("unified-task-codex-interval")?.value || 0,
    );
    if (!Number.isFinite(payload.interval_minutes) || payload.interval_minutes <= 0) {
      return { error: "间隔分钟数必须大于 0。" };
    }
  }
  return { payload };
}

async function createUnifiedCodexExecTask(createBtn) {
  const built = buildUnifiedCodexExecPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  setUnifiedTaskButtonBusy(createBtn, true, "创建中...");
  setUnifiedCreateStatus("正在创建 Codex 无终端定时任务...", "info");
  try {
    await requestJson("/api/workflow-schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已创建 Codex 无终端定时任务。", "ok");
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "创建 Codex 无终端定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(createBtn, false);
  }
}

function buildUnifiedAccountWarmupPayload() {
  const name = document.getElementById("unified-task-warmup-name")?.value.trim() || "";
  const warmupKind = document.getElementById("unified-task-warmup-kind")?.value || "codex_oauth";
  const scope = warmupKind === "api"
    ? "selected"
    : (document.getElementById("unified-task-warmup-scope")?.value || "all");
  const prompt = document.getElementById("unified-task-warmup-prompt")?.value.trim() || "回复OK";
  const scheduleType =
    document.getElementById("unified-task-warmup-schedule-type")?.value || "daily";
  if (!name) return { error: "请输入任务名称。" };
  const selectedIds = Array.from(
    document.querySelectorAll("#unified-task-warmup-accounts-box input[type=checkbox]:checked"),
  ).map((cb) => cb.value).filter(Boolean);
  if ((scope === "selected" || warmupKind === "api") && selectedIds.length === 0) {
    return { error: warmupKind === "api" ? "请至少选择一个 API 预设。" : "请至少选择一个目标账号。" };
  }
  const payload = {
    name,
    task_kind: "account_warmup",
    warmup_kind: warmupKind,
    warmup_account_ids: scope === "all" && warmupKind !== "api" ? [] : selectedIds,
    prompt,
    schedule_type: scheduleType,
    enabled: document.getElementById("unified-task-warmup-enabled")?.checked ?? true,
  };
  if (scheduleType === "daily" || scheduleType === "weekly") {
    payload.time = document.getElementById("unified-task-warmup-time")?.value || "";
    if (!payload.time) return { error: "请选择执行时间。" };
  }
  if (scheduleType === "weekly") {
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-warmup-weekdays input[type=checkbox]:checked",
    );
    payload.weekdays = Array.from(weekdayBoxes)
      .map((cb) => Number(cb.value))
      .filter((n) => Number.isFinite(n));
    if (payload.weekdays.length === 0) {
      return { error: "每周模式至少选择一个星期。" };
    }
  }
  if (scheduleType === "interval") {
    payload.interval_minutes = Number(
      document.getElementById("unified-task-warmup-interval")?.value || 0,
    );
    if (!Number.isFinite(payload.interval_minutes) || payload.interval_minutes <= 0) {
      return { error: "间隔分钟数必须大于 0。" };
    }
  }
  return { payload };
}

async function createUnifiedAccountWarmupTask(createBtn) {
  const built = buildUnifiedAccountWarmupPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  setUnifiedTaskButtonBusy(createBtn, true, "创建中...");
  setUnifiedCreateStatus("正在创建账号定时预热任务...", "info");
  try {
    await requestJson("/api/workflow-schedules", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已创建账号定时预热任务。", "ok");
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "创建账号定时预热任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(createBtn, false);
  }
}

async function createUnifiedTask() {
  // When editing an existing task, save changes instead of creating a new one.
  if (unifiedTaskState.editTaskId) {
    return updateUnifiedTask();
  }
  const typeSelect = document.getElementById("unified-task-type");
  const modeSelect = document.getElementById("unified-task-target-mode");
  const textEl = document.getElementById("unified-task-text");
  const sendEnterEl = document.getElementById("unified-task-send-enter");
  const createBtn = document.getElementById("unified-task-create-btn");

  const taskType = typeSelect?.value || "paste";
  const targetMode = modeSelect?.value || "existing";
  const text = textEl?.value || "";
  const sendEnter = sendEnterEl?.checked ?? true;

  if (taskType === "preset-test") {
    return createUnifiedPresetTestTask(createBtn);
  }
  if (taskType === "workflow") {
    return createUnifiedWorkflowTask(createBtn);
  }
  if (taskType === "codex-exec") {
    return createUnifiedCodexExecTask(createBtn);
  }
  if (taskType === "account-warmup") {
    return createUnifiedAccountWarmupTask(createBtn);
  }

  if (!text.trim()) {
    setUnifiedCreateStatus("请输入要发送的消息内容。", "warn");
    textEl?.focus();
    return;
  }

  const resolved = resolveUnifiedTaskDueAt();
  if (resolved.error) {
    setUnifiedCreateStatus(resolved.error, "warn");
    return;
  }

  const body = {
    text,
    due_at: resolved.dueAtMs,
    label: resolved.label,
    send_enter: sendEnter,
    task_type: taskType,
    terminal_mode: targetMode,
    repeat_interval_millis: resolved.repeatIntervalMs,
    repeat_mode: resolved.repeatMode,
    repeat_time: resolved.repeatTime,
    repeat_weekdays: resolved.repeatWeekdays,
  };

  if (targetMode === "new") {
    const workdirInput = document.getElementById("unified-task-workdir");
    body.working_dir = workdirInput?.value || "";
    if (!body.working_dir) {
      setUnifiedCreateStatus("新建终端模式下必须指定工作目录。", "warn");
      return;
    }
    body.session_id = "";
  } else {
    const terminalSelect = document.getElementById("unified-task-terminal");
    body.session_id = terminalSelect?.value || "";
    if (!body.session_id) {
      setUnifiedCreateStatus("请选择目标终端。", "warn");
      return;
    }
  }

  setUnifiedTaskButtonBusy(createBtn, true, "创建中...");
  setUnifiedCreateStatus("正在创建定时任务...", "info");
  try {
    const response = await requestJson("/api/terminal/scheduled-inputs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const serverTask = response?.task;
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    if (
      resolved.repeatMode === "weekly"
      && Array.isArray(resolved.repeatWeekdays)
      && resolved.repeatWeekdays.length > 1
      && serverTask?.repeat_mode !== "weekly"
    ) {
      setUnifiedCreateStatus(
        "任务已创建为首次触发，但运行中的服务端尚未重启到新版，多星期周期重复需重启 webClx 后生效。",
        "warn",
      );
    } else {
      setUnifiedCreateStatus(`已创建定时任务：${resolved.label}`, "ok");
    }
    await loadUnifiedTasks();
    if (typeof refreshTerminalPasteScheduledTasks === "function") {
      await refreshTerminalPasteScheduledTasks();
    }
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "创建定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(createBtn, false);
  }
}

async function loadUnifiedTasks() {
  const requestToken = ++unifiedTaskState.requestToken;
  setUnifiedListStatus("正在读取定时任务...", "muted");

  const agyStatusFetcher = () => requestJson("/api/agy/tasks/status");
  const agyStatusPromise = typeof globalThis?.WebClxAgyTaskStatus?.fetch === "function"
    ? globalThis.WebClxAgyTaskStatus.fetch({ fetcher: agyStatusFetcher, force: false, ttlMs: 1500 })
    : agyStatusFetcher();

  const [pasteResult, autoContinueResult, presetTestResult, workflowResult, compileResult, agyResult] = await Promise.allSettled([
    requestJson("/api/terminal/scheduled-inputs"),
    requestJson("/api/terminal/auto-continue-tasks"),
    requestJson("/api/auth/preset-test-schedules"),
    requestJson("/api/workflow-schedules"),
    requestJson("/api/build/compile/status?include_history=false"),
    agyStatusPromise,
  ]);

  if (requestToken !== unifiedTaskState.requestToken) return;

  unifiedTaskState.pasteTasks = pasteResult.status === "fulfilled"
    ? deduplicateUnifiedTasks(
      (pasteResult.value?.tasks || []).map(normalizeUnifiedPasteTask).filter(Boolean),
    )
    : [];
  unifiedTaskState.autoContinueTasks = autoContinueResult.status === "fulfilled"
    ? deduplicateUnifiedTasks(
      (autoContinueResult.value?.auto_continue_tasks || [])
        .map(normalizeUnifiedAutoContinueTask)
        .filter(Boolean),
    )
    : [];
  unifiedTaskState.presetTestTasks = presetTestResult.status === "fulfilled"
    ? deduplicateUnifiedTasks(
      (presetTestResult.value?.schedules || []).map(normalizeUnifiedPresetTestTask).filter(Boolean),
    )
    : [];
  unifiedTaskState.workflows = workflowResult.status === "fulfilled"
    ? Array.isArray(workflowResult.value?.workflows) ? workflowResult.value.workflows : []
    : [];
  unifiedTaskState.workflowTasks = workflowResult.status === "fulfilled"
    ? deduplicateUnifiedTasks(
      (workflowResult.value?.schedules || []).map(normalizeUnifiedWorkflowTask).filter(Boolean),
    )
    : [];
  if (compileResult.status === "fulfilled") {
    unifiedTaskState.runtimeCompileStatus = compileResult.value || null;
    unifiedTaskState.runtimeCompileError = "";
    unifiedTaskState.runtimeCompileStale = false;
  } else {
    unifiedTaskState.runtimeCompileStale = Boolean(unifiedTaskState.runtimeCompileStatus);
    unifiedTaskState.runtimeCompileError = String(
      compileResult.reason?.message || compileResult.reason || "编译队列状态读取失败",
    );
  }

  if (agyResult.status === "fulfilled" && agyResult.value?.ok !== false) {
    unifiedTaskState.runtimeAgyStatus = agyResult.value || null;
    unifiedTaskState.runtimeAgyError = "";
    unifiedTaskState.runtimeAgyStale = false;
  } else {
    unifiedTaskState.runtimeAgyStale = Boolean(unifiedTaskState.runtimeAgyStatus);
    unifiedTaskState.runtimeAgyError = String(
      (agyResult.status === "rejected"
        ? (agyResult.reason?.message || agyResult.reason)
        : agyResult.value?.error) || "AGY 任务态读取失败",
    );
  }
  populateUnifiedWorkflowSelect(document.getElementById("unified-task-workflow-id")?.value || "");

  syncUnifiedCurrentSession();
  renderUnifiedRuntimeSummary();
  renderUnifiedTaskTable();

  const pasteError = pasteResult.status === "rejected" ? pasteResult.reason : null;
  const acError = autoContinueResult.status === "rejected" ? autoContinueResult.reason : null;
  const presetTestError = presetTestResult.status === "rejected" ? presetTestResult.reason : null;
  const workflowError = workflowResult.status === "rejected" ? workflowResult.reason : null;
  const crontabError = autoContinueResult.status === "fulfilled"
    ? autoContinueResult.value?.crontab_error
    : null;

  if (pasteError) {
    setUnifiedListStatus(pasteError.message || "读取粘贴任务失败。", "warn");
  } else if (acError) {
    setUnifiedListStatus(acError.message || "读取自动继续任务失败。", "warn");
  } else if (presetTestError) {
    setUnifiedListStatus(presetTestError.message || "读取预设 API 测试任务失败。", "warn");
  } else if (workflowError) {
    setUnifiedListStatus(workflowError.message || "读取工作流定时任务失败。", "warn");
  } else if (crontabError) {
    setUnifiedListStatus(`crontab 读取异常: ${crontabError}`, "warn");
  }
  updateUnifiedTaskListStatus({ pasteError, acError, presetTestError, workflowError, crontabError });

  // Also render auto-continue history for the history card
  if (autoContinueResult.status === "fulfilled") {
    const expired = autoContinueResult.value?.expired_tasks || [];
    if (typeof renderAutoContinueHistory === "function") {
      renderAutoContinueHistory(expired);
    }
  }
}

function unifiedTaskIsPending(task) {
  return task.source !== "server" || !task.status || task.status === "queued";
}

function unifiedDeliveryStatus(task) {
  const rawStatus = typeof task === "string" ? task : String(task?.status || "").trim().toLowerCase();
  return ({
    queued: "等待发送",
    pending: "等待发送",
    scheduled: "等待发送",
    dispatching: "正在发送",
    sending: "正在发送",
    pending_confirmation: "已提交，待确认接收（请勿重复发送）",
    submitted_pending_confirmation: "已提交，待确认接收（请勿重复发送）",
    in_flight: "已提交，待确认接收（请勿重复发送）",
    confirmed: "已确认接收",
    submitted_unverifiable: "已提交，暂无法核验（请勿盲目重发）",
    written: "已提交，暂无法核验（请勿盲目重发）",
    unverified: "已提交，暂无法核验（请勿盲目重发）",
    unknown: "结果未知，暂无法核验（请勿盲目重发）",
    failed: "发送失败",
  })[rawStatus] || (typeof task === "object" ? task?.status : rawStatus) || "等待发送";
}

function hasDiagnosticNumber(value) {
  return value !== undefined && value !== null && value !== "" && Number.isFinite(Number(value));
}

function defaultDiagnosticWriteStatus(status) {
  if (status === "queued" || status === "pending" || status === "scheduled") return "等待写入";
  if (status === "dispatching" || status === "sending") return "进行中";
  if (status === "unknown") return "不确定";
  if (status === "failed") return "失败";
  if (
    status === "confirmed"
    || status === "pending_confirmation"
    || status === "submitted_pending_confirmation"
    || status === "in_flight"
    || status === "submitted_unverifiable"
    || status === "written"
    || status === "unverified"
  ) {
    return "成功";
  }
  return "未知";
}

function defaultDiagnosticNativeReceipt(status) {
  if (status === "queued" || status === "pending" || status === "scheduled") return "待发送";
  if (status === "dispatching" || status === "sending") return "等待确认";
  if (status === "confirmed") return "已确认";
  if (status === "pending_confirmation" || status === "submitted_pending_confirmation" || status === "in_flight") {
    return "等待生成";
  }
  if (status === "submitted_unverifiable" || status === "written" || status === "unverified") {
    return "暂无原生记录";
  }
  if (status === "failed") return "未确认";
  return "未知";
}

function renderDeliveryDiagnosticsHtml(task) {
  if (!task || typeof task !== "object") return "";
  const status = String(task.status || "").trim().toLowerCase();
  const hasMeta = Boolean(
    task.deliveryId
      || task.agent
      || task.writeStatus
      || task.nativeReceipt
      || hasDiagnosticNumber(task.sendElapsedMs)
      || hasDiagnosticNumber(task.confirmElapsedMs)
      || hasDiagnosticNumber(task.duplicateCount)
      || (status && status !== "queued" && status !== "pending" && status !== "scheduled"),
  );
  if (!hasMeta) return "";
  const msgId = String(task.deliveryId || task.taskId || task.id || "-");
  const target = String(task.terminalName || task.sessionId || "-");
  const agent = String(task.agent || task.activityAgent || "-");
  const writeText = String(task.writeStatus || defaultDiagnosticWriteStatus(status));
  const receiptText = String(task.nativeReceipt || defaultDiagnosticNativeReceipt(status));
  const sendMs = hasDiagnosticNumber(task.sendElapsedMs) ? `${Math.round(Number(task.sendElapsedMs))} ms` : "-";
  const confirmMs = hasDiagnosticNumber(task.confirmElapsedMs) ? `${Math.round(Number(task.confirmElapsedMs))} ms` : "-";
  const dupCount = hasDiagnosticNumber(task.duplicateCount) ? String(Number(task.duplicateCount)) : "未统计";
  const rows = [
    ["消息编号", msgId],
    ["目标终端", target],
    ["智能体", agent],
    ["终端写入", writeText],
    ["原生记录", receiptText],
    ["发送耗时", sendMs],
    ["确认耗时", confirmMs],
    ["重复记录", dupCount],
  ];
  return `<details class="delivery-diagnostics-details"><summary>投递诊断详情</summary><dl class="delivery-diagnostics-grid">${rows
    .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd class="mono-text">${escapeHtml(v)}</dd>`)
    .join("")}</dl></details>`;
}

function normalizeUnifiedPasteTask(task) {
  if (!task) return null;
  const taskId = String(task.taskId || task.id || "").trim();
  const dueAt = Number(task.dueAt ?? task.due_at ?? task.due_at_millis);
  if (!taskId || !Number.isFinite(dueAt)) return null;
  const rawRepeatMode = String(task.repeat_mode ?? task.repeatMode ?? "").trim().toLowerCase();
  const repeatIntervalMs = Number(task.repeat_interval_millis || 0);
  const repeatTime = String(task.repeat_time ?? task.repeatTime ?? "").trim();
  const rawWeekdays = task.repeat_weekdays ?? task.repeatWeekdays;
  const repeatWeekdays = Array.isArray(rawWeekdays)
    ? rawWeekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    : [];
  const repeatMode = rawRepeatMode
    || (Number.isSafeInteger(repeatIntervalMs) && repeatIntervalMs > 0 ? "interval" : "");
  let schedule = "";
  if (repeatMode === "daily" && repeatTime) {
    schedule = `每天 ${repeatTime}`;
  } else if (repeatMode === "weekly" && repeatTime) {
    const dayText = formatUnifiedWeekdays(repeatWeekdays);
    schedule = `${dayText ? `每周${dayText}` : "每周"} ${repeatTime}`;
  } else if (Number.isSafeInteger(repeatIntervalMs) && repeatIntervalMs > 0) {
    schedule = `每隔 ${formatUnifiedRepeatInterval(repeatIntervalMs)}`;
  }
  return {
    taskId,
    source: "server",
    type: task.task_type || "paste",
    status: String(task.status || ""),
    lastError: String(task.last_error || ""),
    sessionId: String(task.sessionId || task.session_id || ""),
    terminalName: String(task.terminalName || task.terminal_name || ""),
    dueAt,
    preview: String(task.preview || ""),
    text: String(task.text || task.preview || ""),
    sendEnter: task.send_enter ?? true,
    workingDir: String(task.working_dir || task.workingDir || ""),
    label: String(task.label || ""),
    repeatMode,
    repeatIntervalMs: Number.isSafeInteger(repeatIntervalMs) && repeatIntervalMs > 0
      ? repeatIntervalMs
      : 0,
    repeatTime,
    repeatWeekdays,
    parentTaskId: String(task.parent_task_id || ""),
    deliveryId: String(task.delivery_id || task.deliveryId || ""),
    agent: String(task.agent || task.activity_agent || ""),
    writeStatus: String(task.write_status || task.writeStatus || ""),
    nativeReceipt: String(task.native_receipt || task.nativeReceipt || ""),
    sendElapsedMs: task.send_elapsed_ms ?? task.sendElapsedMs,
    confirmElapsedMs: task.confirm_elapsed_ms ?? task.confirmElapsedMs,
    duplicateCount: task.duplicate_count ?? task.duplicateCount,
    schedule,
    editable: !task.status || task.status === "queued",
  };
}

function normalizeUnifiedAutoContinueTask(task) {
  if (!task) return null;
  const sessionId = String(task.session_id || "").trim();
  const webclxName = task.webclx_terminal_name || task.session_name || "";
  const dueEpoch = Number(task.due_epoch || 0);
  const dueAt = dueEpoch > 0 ? dueEpoch * 1000 : 0;
  return {
    taskId: String(task.marker || sessionId),
    source: "crontab",
    type: "auto-continue",
    sessionId,
    terminalName: webclxName || (sessionId ? `未找到 (${sessionId})` : "未找到"),
    dueAt,
    preview: String(task.command || task.signature || ""),
    sendEnter: false,
    workingDir: "",
    label: String(task.task_label || task.schedule || ""),
    schedule: String(task.schedule || ""),
    editable: true,
  };
}

function deduplicateUnifiedTasks(tasks) {
  const uniqueTasks = new Map();
  tasks.forEach((task) => {
    const identity = `${task.source}:${task.taskId}`;
    if (!uniqueTasks.has(identity)) uniqueTasks.set(identity, task);
  });
  return Array.from(uniqueTasks.values());
}

function normalizeUnifiedPresetTestTask(task) {
  if (!task?.id) return null;
  const result = task.last_result?.result;
  const resultSummary = !task.last_result
    ? "尚未执行"
    : `${task.last_result.ok ? "测试通过" : "测试失败"}${Number.isFinite(Number(result?.latency_ms)) ? ` · ${result.latency_ms}ms` : ""}${result?.status ? ` · HTTP ${result.status}` : ""}`;
  return {
    taskId: String(task.id),
    source: "preset-test",
    type: "preset-test",
    terminalName: String(task.preset_name || task.preset_id || "预设已删除"),
    dueAt: Number(task.next_fire_at_millis || 0),
    preview: resultSummary,
    label: String(task.schedule_desc || ""),
    schedule: String(task.schedule_desc || ""),
    editable: true,
    enabled: Boolean(task.enabled),
    name: String(task.name || ""),
    presetKind: String(task.preset_kind || "api"),
    presetId: String(task.preset_id || ""),
    scheduleType: String(task.schedule_type || "daily"),
    scheduleTime: String(task.time || ""),
    weekdays: Array.isArray(task.weekdays) ? task.weekdays.map(Number) : [],
    intervalMinutes: Number(task.interval_minutes || 0),
    lastResult: task.last_result || null,
  };
}

function formatUnifiedWarmupTargetLabel(task) {
  const kind = String(task?.warmup_kind || "");
  const ids = Array.isArray(task?.warmup_account_ids) ? task.warmup_account_ids : [];
  const kindLabel = kind === "agy" ? "AGY" : kind === "api" ? "API 预设" : "Codex OAuth";
  if (task?.preset_name) {
    return `${kindLabel}：${task.preset_name}`;
  }
  if (!ids.length) {
    return `全部启用 ${kindLabel}`;
  }
  return `${kindLabel} (${ids.length})`;
}

function normalizeUnifiedWorkflowTask(task) {
  if (!task?.id) return null;
  const isCodexExec = task.task_kind === "codex_exec";
  const isAgyActivate = task.task_kind === "agy_activate_account";
  const isAccountWarmup = task.task_kind === "account_warmup";
  const last = task.last_result;
  const durationLabel = Number.isFinite(Number(last?.duration_ms))
    ? ` · ${(Number(last.duration_ms) / 1000).toFixed(1)}s`
    : "";
  const promptPrefix = (isCodexExec || isAccountWarmup) && task.prompt ? `[${task.prompt}] ` : "";
  const resultSummary = task.running
    ? `${promptPrefix}正在后台执行…`
    : !last
      ? `${promptPrefix}尚未执行`
      : `${promptPrefix}${last.ok ? "执行成功" : "执行失败"}${durationLabel}${last.summary ? ` · ${last.summary}` : ""}`;
  return {
    taskId: String(task.id),
    source: "workflow",
    type: isCodexExec
      ? "codex-exec"
      : isAgyActivate
        ? "agy-activate"
        : isAccountWarmup
          ? "account-warmup"
          : "workflow",
    taskKind: String(task.task_kind || "workflow"),
    terminalName: isCodexExec
      ? String(task.preset_name || task.preset_id || "预设已删除")
      : isAgyActivate
        ? String(task.agy_account_name || task.agy_account_id || task.name || "AGY 账号")
        : isAccountWarmup
          ? formatUnifiedWarmupTargetLabel(task)
          : String(task.workflow_label || task.workflow_id || "工作流已删除"),
    dueAt: Number(task.next_fire_at_millis || 0),
    preview: resultSummary,
    label: String(task.schedule_desc || ""),
    schedule: String(task.schedule_desc || ""),
    editable: !isAgyActivate,
    autoManaged: Boolean(task.auto_managed),
    enabled: Boolean(task.enabled),
    running: Boolean(task.running),
    name: String(task.name || ""),
    workflowId: String(task.workflow_id || ""),
    presetId: String(task.preset_id || ""),
    warmupKind: String(task.warmup_kind || "codex_oauth"),
    warmupAccountIds: Array.isArray(task.warmup_account_ids) ? task.warmup_account_ids.map(String) : [],
    agyAccountId: String(task.agy_account_id || ""),
    agyAccountName: String(task.agy_account_name || ""),
    prompt: String(task.prompt || "回复OK"),
    scheduleType: String(task.schedule_type || "daily"),
    scheduleTime: String(task.time || ""),
    weekdays: Array.isArray(task.weekdays) ? task.weekdays.map(Number) : [],
    intervalMinutes: Number(task.interval_minutes || 0),
    fireAtMillis: Number(task.fire_at_millis || 0),
    lastResult: last || null,
  };
}

function unifiedTaskTypeBadge(type, source) {
  const label = UNIFIED_TASK_TYPE_LABELS[type] || type || "粘贴消息";
  const sourceAttr = source === "crontab" ? "crontab" : type;
  return `<span class="task-type-badge" data-type="${escapeHtml(type)}" data-source="${escapeHtml(sourceAttr)}">${escapeHtml(label)}</span>`;
}

function formatUnifiedTaskDue(dueAtMs) {
  if (!Number.isFinite(dueAtMs) || dueAtMs <= 0) return "-";
  try {
    const date = new Date(dueAtMs);
    if (Number.isNaN(date.getTime())) return "-";
    const pad = (v) => String(v).padStart(2, "0");
    const month = pad(date.getMonth() + 1);
    const day = pad(date.getDate());
    const hours = pad(date.getHours());
    const minutes = pad(date.getMinutes());
    const seconds = pad(date.getSeconds());
    return `${month}-${day} ${hours}:${minutes}:${seconds}`;
  } catch (_e) {
    return String(dueAtMs);
  }
}

function formatUnifiedRepeatInterval(intervalMs) {
  const ms = Number(intervalMs);
  if (!Number.isSafeInteger(ms) || ms <= 0) return "";
  if (ms % 86400000 === 0) return `${ms / 86400000} 天`;
  if (ms % 3600000 === 0) return `${ms / 3600000} 小时`;
  if (ms % 60000 === 0) return `${ms / 60000} 分钟`;
  if (ms % 1000 === 0) return `${ms / 1000} 秒`;
  return `${ms} 毫秒`;
}

function formatUnifiedScheduleWithDue(task) {
  const due = task.dueAt > 0 ? formatUnifiedTaskDue(task.dueAt) : "";
  return [task.schedule, due].filter(Boolean).join(" · ") || "-";
}

function truncateUnifiedTaskTarget(value, maxChars = 20) {
  const chars = Array.from(String(value || ""));
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, Math.max(0, maxChars - 1)).join("")}…`;
}

function formatUnifiedTaskRemaining(dueAtMs) {
  if (!Number.isFinite(dueAtMs) || dueAtMs <= 0) return "-";
  const remaining = dueAtMs - Date.now();
  if (remaining <= 0) return "即将发送";
  const totalSeconds = Math.ceil(remaining / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

function formatUnifiedTaskLocalInputValue(dueAtMs) {
  if (!Number.isFinite(dueAtMs) || dueAtMs <= 0) return "";
  const date = new Date(dueAtMs);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (value) => String(value).padStart(2, "0");
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join("-") + `T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function scheduledInputBody(task) {
  const text = String(task?.text || "");
  const isMultiline = text.includes("\n") || text.includes("\r");
  const prepared = text.replace(/\r\n/g, "\r").replace(/\n/g, "\r");
  return isMultiline ? `\u001b[200~${prepared}\u001b[201~` : prepared;
}

function formatUnifiedRuntimeElapsed(startedAt) {
  const raw = String(startedAt || "").trim();
  if (!raw) return "";
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return raw;
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return mins < 60 ? `${mins}m ${secs}s` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

function normalizeUnifiedRuntimeCompileTasks(compileStatus) {
  if (!compileStatus || typeof compileStatus !== "object") return [];
  const items = [];
  const runs = Array.isArray(compileStatus.runs) ? compileStatus.runs : [];
  for (const run of runs) {
    const status = String(run?.status || "").trim().toLowerCase();
    if (status !== "running" && status !== "stalled") continue;
    const projects = Array.isArray(run.projects) ? run.projects.filter(Boolean) : [];
    const title = projects.length
      ? projects.join(", ")
      : String(run.current_project || run.run_id || "编译任务");
    const elapsed = formatUnifiedRuntimeElapsed(run.started_at);
    const command = String(run.current_command || "").trim();
    const detail = [
      elapsed ? `已用 ${elapsed}` : "",
      command,
    ].filter(Boolean).join(" · ");
    items.push({
      kind: "compile-running",
      id: String(run.run_id || ""),
      status,
      badge: status === "stalled" ? "编译卡顿" : "编译运行中",
      tone: status === "stalled" ? "warn" : "info",
      title,
      detail: detail || String(run.run_id || ""),
      href: "/settings/compile",
      linkLabel: "查看编译队列",
    });
  }
  const pending = Array.isArray(compileStatus.pending_requests) ? compileStatus.pending_requests : [];
  for (const req of pending) {
    const project = String(req?.project || req?.project_dir || req?.kind || "等待编译");
    const command = String(req?.command || req?.note || "").trim();
    items.push({
      kind: "compile-pending",
      id: String(req?.request_id || req?.id || ""),
      status: "queued",
      badge: "编译排队中",
      tone: "muted",
      title: project,
      detail: command || String(req?.request_id || ""),
      href: "/settings/compile",
      linkLabel: "查看编译队列",
    });
  }
  return items;
}

function normalizeUnifiedRuntimeAgyTasks(agyStatus) {
  if (!agyStatus || typeof agyStatus !== "object" || agyStatus.ok !== true) return [];
  const items = [];
  const applyingId = String(agyStatus.applying_id || "").trim();
  if (applyingId) {
    items.push({
      kind: "agy-apply",
      id: applyingId,
      status: "applying",
      badge: "AGY 切换中",
      tone: "info",
      title: `正在应用 AGY 账号 ${applyingId}`,
      detail: applyingId,
      href: "/settings/model",
      linkLabel: "打开账号管理",
    });
  }
  const quotingIds = Array.isArray(agyStatus.quoting_ids)
    ? agyStatus.quoting_ids.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  if (quotingIds.length > 0) {
    const previewIds = quotingIds.slice(0, 3).join(", ") + (quotingIds.length > 3 ? ` 等 ${quotingIds.length} 个` : "");
    items.push({
      kind: "agy-quota",
      id: quotingIds.join(","),
      status: "running",
      badge: "AGY 额度探测",
      tone: "info",
      title: `正在刷新 ${quotingIds.length} 个账号额度`,
      detail: previewIds,
      href: "/settings/model",
      linkLabel: "打开账号管理",
    });
  }
  const quotaAll = agyStatus.quota_all;
  if (quotaAll && typeof quotaAll === "object" && quotaAll.running) {
    const completed = Number(quotaAll.completed ?? quotaAll.done ?? 0);
    const total = Number(quotaAll.total || 0);
    const progressText = total > 0 ? `进度 ${completed}/${total}` : "批量刷额度进行中";
    items.push({
      kind: "agy-quota-all",
      id: "quota-all",
      status: "running",
      badge: "AGY 批量刷新",
      tone: "info",
      title: "AGY 批量额度刷新",
      detail: progressText,
      href: "/settings/model",
      linkLabel: "打开账号管理",
    });
  }
  return items;
}

function buildUnifiedRuntimeSummaryItems(compileStatus, agyStatus) {
  return [
    ...normalizeUnifiedRuntimeCompileTasks(compileStatus),
    ...normalizeUnifiedRuntimeAgyTasks(agyStatus),
  ];
}

function ensureUnifiedRuntimeStripElement() {
  let strip = document.getElementById("unified-task-runtime-strip");
  if (strip) return strip;
  const listEl = document.getElementById("unified-task-list");
  const tableWrap = listEl?.closest?.(".unified-task-table-wrap")
    || document.querySelector(".unified-task-table-wrap");
  if (!tableWrap || !tableWrap.parentNode || typeof document.createElement !== "function") {
    return null;
  }
  strip = document.createElement("div");
  strip.id = "unified-task-runtime-strip";
  strip.className = "unified-task-runtime-strip";
  strip.setAttribute("aria-live", "polite");
  tableWrap.parentNode.insertBefore(strip, tableWrap);
  return strip;
}

function renderUnifiedRuntimeSummary() {
  const strip = ensureUnifiedRuntimeStripElement();
  if (!strip) return [];
  const items = buildUnifiedRuntimeSummaryItems(
    unifiedTaskState.runtimeCompileStatus,
    unifiedTaskState.runtimeAgyStatus,
  );
  const errors = [];
  if (unifiedTaskState.runtimeCompileError) {
    errors.push(`编译队列状态读取失败：${unifiedTaskState.runtimeCompileError}`);
  }
  if (unifiedTaskState.runtimeAgyError) {
    errors.push(`AGY 任务态读取失败：${unifiedTaskState.runtimeAgyError}`);
  }
  const hasError = errors.length > 0;
  const hasStale = Boolean(unifiedTaskState.runtimeCompileStale || unifiedTaskState.runtimeAgyStale);
  strip.dataset.hasActive = items.length > 0 ? "true" : "false";

  if (!hasError && !items.length) {
    strip.dataset.state = "idle";
    strip.innerHTML = `<div class="unified-task-runtime-idle meta-text">运行态：当前空闲，无运行中的编译队列或 AGY 后台任务。</div>`;
    return items;
  }

  strip.dataset.state = hasError ? "error" : "active";
  const headerTitle = hasError
    ? (items.length
      ? (hasStale ? `后台运行态（${items.length} · 含过期缓存）` : `后台运行态（${items.length} · 部分状态读取失败）`)
      : "后台运行态：状态读取失败")
    : `后台运行态（${items.length}）`;
  const errorBannerHtml = hasError
    ? `<div class="unified-task-runtime-error" role="alert">${errors.map((msg) => `<div>⚠ ${escapeHtml(msg)}</div>`).join("")}</div>`
    : "";
  const itemsHtml = items.length
    ? `<div class="unified-task-runtime-items">
      ${items.map((item) => {
        const isStaleItem = item.kind.startsWith("compile")
          ? unifiedTaskState.runtimeCompileStale
          : unifiedTaskState.runtimeAgyStale;
        return `
        <div class="unified-task-runtime-item" data-kind="${escapeHtml(item.kind)}" data-tone="${escapeHtml(item.tone || "info")}"${isStaleItem ? ' data-stale="true"' : ""}>
          <span class="unified-task-runtime-badge">${escapeHtml(isStaleItem ? `${item.badge}（上次状态已过期）` : item.badge)}</span>
          <span class="unified-task-runtime-item-title">${escapeHtml(item.title)}</span>
          ${item.detail ? `<span class="unified-task-runtime-item-detail mono-text" title="${escapeHtml(item.detail)}">${escapeHtml(item.detail)}</span>` : ""}
          ${item.href ? `<a class="unified-task-runtime-link" href="${escapeHtml(item.href)}" data-home-path="${escapeHtml(item.href)}">${escapeHtml(item.linkLabel || "查看")}</a>` : ""}
        </div>`;
      }).join("")}
    </div>`
    : (hasStale
      ? `<div class="meta-text">上次状态已过期，暂无法确认后台是否仍有任务运行。</div>`
      : "");

  strip.innerHTML = `
    <div class="unified-task-runtime-header">
      <span class="unified-task-runtime-title">${escapeHtml(headerTitle)}</span>
    </div>
    ${errorBannerHtml}
    ${itemsHtml}
  `;
  return items;
}

if (typeof globalThis !== "undefined") {
  globalThis.WebClxUnifiedTasksRuntime = {
    normalizeUnifiedRuntimeCompileTasks,
    normalizeUnifiedRuntimeAgyTasks,
    buildUnifiedRuntimeSummaryItems,
    renderUnifiedRuntimeSummary,
    unifiedDeliveryStatus,
    renderDeliveryDiagnosticsHtml,
    normalizeUnifiedPasteTask,
  };
}

function renderUnifiedTaskTable() {
  const tbody = document.getElementById("unified-task-list");
  if (!tbody) return;

  const allTasks = unifiedVisibleTasks().sort((a, b) => {
    // Sort: tasks with dueAt=0 (crontab without epoch) go last, then by dueAt ascending
    const aTime = a.dueAt > 0 ? a.dueAt : Number.MAX_SAFE_INTEGER;
    const bTime = b.dueAt > 0 ? b.dueAt : Number.MAX_SAFE_INTEGER;
    return aTime - bTime;
  });

  if (!allTasks.length) {
    const dialogMode = Boolean(document.getElementById("terminal-scheduled-tasks-dialog"));
    const deliveryCount = unifiedScopedTasks().filter(unifiedTaskIsDeliveryRecord).length;
    const outsideCount = unifiedTaskDialogUsesWorkdir() && unifiedTaskState.taskView === "current"
      ? unifiedTaskList().filter((task) => !unifiedTaskMatchesCurrentWorkdir(task)).length
      : 0;
    const directoryLabel = unifiedCurrentWorkdirLabel();
    let emptyMessage = unifiedTaskSurfaceSeparatesQueue()
      && !unifiedTaskState.showDeliveryRecords
      && deliveryCount
      ? `待发送队列是空的。另有 ${deliveryCount} 条投递记录，不在发送队列中。`
      : "当前没有定时任务。";
    if (unifiedTaskDialogUsesWorkdir() && unifiedTaskState.taskView === "current" && !directoryLabel) {
      emptyMessage = "未识别当前工作目录。点「全部」查看所有定时任务。";
    } else if (outsideCount && !deliveryCount) {
      emptyMessage = `当前目录没有待发送任务。其他目录还有 ${outsideCount} 条，点「全部」查看。`;
    } else if (outsideCount && deliveryCount && !unifiedTaskState.showDeliveryRecords) {
      emptyMessage = `${emptyMessage} 其他目录还有 ${outsideCount} 条，点「全部」查看。`;
    }
    const columns = dialogMode ? 6 : 8;
    tbody.innerHTML = `<tr><td colspan="${columns}" class="meta-text">${escapeHtml(emptyMessage)}</td></tr>`;
    return;
  }

  const dialogMode = Boolean(document.getElementById("terminal-scheduled-tasks-dialog"));
  tbody.innerHTML = allTasks
    .map((task) => {
      const sourceLabel = task.source === "crontab"
        ? "crontab"
        : task.source === "preset-test"
          ? "预设 API"
          : task.source === "workflow"
            ? (task.type === "codex-exec"
              ? "Codex Exec"
              : task.type === "agy-activate"
                ? "AGY 周限"
                : task.type === "account-warmup"
                  ? (task.warmupKind === "agy"
                    ? "AGY 预热"
                    : task.warmupKind === "api"
                      ? "API 预热"
                      : "OAuth 预热")
                  : "工作流")
            : "服务端";
      const status = task.source === "preset-test"
        ? task.enabled
          ? task.lastResult
            ? task.lastResult.ok
              ? "启用 · 上次通过"
              : "启用 · 上次失败"
            : "启用 · 未测试"
          : "已停用"
        : task.source === "workflow"
          ? task.running
            ? "启用 · 执行中"
            : task.enabled
              ? task.lastResult
                ? task.lastResult.ok
                  ? "启用 · 上次成功"
                  : "启用 · 上次失败"
                : "启用 · 未执行"
              : "已停用"
          : task.source === "server" && task.status && task.status !== "queued"
            ? unifiedDeliveryStatus(task)
            : formatUnifiedTaskRemaining(task.dueAt) === "即将发送"
              ? "待发"
              : "已排程";
      // Server-side tasks support full editing (type/target/schedule/text);
      // crontab auto-continue tasks can only adjust their fire time because
      // their content is a fixed continue command, so they fall back to the
      // time-only prompt editor.
      const editLabel = task.source === "crontab" ? "编辑时间" : "编辑";
      const recordTitle = [
        task.lastError,
        task.parentTaskId ? `循环任务 ${task.parentTaskId}` : "",
      ].filter(Boolean).join(" · ");
      const actionCell = !unifiedTaskIsPending(task)
        ? `<span class="meta-text" title="${escapeHtml(recordTitle)}">投递记录</span>`
        : (task.source === "preset-test" || task.source === "workflow")
        ? `
          <div class="unified-task-actions-cell">
            <button class="button secondary unified-task-run" type="button" data-source="${escapeHtml(task.source)}" data-task-id="${escapeHtml(task.taskId)}">${task.source === "workflow" ? "立即执行" : "立即测试"}</button>
            ${task.editable ? `<button class="button secondary unified-task-edit" type="button" data-source="${escapeHtml(task.source)}" data-task-id="${escapeHtml(task.taskId)}" data-due-at="${task.dueAt}">编辑</button>` : ""}
            <button class="button secondary unified-task-toggle" type="button" data-source="${escapeHtml(task.source)}" data-task-id="${escapeHtml(task.taskId)}" data-enabled="${task.enabled}">${task.enabled ? "停用" : "启用"}</button>
            <button class="button secondary unified-task-cancel" type="button" data-source="${escapeHtml(task.source)}" data-task-id="${escapeHtml(task.taskId)}">删除</button>
          </div>
        `
        : `
          <div class="unified-task-actions-cell">
            ${task.source === "server" ? `
              <button class="button secondary unified-task-run-now" type="button" data-task-id="${escapeHtml(task.taskId)}">立即发送</button>
            ` : ""}
            <button class="button secondary unified-task-edit" type="button" data-source="${escapeHtml(task.source)}" data-task-id="${escapeHtml(task.taskId)}" data-due-at="${task.dueAt}">${escapeHtml(editLabel)}</button>
            <button class="button secondary unified-task-cancel" type="button" data-source="${escapeHtml(task.source)}" data-task-id="${escapeHtml(task.taskId)}">取消</button>
          </div>
        `;
      const remainingCell = !unifiedTaskIsPending(task)
        ? `<span class="meta-text" title="${escapeHtml(recordTitle)}">${escapeHtml(unifiedDeliveryStatus(task))}</span>`
        : task.dueAt > 0
        ? `<span class="mono-text unified-task-remaining" data-due-at="${task.dueAt}">${escapeHtml(formatUnifiedTaskRemaining(task.dueAt))}</span>`
        : '<span class="meta-text">-</span>';
      const targetText = `${task.terminalName || "-"}${task.workingDir ? ` @${task.workingDir}` : ""}`;
      const targetDisplay = truncateUnifiedTaskTarget(targetText, dialogMode ? 42 : 20);
      const rowTitle = dialogMode && task.editable ? ' title="双击编辑该任务"' : "";
      return `
        <tr data-task-id="${escapeHtml(task.taskId)}"${rowTitle}>
          ${dialogMode ? `
            <td>${actionCell}</td>
            <td title="${escapeHtml(`${unifiedTaskTypeLabel(task)} · ${sourceLabel}`)}">${escapeHtml(unifiedTaskTypeLabel(task))}</td>
            <td title="${escapeHtml(targetText)}">${escapeHtml(targetDisplay)}</td>
            <td class="mono-text" title="${escapeHtml(formatUnifiedScheduleWithDue(task))}">${escapeHtml(formatUnifiedScheduleWithDue(task))}</td>
            <td>${remainingCell}</td>
            <td class="task-preview-cell mono-text" title="${escapeHtml(task.preview || "-")}">${escapeHtml(task.preview || "-")}${renderDeliveryDiagnosticsHtml(task)}</td>
          ` : `
            <td>${unifiedTaskTypeBadge(task.type, task.source)}</td>
            <td class="meta-text">${escapeHtml(sourceLabel)}</td>
            <td title="${escapeHtml(targetText)}">${escapeHtml(targetDisplay)}</td>
            <td class="mono-text">${escapeHtml((task.source === "preset-test" || task.source === "workflow") ? `${task.schedule || "-"}${task.dueAt > 0 ? ` · ${formatUnifiedTaskDue(task.dueAt)}` : ""}` : formatUnifiedScheduleWithDue(task))}</td>
            <td>${remainingCell}</td>
            <td class="meta-text">${escapeHtml(status)}</td>
            <td>${actionCell}</td>
            <td class="task-preview-cell mono-text compile-path-text">${escapeHtml(task.preview || "-")}${renderDeliveryDiagnosticsHtml(task)}</td>
          `}
        </tr>
      `;
    })
    .join("");

  startUnifiedTaskRemainingTicker();
}

let unifiedTaskRemainingTimer = null;

function startUnifiedTaskRemainingTicker() {
  stopUnifiedTaskRemainingTimer();
  const tick = () => {
    const cells = document.querySelectorAll("#unified-task-list .unified-task-remaining");
    let transitionedToDue = false;
    cells.forEach((cell) => {
      const dueAt = Number(cell.dataset.dueAt);
      if (Number.isFinite(dueAt) && dueAt > 0) {
        const prevText = cell.textContent;
        const text = formatUnifiedTaskRemaining(dueAt);
        cell.textContent = text;
        if (text === "即将发送" && prevText !== "即将发送") {
          transitionedToDue = true;
        }
      }
    });
    if (transitionedToDue) {
      loadUnifiedTasks();
    }
  };
  tick();
  unifiedTaskRemainingTimer = window.setInterval(tick, 1000);
}

function stopUnifiedTaskRemainingTimer() {
  if (unifiedTaskRemainingTimer) {
    window.clearInterval(unifiedTaskRemainingTimer);
    unifiedTaskRemainingTimer = null;
  }
}

function unifiedTaskTypeLabel(task) {
  return UNIFIED_TASK_TYPE_LABELS[task.type] || "定时任务";
}

async function cancelUnifiedTask(taskId) {
  return cancelUnifiedTaskBySource("server", taskId);
}

async function deleteUnifiedTaskBySource(source, taskId) {
  const path = source === "crontab"
    ? `/api/terminal/auto-continue-tasks/${encodeURIComponent(taskId)}`
    : source === "preset-test"
      ? `/api/auth/preset-test-schedules/${encodeURIComponent(taskId)}`
      : source === "workflow"
        ? `/api/workflow-schedules/${encodeURIComponent(taskId)}`
        : `/api/terminal/scheduled-inputs/${encodeURIComponent(taskId)}`;
  await requestJson(path, {
    method: "DELETE",
  });
}

async function cancelUnifiedTaskBySource(source, taskId) {
  if (!taskId) return;
  const task = typeof findUnifiedTask === "function" ? findUnifiedTask(taskId) : null;
  const typeLabel = source === "preset-test"
    ? "预设 API 测试任务"
    : source === "workflow"
      ? "工作流定时任务"
      : source === "crontab"
        ? "自动继续定时任务"
        : (task?.type === "agent_message" ? "排队消息任务" : "排队/定时输入任务");
  const targetInfo = task?.terminalName ? `\n目标终端：${task.terminalName}` : "";
  const previewInfo = task?.text ? `\n任务内容：${task.text.slice(0, 60)}${task.text.length > 60 ? "…" : ""}` : "";
  const confirmMessage = `确定要取消该${typeLabel}吗？${targetInfo}${previewInfo}\n\n⚠️ 取消后该任务将被直接删除，无法撤销！`;

  const hasConfirm = typeof window !== "undefined" && typeof window.confirm === "function";
  if (hasConfirm && !window.confirm(confirmMessage)) {
    return;
  }
  try {
    await deleteUnifiedTaskBySource(source, taskId);
    setUnifiedListStatus("已取消定时任务。", "ok");
    await loadUnifiedTasks();
    if (typeof refreshTerminalPasteScheduledTasks === "function") {
      await refreshTerminalPasteScheduledTasks();
    }
  } catch (error) {
    setUnifiedListStatus(error?.message || "取消定时任务失败。", "warn");
  }
}

async function runUnifiedTaskNow(taskId) {
  const task = findUnifiedTask(taskId);
  if (!task || task.source !== "server") return;
  const runButton = document.querySelector(`.unified-task-run-now[data-task-id="${CSS.escape(taskId)}"]`);
  setUnifiedTaskButtonBusy(runButton, true, "发送中...");
  setUnifiedListStatus("正在立即发送定时任务...", "info");
  try {
    if (unifiedTaskIsRecurring(task)) {
      await requestJson(`/api/terminal/scheduled-inputs/${encodeURIComponent(taskId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ due_at: Date.now() + 1000 }),
      });
      setUnifiedListStatus("已触发周期任务的下一次发送，后续按原周期继续。", "ok");
      await loadUnifiedTasks();
      if (typeof refreshTerminalPasteScheduledTasks === "function") {
        await refreshTerminalPasteScheduledTasks();
      }
      return;
    }
    const body = {
      data: scheduledInputBody(task),
    };
    await requestJson(`/api/terminal/sessions/${encodeURIComponent(task.sessionId)}/input`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (task.sendEnter) {
      await requestJson(`/api/terminal/sessions/${encodeURIComponent(task.sessionId)}/enter`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submit_enters: 1 }),
      });
    }
    // 消息已经发出，后续清理不能再走带确认的“取消任务”路径：确认框一旦被
    // 取消，任务会残留在列表里。这里直接删除并刷新列表。
    try {
      await deleteUnifiedTaskBySource("server", taskId);
    } catch (error) {
      await loadUnifiedTasks();
      setUnifiedListStatus(
        `消息已发送，但从列表移除定时任务失败：${error?.message || error}`,
        "warn",
      );
      return;
    }
    setUnifiedListStatus("定时任务已立即发送，已从列表移除。", "ok");
    await loadUnifiedTasks();
    if (typeof refreshTerminalPasteScheduledTasks === "function") {
      await refreshTerminalPasteScheduledTasks();
    }
  } catch (error) {
    setUnifiedListStatus(error?.message || "立即发送定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(runButton, false);
  }
}

// Route the edit action: server tasks enter full-field edit mode, crontab
// tasks fall back to a time-only prompt because their content is a fixed
// continue command that cannot be edited inline.
async function editUnifiedTask(source, taskId, currentDueAt) {
  if (!taskId) return;
  if (source === "server" || source === "preset-test" || source === "workflow") {
    const task = findUnifiedTask(taskId);
    if (task?.editable === false) {
      return;
    }
    enterUnifiedEditMode(taskId, source);
    return;
  }
  await editUnifiedTaskTimeCrontab(taskId, currentDueAt);
}

function findUnifiedTask(taskId) {
  if (!taskId) return null;
  return (
    unifiedTaskState.pasteTasks.find((t) => t.taskId === taskId) ||
    unifiedTaskState.autoContinueTasks.find((t) => t.taskId === taskId) ||
    unifiedTaskState.presetTestTasks.find((t) => t.taskId === taskId) ||
    unifiedTaskState.workflowTasks.find((t) => t.taskId === taskId) ||
    null
  );
}

function fillUnifiedFormFromTask(task) {
  if (!task) return;
  const typeSelect = document.getElementById("unified-task-type");
  if (typeSelect) typeSelect.value = task.type || "paste";
  updateUnifiedTaskTypeVisibility();
  if (task.source === "preset-test") {
    const nameEl = document.getElementById("unified-task-preset-name");
    const kindEl = document.getElementById("unified-task-preset-kind");
    const scheduleTypeEl = document.getElementById("unified-task-preset-schedule-type");
    const timeEl = document.getElementById("unified-task-preset-time");
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-preset-weekdays input[type=checkbox]",
    );
    const intervalEl = document.getElementById("unified-task-preset-interval");
    const enabledEl = document.getElementById("unified-task-preset-enabled");
    if (nameEl) nameEl.value = task.name || "";
    if (kindEl) kindEl.value = task.presetKind || "api";
    populateUnifiedPresetSelect(task.presetId);
    if (scheduleTypeEl) scheduleTypeEl.value = task.scheduleType || "daily";
    if (timeEl) timeEl.value = task.scheduleTime || "09:00";
    const selectedWeekdays = Array.isArray(task.weekdays)
      ? task.weekdays.map(Number)
      : [];
    weekdayBoxes.forEach((cb) => {
      cb.checked = selectedWeekdays.includes(Number(cb.value));
    });
    if (intervalEl) intervalEl.value = String(task.intervalMinutes || 60);
    if (enabledEl) enabledEl.checked = task.enabled;
    updateUnifiedPresetScheduleVisibility();
    return;
  }
  if (task.source === "workflow" && task.type === "codex-exec") {
    const nameEl = document.getElementById("unified-task-codex-name");
    const promptEl = document.getElementById("unified-task-codex-prompt");
    const scheduleTypeEl = document.getElementById("unified-task-codex-schedule-type");
    const timeEl = document.getElementById("unified-task-codex-time");
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-codex-weekdays input[type=checkbox]",
    );
    const intervalEl = document.getElementById("unified-task-codex-interval");
    const enabledEl = document.getElementById("unified-task-codex-enabled");
    if (nameEl) nameEl.value = task.name || "";
    populateUnifiedCodexPresetSelect(task.presetId);
    if (promptEl) promptEl.value = task.prompt || "回复OK";
    if (scheduleTypeEl) scheduleTypeEl.value = task.scheduleType || "daily";
    if (timeEl) timeEl.value = task.scheduleTime || "05:00";
    const selectedWeekdays = Array.isArray(task.weekdays)
      ? task.weekdays.map(Number)
      : [];
    weekdayBoxes.forEach((cb) => {
      cb.checked = selectedWeekdays.includes(Number(cb.value));
    });
    if (intervalEl) intervalEl.value = String(task.intervalMinutes || 60);
    if (enabledEl) enabledEl.checked = task.enabled;
    updateUnifiedCodexScheduleVisibility();
    return;
  }
  if (task.source === "workflow" && task.type === "account-warmup") {
    const nameEl = document.getElementById("unified-task-warmup-name");
    const kindEl = document.getElementById("unified-task-warmup-kind");
    const scopeEl = document.getElementById("unified-task-warmup-scope");
    const promptEl = document.getElementById("unified-task-warmup-prompt");
    const scheduleTypeEl = document.getElementById("unified-task-warmup-schedule-type");
    const timeEl = document.getElementById("unified-task-warmup-time");
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-warmup-weekdays input[type=checkbox]",
    );
    const intervalEl = document.getElementById("unified-task-warmup-interval");
    const enabledEl = document.getElementById("unified-task-warmup-enabled");
    if (nameEl) nameEl.value = task.name || "";
    if (kindEl) kindEl.value = task.warmupKind || "codex_oauth";
    const selectedIds = Array.isArray(task.warmupAccountIds) ? task.warmupAccountIds : [];
    if (scopeEl) scopeEl.value = task.warmupKind === "api" || selectedIds.length > 0 ? "selected" : "all";
    populateUnifiedWarmupAccounts(selectedIds);
    if (promptEl) promptEl.value = task.prompt || "回复OK";
    if (scheduleTypeEl) scheduleTypeEl.value = task.scheduleType || "daily";
    if (timeEl) timeEl.value = task.scheduleTime || "05:00";
    const selectedWeekdays = Array.isArray(task.weekdays)
      ? task.weekdays.map(Number)
      : [];
    weekdayBoxes.forEach((cb) => {
      cb.checked = selectedWeekdays.includes(Number(cb.value));
    });
    if (intervalEl) intervalEl.value = String(task.intervalMinutes || 60);
    if (enabledEl) enabledEl.checked = task.enabled;
    updateUnifiedWarmupScheduleVisibility();
    return;
  }
  if (task.source === "workflow") {
    const nameEl = document.getElementById("unified-task-workflow-name");
    const scheduleTypeEl = document.getElementById("unified-task-workflow-schedule-type");
    const timeEl = document.getElementById("unified-task-workflow-time");
    const weekdayBoxes = document.querySelectorAll(
      "#unified-task-workflow-weekdays input[type=checkbox]",
    );
    const intervalEl = document.getElementById("unified-task-workflow-interval");
    const enabledEl = document.getElementById("unified-task-workflow-enabled");
    if (nameEl) nameEl.value = task.name || "";
    populateUnifiedWorkflowSelect(task.workflowId);
    if (scheduleTypeEl) scheduleTypeEl.value = task.scheduleType || "daily";
    if (timeEl) timeEl.value = task.scheduleTime || "05:00";
    const selectedWeekdays = Array.isArray(task.weekdays)
      ? task.weekdays.map(Number)
      : [];
    weekdayBoxes.forEach((cb) => {
      cb.checked = selectedWeekdays.includes(Number(cb.value));
    });
    if (intervalEl) intervalEl.value = String(task.intervalMinutes || 60);
    if (enabledEl) enabledEl.checked = task.enabled;
    updateUnifiedWorkflowScheduleVisibility();
    return;
  }
  // Server tasks always target an existing session (a "new" terminal task
  // already had its session created at creation time).
  const modeSelect = document.getElementById("unified-task-target-mode");
  if (modeSelect) modeSelect.value = "existing";
  updateUnifiedTargetModeVisibility();
  const terminalSelect = document.getElementById("unified-task-terminal");
  if (terminalSelect) terminalSelect.value = task.sessionId || "";
  // Default to the datetime picker so the existing exact time is visible.
  const scheduleMode = document.getElementById("unified-task-schedule-mode");
  const repeatTimeEl = document.getElementById("unified-task-repeat-time");
  const intervalStartEl = document.getElementById("unified-task-interval-start");
  if (intervalStartEl) intervalStartEl.value = "";
  const repeatIntervalMs = Number(task.repeatIntervalMs || 0);
  if (task.repeatMode === "daily") {
    if (scheduleMode) scheduleMode.value = "daily";
    if (repeatTimeEl) repeatTimeEl.value = task.repeatTime || "09:00";
  } else if (task.repeatMode === "weekly") {
    if (scheduleMode) scheduleMode.value = "weekly";
    if (repeatTimeEl) repeatTimeEl.value = task.repeatTime || "09:00";
    setUnifiedSelectedRepeatWeekdays(task.repeatWeekdays || []);
  } else if (repeatIntervalMs > 0) {
    if (scheduleMode) scheduleMode.value = "interval";
    const delayValueEl = document.getElementById("unified-task-delay-value");
    const delayUnitEl = document.getElementById("unified-task-delay-unit");
    let unit = "seconds";
    let amount = repeatIntervalMs / 1000;
    if (repeatIntervalMs % 86400000 === 0) {
      unit = "days";
      amount = repeatIntervalMs / 86400000;
    } else if (repeatIntervalMs % 3600000 === 0) {
      unit = "hours";
      amount = repeatIntervalMs / 3600000;
    } else if (repeatIntervalMs % 60000 === 0) {
      unit = "minutes";
      amount = repeatIntervalMs / 60000;
    }
    if (delayValueEl) delayValueEl.value = String(amount);
    if (delayUnitEl) delayUnitEl.value = unit;
  } else {
    if (scheduleMode) scheduleMode.value = "datetime";
    const datetimeEl = document.getElementById("unified-task-datetime");
    if (datetimeEl) datetimeEl.value = formatUnifiedTaskLocalInputValue(task.dueAt);
  }
  updateUnifiedScheduleModeVisibility();
  const textEl = document.getElementById("unified-task-text");
  if (textEl) textEl.value = task.text || task.preview || "";
  const sendEnterEl = document.getElementById("unified-task-send-enter");
  if (sendEnterEl) sendEnterEl.checked = task.sendEnter ?? true;
}

function enterUnifiedEditMode(taskId, source = "server") {
  const task = findUnifiedTask(taskId);
  unifiedTaskState.editTaskId = taskId;
  unifiedTaskState.editTaskSource = source;
  unifiedTaskState.editTaskType = task?.type || "";
  fillUnifiedFormFromTask(task);
  setUnifiedEditModeButtonLabels(true);
  setUnifiedCreateStatus("正在编辑定时任务，修改后点击「保存修改」。", "info");
  showUnifiedTaskForm();
  document
    .getElementById(
      source === "preset-test"
        ? "unified-task-preset-name"
        : source === "workflow" && task?.type === "codex-exec"
          ? "unified-task-codex-name"
          : source === "workflow" && task?.type === "account-warmup"
            ? "unified-task-warmup-name"
            : source === "workflow"
              ? "unified-task-workflow-name"
              : "unified-task-text",
    )
    ?.focus();
  document.getElementById("unified-task-create-btn")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

function exitUnifiedEditMode() {
  unifiedTaskState.editTaskId = null;
  unifiedTaskState.editTaskSource = null;
  unifiedTaskState.editTaskType = null;
  setUnifiedEditModeButtonLabels(false);
}

function showUnifiedTaskForm() {
  document.getElementById("unified-task-form-card")?.removeAttribute("hidden");
}

function hideUnifiedTaskForm() {
  document.getElementById("unified-task-form-card")?.setAttribute("hidden", "");
}

function setUnifiedEditModeButtonLabels(isEditing) {
  const createBtn = document.getElementById("unified-task-create-btn");
  const clearBtn = document.getElementById("unified-task-clear-btn");
  if (createBtn) createBtn.textContent = isEditing ? "保存修改" : "创建任务";
  if (clearBtn) clearBtn.textContent = isEditing ? "取消编辑" : "清空";
}

function clearUnifiedTaskForm() {
  const textEl = document.getElementById("unified-task-text");
  const sendEnterEl = document.getElementById("unified-task-send-enter");
  const presetNameEl = document.getElementById("unified-task-preset-name");
  const presetEnabledEl = document.getElementById("unified-task-preset-enabled");
  const workflowNameEl = document.getElementById("unified-task-workflow-name");
  const workflowTimeEl = document.getElementById("unified-task-workflow-time");
  const workflowEnabledEl = document.getElementById("unified-task-workflow-enabled");
  const codexNameEl = document.getElementById("unified-task-codex-name");
  const codexPromptEl = document.getElementById("unified-task-codex-prompt");
  const codexTimeEl = document.getElementById("unified-task-codex-time");
  const codexEnabledEl = document.getElementById("unified-task-codex-enabled");
  const warmupNameEl = document.getElementById("unified-task-warmup-name");
  const warmupPromptEl = document.getElementById("unified-task-warmup-prompt");
  const warmupTimeEl = document.getElementById("unified-task-warmup-time");
  const warmupEnabledEl = document.getElementById("unified-task-warmup-enabled");
  const warmupScopeEl = document.getElementById("unified-task-warmup-scope");
  const scheduleModeEl = document.getElementById("unified-task-schedule-mode");
  const repeatTimeEl = document.getElementById("unified-task-repeat-time");
  const intervalStartEl = document.getElementById("unified-task-interval-start");
  if (scheduleModeEl) scheduleModeEl.value = "delay";
  if (repeatTimeEl) repeatTimeEl.value = "09:00";
  if (intervalStartEl) intervalStartEl.value = "";
  setUnifiedSelectedRepeatWeekdays([]);
  updateUnifiedScheduleModeVisibility();
  if (textEl) textEl.value = "";
  if (sendEnterEl) sendEnterEl.checked = true;
  if (presetNameEl) presetNameEl.value = "";
  if (workflowNameEl) workflowNameEl.value = "";
  if (workflowTimeEl) workflowTimeEl.value = "05:00";
  if (codexNameEl) codexNameEl.value = "";
  if (codexPromptEl) codexPromptEl.value = "回复OK";
  if (codexTimeEl) codexTimeEl.value = "05:00";
  if (warmupNameEl) warmupNameEl.value = "";
  if (warmupPromptEl) warmupPromptEl.value = "回复OK";
  if (warmupTimeEl) warmupTimeEl.value = "05:00";
  if (warmupScopeEl) warmupScopeEl.value = "all";
  document
    .querySelectorAll("#unified-task-preset-weekdays input[type=checkbox], #unified-task-workflow-weekdays input[type=checkbox], #unified-task-codex-weekdays input[type=checkbox], #unified-task-warmup-weekdays input[type=checkbox], #unified-task-warmup-accounts-box input[type=checkbox]")
    .forEach((cb) => {
      cb.checked = false;
    });
  if (presetEnabledEl) presetEnabledEl.checked = true;
  if (workflowEnabledEl) workflowEnabledEl.checked = true;
  if (codexEnabledEl) codexEnabledEl.checked = true;
  if (warmupEnabledEl) warmupEnabledEl.checked = true;
  setUnifiedCreateStatus("", "muted");
}

async function updateUnifiedTask() {
  const taskId = unifiedTaskState.editTaskId;
  if (!taskId) return;
  const editingPresetTest = unifiedTaskState.editTaskSource === "preset-test";
  const editingWorkflowEntry =
    unifiedTaskState.editTaskSource === "workflow"
    && unifiedTaskState.editTaskType !== "codex-exec"
    && unifiedTaskState.editTaskType !== "account-warmup";
  const editingCodexExec =
    unifiedTaskState.editTaskSource === "workflow" && unifiedTaskState.editTaskType === "codex-exec";
  const editingAccountWarmup =
    unifiedTaskState.editTaskSource === "workflow" && unifiedTaskState.editTaskType === "account-warmup";
  if (
    editingPresetTest !== unifiedTaskIsPresetTest()
    || editingWorkflowEntry !== unifiedTaskIsWorkflow()
    || editingCodexExec !== unifiedTaskIsCodexExec()
    || editingAccountWarmup !== unifiedTaskIsAccountWarmup()
  ) {
    setUnifiedCreateStatus("编辑时不能转换任务类型；请删除原任务后重新创建。", "warn");
    return;
  }
  if (editingPresetTest) {
    return updateUnifiedPresetTestTask(taskId);
  }
  if (editingCodexExec) {
    return updateUnifiedCodexExecTask(taskId);
  }
  if (editingAccountWarmup) {
    return updateUnifiedAccountWarmupTask(taskId);
  }
  if (editingWorkflowEntry) {
    return updateUnifiedWorkflowTask(taskId);
  }
  const textEl = document.getElementById("unified-task-text");
  const text = textEl?.value || "";
  if (!text.trim()) {
    setUnifiedCreateStatus("请输入要发送的消息内容。", "warn");
    textEl?.focus();
    return;
  }
  const resolved = resolveUnifiedTaskDueAt();
  if (resolved.error) {
    setUnifiedCreateStatus(resolved.error, "warn");
    return;
  }
  const typeSelect = document.getElementById("unified-task-type");
  const terminalSelect = document.getElementById("unified-task-terminal");
  const sendEnterEl = document.getElementById("unified-task-send-enter");
  const body = {
    due_at: resolved.dueAtMs,
    text,
    label: resolved.label,
    send_enter: sendEnterEl?.checked ?? true,
    task_type: typeSelect?.value || "paste",
    session_id: terminalSelect?.value || "",
    repeat_interval_millis: resolved.repeatIntervalMs,
    repeat_mode: resolved.repeatMode,
    repeat_time: resolved.repeatTime,
    repeat_weekdays: resolved.repeatWeekdays,
  };
  if (!body.session_id) {
    setUnifiedCreateStatus("请选择目标终端。", "warn");
    return;
  }
  const saveBtn = document.getElementById("unified-task-create-btn");
  setUnifiedTaskButtonBusy(saveBtn, true, "保存中...");
  setUnifiedCreateStatus("正在保存定时任务...", "info");
  try {
    const response = await requestJson(`/api/terminal/scheduled-inputs/${encodeURIComponent(taskId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const serverTask = response?.task;
    exitUnifiedEditMode();
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    if (
      resolved.repeatMode === "weekly"
      && Array.isArray(resolved.repeatWeekdays)
      && resolved.repeatWeekdays.length > 1
      && serverTask?.repeat_mode !== "weekly"
    ) {
      setUnifiedCreateStatus(
        "任务已更新，但运行中的服务端尚未重启到新版，多星期周期重复需重启 webClx 后生效。",
        "warn",
      );
    } else {
      setUnifiedCreateStatus(`已更新定时任务：${resolved.label}`, "ok");
    }
    await loadUnifiedTasks();
    if (typeof refreshTerminalPasteScheduledTasks === "function") {
      await refreshTerminalPasteScheduledTasks();
    }
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "更新定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(saveBtn, false);
    setUnifiedEditModeButtonLabels(Boolean(unifiedTaskState.editTaskId));
  }
}

async function updateUnifiedPresetTestTask(taskId) {
  const built = buildUnifiedPresetTestPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  const saveBtn = document.getElementById("unified-task-create-btn");
  setUnifiedTaskButtonBusy(saveBtn, true, "保存中...");
  setUnifiedCreateStatus("正在保存预设 API 测试任务...", "info");
  try {
    await requestJson(`/api/auth/preset-test-schedules/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已更新预设 API 测试任务。", "ok");
    exitUnifiedEditMode();
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "更新预设 API 测试任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(saveBtn, false);
    setUnifiedEditModeButtonLabels(Boolean(unifiedTaskState.editTaskId));
  }
}

async function runUnifiedPresetTestTask(taskId) {
  if (!taskId) return;
  setUnifiedListStatus("正在触发预设 API 测试...", "info");
  try {
    const response = await requestJson(
      `/api/auth/preset-test-schedules/${encodeURIComponent(taskId)}/run`,
      { method: "POST" },
    );
    setUnifiedListStatus(response?.message || "测试已触发，请稍后刷新查看结果。", "ok");
    window.setTimeout(loadUnifiedTasks, 8000);
  } catch (error) {
    setUnifiedListStatus(error?.message || "触发预设 API 测试失败。", "warn");
  }
}

async function toggleUnifiedPresetTestTask(taskId, enabled) {
  if (!taskId) return;
  try {
    await requestJson(`/api/auth/preset-test-schedules/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !enabled }),
    });
    setUnifiedListStatus(`已${enabled ? "停用" : "启用"}预设 API 测试任务。`, "ok");
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedListStatus(error?.message || "切换预设 API 测试任务失败。", "warn");
  }
}

async function updateUnifiedWorkflowTask(taskId) {
  const built = buildUnifiedWorkflowPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  const saveBtn = document.getElementById("unified-task-create-btn");
  setUnifiedTaskButtonBusy(saveBtn, true, "保存中...");
  setUnifiedCreateStatus("正在保存工作流定时任务...", "info");
  try {
    await requestJson(`/api/workflow-schedules/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已更新工作流定时任务。", "ok");
    exitUnifiedEditMode();
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "更新工作流定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(saveBtn, false);
    setUnifiedEditModeButtonLabels(Boolean(unifiedTaskState.editTaskId));
  }
}

async function updateUnifiedCodexExecTask(taskId) {
  const built = buildUnifiedCodexExecPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  const saveBtn = document.getElementById("unified-task-create-btn");
  setUnifiedTaskButtonBusy(saveBtn, true, "保存中...");
  setUnifiedCreateStatus("正在保存 Codex 无终端定时任务...", "info");
  try {
    await requestJson(`/api/workflow-schedules/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已更新 Codex 无终端定时任务。", "ok");
    exitUnifiedEditMode();
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "更新 Codex 无终端定时任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(saveBtn, false);
    setUnifiedEditModeButtonLabels(Boolean(unifiedTaskState.editTaskId));
  }
}

async function updateUnifiedAccountWarmupTask(taskId) {
  const built = buildUnifiedAccountWarmupPayload();
  if (built.error) {
    setUnifiedCreateStatus(built.error, "warn");
    return;
  }
  const saveBtn = document.getElementById("unified-task-create-btn");
  setUnifiedTaskButtonBusy(saveBtn, true, "保存中...");
  setUnifiedCreateStatus("正在保存账号定时预热任务...", "info");
  try {
    await requestJson(`/api/workflow-schedules/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(built.payload),
    });
    setUnifiedCreateStatus("已更新账号定时预热任务。", "ok");
    exitUnifiedEditMode();
    clearUnifiedTaskForm();
    hideUnifiedTaskForm();
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedCreateStatus(error?.message || "更新账号定时预热任务失败。", "warn");
  } finally {
    setUnifiedTaskButtonBusy(saveBtn, false);
    setUnifiedEditModeButtonLabels(Boolean(unifiedTaskState.editTaskId));
  }
}

function openUnifiedAccountWarmupFromToolbar() {
  const activeTab = document.querySelector(".account-type-tabs .account-type-tab.active");
  const rawKind = activeTab?.dataset?.kind || "oauth";
  const mappedKind = rawKind === "agy" ? "agy" : rawKind === "api" ? "api" : "codex_oauth";
  if (typeof setActiveTab === "function") setActiveTab("settings");
  if (typeof setActiveSettingsTab === "function") setActiveSettingsTab("auto-continue-tasks");
  exitUnifiedEditMode();
  clearUnifiedTaskForm();
  const typeSelect = document.getElementById("unified-task-type");
  if (typeSelect) typeSelect.value = "account-warmup";
  const kindSelect = document.getElementById("unified-task-warmup-kind");
  if (kindSelect) kindSelect.value = mappedKind;
  const scopeSelect = document.getElementById("unified-task-warmup-scope");
  if (scopeSelect) scopeSelect.value = mappedKind === "api" ? "selected" : "all";
  const nameInput = document.getElementById("unified-task-warmup-name");
  if (nameInput) {
    const defaultLabel = mappedKind === "agy" ? "AGY" : mappedKind === "api" ? "API 预设" : "Codex OAuth";
    nameInput.value = `每日 05:00 预热 ${defaultLabel}`;
  }
  const timeEl = document.getElementById("unified-task-warmup-time");
  if (timeEl) timeEl.value = "05:00";
  updateUnifiedTaskTypeVisibility();
  showUnifiedTaskForm();
  setUnifiedCreateStatus("已预填 05:00 账号定时预热（周限 0% 会先刷新额度，仍为 0% 跳过），请确认后点击「创建任务」。", "info");
  nameInput?.focus();
  document.getElementById("unified-task-form-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
}

async function runUnifiedWorkflowTask(taskId) {
  if (!taskId) return;
  setUnifiedListStatus("正在触发工作流执行...", "info");
  try {
    const response = await requestJson(
      `/api/workflow-schedules/${encodeURIComponent(taskId)}/run`,
      { method: "POST" },
    );
    setUnifiedListStatus(response?.message || "工作流已触发，请稍后刷新查看结果。", "ok");
    await loadUnifiedTasks();
    window.setTimeout(loadUnifiedTasks, 8000);
  } catch (error) {
    setUnifiedListStatus(error?.message || "触发工作流执行失败。", "warn");
  }
}

async function toggleUnifiedWorkflowTask(taskId, enabled) {
  if (!taskId) return;
  try {
    await requestJson(`/api/workflow-schedules/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !enabled }),
    });
    setUnifiedListStatus(`已${enabled ? "停用" : "启用"}工作流定时任务。`, "ok");
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedListStatus(error?.message || "切换工作流定时任务失败。", "warn");
  }
}

// Crontab auto-continue tasks only support time edits.
async function editUnifiedTaskTimeCrontab(taskId, currentDueAt) {
  if (!taskId) return;
  const currentValue = formatUnifiedTaskLocalInputValue(currentDueAt);
  const nextValue = window.prompt("请输入新的发送时间（YYYY-MM-DDTHH:mm）", currentValue);
  if (nextValue === null) return;
  const dueAt = Date.parse(`${nextValue.trim()}:00`);
  if (!Number.isFinite(dueAt) || dueAt <= Date.now()) {
    setUnifiedListStatus("新的发送时间必须晚于当前时间。", "warn");
    return;
  }
  try {
    await requestJson(`/api/terminal/auto-continue-tasks/${encodeURIComponent(taskId)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ due_at: dueAt }),
    });
    setUnifiedListStatus("已更新定时任务时间。", "ok");
    await loadUnifiedTasks();
  } catch (error) {
    setUnifiedListStatus(error?.message || "更新定时任务失败。", "warn");
  }
}

// ---- Path browse dialog ----
let pathBrowseState = {
  currentPath: "",
  currentDisplayPath: "",
  selectedPath: "",
  selectedDisplayPath: "",
  onConfirm: null,
};

function openPathBrowseDialog(initialPath, onConfirm) {
  closePathBrowseDialog();
  pathBrowseState.onConfirm = onConfirm;
  pathBrowseState.selectedPath = initialPath || "";
  pathBrowseState.selectedDisplayPath = initialPath || "";
  pathBrowseState.currentPath = initialPath || "";
  pathBrowseState.currentDisplayPath = initialPath || "";

  const overlay = document.createElement("div");
  overlay.className = "path-browse-dialog-overlay";
  overlay.id = "path-browse-dialog-overlay";
  overlay.innerHTML = `
    <div class="path-browse-dialog" role="dialog" aria-label="选择工作目录">
      <div class="path-browse-dialog-header">
        <h3>选择目录</h3>
        <input class="text-input path-browse-dialog-path-input" id="path-browse-input" type="text" placeholder="相对路径，留空为根目录" autocomplete="off" spellcheck="false" />
      </div>
      <div class="path-browse-dialog-body" id="path-browse-body">
        <div class="meta-text" style="padding:8px 16px;">加载中...</div>
      </div>
      <div class="path-browse-dialog-footer">
        <span class="path-browse-selected-display" id="path-browse-selected-display"></span>
        <button class="button secondary" type="button" id="path-browse-cancel-btn">取消</button>
        <button class="button" type="button" id="path-browse-confirm-btn">确定</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  bindBackdropDismissal?.(overlay, () => {});

  document.getElementById("path-browse-cancel-btn").addEventListener("click", closePathBrowseDialog);
  document.getElementById("path-browse-confirm-btn").addEventListener("click", () => {
    const selected =
      pathBrowseState.selectedDisplayPath ||
      pathBrowseState.currentDisplayPath ||
      pathBrowseState.selectedPath ||
      pathBrowseState.currentPath;
    if (pathBrowseState.onConfirm) {
      pathBrowseState.onConfirm(selected);
    }
    closePathBrowseDialog();
  });

  const pathInput = document.getElementById("path-browse-input");
  pathInput.value = pathBrowseState.currentPath;
  pathInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      pathBrowseState.currentPath = pathInput.value.trim();
      loadPathBrowseDirectory(pathBrowseState.currentPath);
    }
  });

  loadPathBrowseDirectory(pathBrowseState.currentPath);
}

function closePathBrowseDialog() {
  const overlay = document.getElementById("path-browse-dialog-overlay");
  if (overlay) {
    overlay.remove();
  }
  pathBrowseState.onConfirm = null;
}

async function loadPathBrowseDirectory(relPath) {
  pathBrowseState.currentPath = relPath || "";
  pathBrowseState.currentDisplayPath = relPath || "";
  const body = document.getElementById("path-browse-body");
  const pathInput = document.getElementById("path-browse-input");
  const selectedDisplay = document.getElementById("path-browse-selected-display");
  if (!body) return;

  if (pathInput) {
    pathInput.value = pathBrowseState.currentPath;
  }

  body.innerHTML = '<div class="meta-text" style="padding:8px 16px;">加载中...</div>';

  try {
    const params = new URLSearchParams();
    if (pathBrowseState.currentPath) {
      params.set("path", pathBrowseState.currentPath);
    }
    const url = `/api/entries${params.toString() ? "?" + params.toString() : ""}`;
    const directory = await requestJson(url);

    pathBrowseState.currentPath = directory.path || "";
    pathBrowseState.currentDisplayPath = directory.display_path || pathBrowseState.currentPath || "/";
    if (pathInput) {
      pathInput.value = pathBrowseState.currentPath;
    }
    pathBrowseState.selectedPath = pathBrowseState.currentPath;
    pathBrowseState.selectedDisplayPath = pathBrowseState.currentDisplayPath;
    if (selectedDisplay) {
      selectedDisplay.textContent = pathBrowseState.currentDisplayPath;
    }

    const entries = Array.isArray(directory.entries) ? directory.entries : [];
    const dirs = entries.filter((e) => e.kind === "dir");
    const hasParent = directory.parent_path != null && directory.path !== "";

    let html = "";
    if (hasParent) {
      html += `<div class="path-browse-dialog-entry" data-kind="parent" data-path="${escapeHtml(directory.parent_path)}">
        <span class="path-browse-dialog-entry-icon">&#x2191;</span><span>..</span>
      </div>`;
    }
    if (dirs.length === 0) {
      html += '<div class="meta-text" style="padding:8px 16px;">此目录下没有子目录。</div>';
    } else {
      html += dirs
        .map(
          (entry) => `<div class="path-browse-dialog-entry" data-kind="dir" data-path="${escapeHtml(entry.path)}">
            <span class="path-browse-dialog-entry-icon">/</span><span>${escapeHtml(entry.name)}</span>
          </div>`,
        )
        .join("");
    }
    body.innerHTML = html;

    body.querySelectorAll(".path-browse-dialog-entry").forEach((el) => {
      el.addEventListener("click", () => {
        const entryPath = el.dataset.path || "";
        if (el.dataset.kind === "parent") {
          loadPathBrowseDirectory(entryPath);
        } else {
          loadPathBrowseDirectory(entryPath);
        }
      });
    });
  } catch (error) {
    body.innerHTML = `<div class="meta-text" style="padding:8px 16px;" data-tone="warn">读取目录失败：${escapeHtml(error?.message || String(error))}</div>`;
  }
}

function closeScheduledTasksWindow() {
  const currentSessionId = new URLSearchParams(window.location.search).get("terminal_session") || "";
  const params = new URLSearchParams();
  if (currentSessionId) params.set("session", currentSessionId);
  const fallbackUrl = `/terminal${params.toString() ? `?${params.toString()}` : ""}`;

  if (typeof window.WebClxAndroid?.closeScheduledTasksView === "function") {
    if (window.WebClxAndroid.closeScheduledTasksView() === true) return;
  }

  // Keep the button on the WebView/browser history path. Native Android back
  // uses MainActivity.onBackPressed; the bridge must not mask a failed back.
  const currentUrl = window.location.href;
  if (window.history.length > 1) {
    window.history.back();
    window.setTimeout(() => {
      if (window.location.href === currentUrl) {
        window.location.replace(fallbackUrl);
      }
    }, 250);
    return;
  }

  if (typeof window.WebClxAndroid?.goBack === "function") {
    try {
      if (window.WebClxAndroid.goBack() === true) return;
    } catch (_error) {
      // Fall through to the direct terminal fallback.
    }
  }
  if (typeof window.WebClxAndroid?.isSystemKeyboardVisible === "function") {
    window.location.replace(fallbackUrl);
    return;
  }
  window.close();
  if (window.closed) {
    return;
  }

  // Browsers can reject close() for a reused or restored named window.
  window.setTimeout(() => {
    if (!window.closed) {
      window.location.replace(fallbackUrl);
    }
  }, 0);
}

function initUnifiedTaskBindings() {
  document
    .getElementById("unified-task-type")
    ?.addEventListener("change", updateUnifiedTaskTypeVisibility);
  const targetModeEl = document.getElementById("unified-task-target-mode");
  targetModeEl?.addEventListener("change", updateUnifiedTargetModeVisibility);

  const scheduleModeEl = document.getElementById("unified-task-schedule-mode");
  scheduleModeEl?.addEventListener("change", updateUnifiedScheduleModeVisibility);
  document.querySelectorAll("[data-unified-schedule-mode]").forEach((button) => {
    button.addEventListener("click", () => {
      if (!scheduleModeEl) return;
      scheduleModeEl.value = button.dataset.unifiedScheduleMode || "delay";
      updateUnifiedScheduleModeVisibility();
    });
  });
  document.querySelectorAll("[data-unified-weekdays-preset]").forEach((button) => {
    button.addEventListener("click", () => {
      const preset = button.dataset.unifiedWeekdaysPreset;
      if (preset === "workdays") {
        setUnifiedSelectedRepeatWeekdays([1, 2, 3, 4, 5]);
      } else if (preset === "everyday") {
        setUnifiedSelectedRepeatWeekdays([1, 2, 3, 4, 5, 6, 0]);
      }
      updateUnifiedScheduleSummary();
    });
  });
  [
    "unified-task-delay-value",
    "unified-task-delay-unit",
    "unified-task-datetime",
    "unified-task-repeat-time",
    "unified-task-interval-start",
    "unified-task-repeat-weekdays",
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", updateUnifiedScheduleSummary);
    el.addEventListener("change", updateUnifiedScheduleSummary);
  });
  document.getElementById("unified-task-form-card")?.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const target = event.target;
    if (target instanceof HTMLTextAreaElement) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) {
      event.preventDefault();
    }
  });
  document
    .getElementById("unified-task-preset-kind")
    ?.addEventListener("change", () => populateUnifiedPresetSelect());
  document
    .getElementById("unified-task-preset-schedule-type")
    ?.addEventListener("change", updateUnifiedPresetScheduleVisibility);
  document
    .getElementById("unified-task-workflow-schedule-type")
    ?.addEventListener("change", updateUnifiedWorkflowScheduleVisibility);
  document
    .getElementById("unified-task-codex-schedule-type")
    ?.addEventListener("change", updateUnifiedCodexScheduleVisibility);
  document
    .getElementById("unified-task-warmup-kind")
    ?.addEventListener("change", () => populateUnifiedWarmupAccounts([]));
  document
    .getElementById("unified-task-warmup-scope")
    ?.addEventListener("change", () => populateUnifiedWarmupAccounts());
  document
    .getElementById("unified-task-warmup-schedule-type")
    ?.addEventListener("change", updateUnifiedWarmupScheduleVisibility);
  document
    .getElementById("account-warmup-schedule-btn")
    ?.addEventListener("click", openUnifiedAccountWarmupFromToolbar);

  document.getElementById("unified-task-create-btn")?.addEventListener("click", createUnifiedTask);
  document.getElementById("unified-task-new-btn")?.addEventListener("click", () => {
    // Start fresh: exit any active edit, reset the form, then reveal it.
    exitUnifiedEditMode();
    clearUnifiedTaskForm();
    updateUnifiedTaskTypeVisibility();
    showUnifiedTaskForm();
    setUnifiedCreateStatus("填写任务信息后点击「创建任务」。", "muted");
    document
      .getElementById(
        unifiedTaskIsPresetTest()
          ? "unified-task-preset-name"
          : unifiedTaskIsWorkflow()
            ? "unified-task-workflow-name"
            : unifiedTaskIsCodexExec()
              ? "unified-task-codex-name"
              : unifiedTaskIsAccountWarmup()
                ? "unified-task-warmup-name"
                : "unified-task-text",
      )
      ?.focus();
    document.getElementById("unified-task-form-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
  });
  document.getElementById("unified-task-clear-btn")?.addEventListener("click", () => {
    // In edit mode the secondary button cancels editing; otherwise it clears.
    if (unifiedTaskState.editTaskId) {
      exitUnifiedEditMode();
      clearUnifiedTaskForm();
      hideUnifiedTaskForm();
      setUnifiedCreateStatus("已取消编辑。", "muted");
    } else {
      clearUnifiedTaskForm();
      hideUnifiedTaskForm();
      setUnifiedCreateStatus("已清空表单。", "muted");
    }
  });
  document.getElementById("unified-task-refresh")?.addEventListener("click", loadUnifiedTasks);
  document.getElementById("unified-task-delivery-toggle")?.addEventListener("click", () => {
    unifiedTaskState.showDeliveryRecords = !unifiedTaskState.showDeliveryRecords;
    renderUnifiedTaskTable();
    updateUnifiedTaskListStatus();
  });
  document.querySelectorAll("[data-unified-task-view]").forEach((button) => {
    button.addEventListener("click", () => setUnifiedTaskView(button.dataset.unifiedTaskView));
  });
  document.getElementById("scheduled-tasks-window-close")?.addEventListener("click", () => {
    closeScheduledTasksWindow();
  });
  document.getElementById("scheduled-tasks-dialog-close")?.addEventListener("click", () => {
    document.getElementById("terminal-scheduled-tasks-dialog")?.close();
  });
  document.getElementById("terminal-scheduled-tasks-close")?.addEventListener("click", (event) => {
    event.preventDefault();
    document.getElementById("terminal-scheduled-tasks-dialog")?.close();
  });
  document.getElementById("unified-task-workdir-browse")?.addEventListener("click", () => {
    const input = document.getElementById("unified-task-workdir");
    openPathBrowseDialog(input?.value || "", (selectedPath) => {
      if (input) {
        input.value = selectedPath;
      }
    });
  });

  const taskListEl = document.getElementById("unified-task-list");
  taskListEl?.addEventListener("click", (event) => {
    const runButton = event.target.closest?.(".unified-task-run");
    if (runButton) {
      if (runButton.dataset.source === "workflow") {
        runUnifiedWorkflowTask(runButton.dataset.taskId || "");
      } else {
        runUnifiedPresetTestTask(runButton.dataset.taskId || "");
      }
      return;
    }
    const runNowButton = event.target.closest?.(".unified-task-run-now");
    if (runNowButton) {
      runUnifiedTaskNow(runNowButton.dataset.taskId || "");
      return;
    }
    const toggleButton = event.target.closest?.(".unified-task-toggle");
    if (toggleButton) {
      if (toggleButton.dataset.source === "workflow") {
        toggleUnifiedWorkflowTask(
          toggleButton.dataset.taskId || "",
          toggleButton.dataset.enabled === "true",
        );
      } else {
        toggleUnifiedPresetTestTask(
          toggleButton.dataset.taskId || "",
          toggleButton.dataset.enabled === "true",
        );
      }
      return;
    }
    const editButton = event.target.closest?.(".unified-task-edit");
    if (editButton) {
      editUnifiedTask(
        editButton.dataset.source || "server",
        editButton.dataset.taskId || "",
        Number(editButton.dataset.dueAt || 0),
      );
      return;
    }
    const cancelButton = event.target.closest?.(".unified-task-cancel");
    if (!cancelButton) return;
    cancelUnifiedTaskBySource(cancelButton.dataset.source || "server", cancelButton.dataset.taskId || "");
  });

  taskListEl?.addEventListener("dblclick", (event) => {
    // 忽略点击在按钮、输入框、链接等交互元素上的双击
    if (event.target.closest("button, input, select, textarea, a")) {
      return;
    }
    const row = event.target.closest("tr[data-task-id]");
    if (!row) return;
    const taskId = row.dataset.taskId;
    const task = findUnifiedTask(taskId);
    if (!task) return;
    // 双击该消息等同于编辑
    if (task.editable) {
      editUnifiedTask(task.source || "server", task.taskId, Number(task.dueAt || 0));
    }
  });

  updateUnifiedTargetModeVisibility();
  updateUnifiedScheduleModeVisibility();
  updateUnifiedTaskTypeVisibility();

  document
    .getElementById("terminal-scheduled-tasks-dialog")
    ?.addEventListener("close", stopUnifiedTaskRemainingTimer);
}

// Initialize when DOM is ready
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", () => {
    initUnifiedTaskBindings();
  });
} else {
  initUnifiedTaskBindings();
}
