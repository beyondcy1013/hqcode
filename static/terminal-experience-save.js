const TERMINAL_EXPERIENCE_SAVE_DELAY_MS = 3000;
const TERMINAL_EXPERIENCE_SAVE_GRACE_MS = 6000;
const TERMINAL_CLOSE_GRACE_MS = 5000;
const TERMINAL_RECENTLY_CLOSED_STORAGE_KEY = "webclx:recently-closed-terminals";
const TERMINAL_RECENTLY_CLOSED_MAX = 20;
const TERMINAL_LIFECYCLE_HISTORY_STORAGE_KEY = "webclx:terminal-lifecycle-history";
const TERMINAL_LIFECYCLE_HISTORY_MAX = 500;

function normalizeLifecycleTimestampMs(value) {
  if (value === null || value === undefined || value === "") {
    return 0;
  }
  if (typeof value === "number" || /^\s*\d+(?:\.\d+)?\s*$/.test(String(value))) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) {
      return 0;
    }
    return num < 1e11 ? Math.round(num * 1000) : Math.round(num);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
}

function resolveLifecycleDisplayPath(entry = {}) {
  return String(entry.displayPath ?? entry.display_path ?? entry.cwd ?? entry.path ?? "").trim();
}

function normalizeLifecycleAgentProgram(raw) {
  const normalized = String(raw || "").trim().toLowerCase().split("/").pop() || "";
  if (normalized === "antigravity") return "agy";
  if (normalized === "qodercli" || normalized === "qoderclicn") return "qoder";
  return [
    "codex",
    "cdx",
    "claude",
    "agy",
    "codebuddy",
    "devin",
    "cline",
    "opencode",
    "codearts",
    "qoder",
    "zcode",
  ].includes(normalized)
    ? normalized
    : "";
}

function inferTerminalLifecycleAgentProgram(command) {
  const raw = String(command || "").trim();
  if (!raw) {
    return "";
  }
  let effective = raw;
  const runSeparatorMatch = raw.match(/(?:^|\s)--\s+(.+)$/);
  if (runSeparatorMatch && /^\s*(?:\S+\/)?webclx\s+run\b/i.test(raw)) {
    effective = runSeparatorMatch[1].trim();
  }
  const firstToken = effective.split(/\s+/, 1)[0]?.replace(/^['"]|['"]$/g, "") || "";
  return normalizeLifecycleAgentProgram(firstToken);
}

function normalizeTerminalLifecycleEntry(entry = {}) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const id = String(entry.id || entry.terminal_id || entry.sessionId || entry.session_id || "").trim();
  const resumeId = String(entry.resumeId ?? entry.resume_id ?? entry.agent_session_id ?? "").trim();
  const name = String(entry.name || entry.terminal_name || entry.terminalName || "").trim();
  if (!id && !resumeId && !name) {
    return null;
  }
  const openedAt = normalizeLifecycleTimestampMs(
    entry.openedAt ?? entry.opened_at ?? entry.created_at ?? entry.createdAt,
  );
  const closedAt = normalizeLifecycleTimestampMs(entry.closedAt ?? entry.closed_at);
  const updatedAt = Math.max(
    normalizeLifecycleTimestampMs(entry.updatedAt ?? entry.updated_at),
    closedAt,
    openedAt,
  );
  const rawStatus = String(entry.status || entry.state || "").trim().toLowerCase();
  const status = closedAt > 0
    ? (rawStatus === "closing" ? "closing" : "closed")
    : (rawStatus || "open");
  const command = String(entry.command ?? entry.agent_session_command ?? entry.resume_command ?? "").trim();
  const agentProgram = normalizeLifecycleAgentProgram(entry.agentProgram ?? entry.agent_program)
    || inferTerminalLifecycleAgentProgram(command);
  return {
    id,
    name,
    path: String(entry.path ?? "").trim(),
    displayPath: resolveLifecycleDisplayPath(entry),
    resumeId,
    command,
    agentProgram,
    openedAt,
    closedAt,
    updatedAt,
    status,
  };
}

function readTerminalLifecycleHistory() {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return [];
    }
    const raw = window.localStorage.getItem(TERMINAL_LIFECYCLE_HISTORY_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    return (Array.isArray(parsed) ? parsed : [])
      .map((item) => normalizeTerminalLifecycleEntry(item))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function writeTerminalLifecycleHistory(entries) {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return [];
    }
    const normalized = (Array.isArray(entries) ? entries : [])
      .map((item) => normalizeTerminalLifecycleEntry(item))
      .filter(Boolean)
      .sort((left, right) => {
        const leftTime = Math.max(left.closedAt || 0, left.openedAt || 0, left.updatedAt || 0);
        const rightTime = Math.max(right.closedAt || 0, right.openedAt || 0, right.updatedAt || 0);
        return rightTime - leftTime;
      })
      .slice(0, TERMINAL_LIFECYCLE_HISTORY_MAX);
    window.localStorage.setItem(TERMINAL_LIFECYCLE_HISTORY_STORAGE_KEY, JSON.stringify(normalized));
    return normalized;
  } catch {
    return [];
  }
}

function findTerminalLifecycleIndex(list, entry = {}) {
  const id = String(entry.id || entry.terminal_id || "").trim();
  const resumeId = String(entry.resumeId ?? entry.resume_id ?? entry.agent_session_id ?? "").trim();
  const name = String(entry.name || entry.terminal_name || "").trim();
  if (id) {
    const byId = list.findIndex((item) => item.id && item.id === id);
    if (byId >= 0) return byId;
  }
  if (resumeId) {
    const byResume = list.findIndex((item) => item.resumeId && item.resumeId === resumeId);
    if (byResume >= 0) return byResume;
  }
  if (!id && name) {
    return list.findIndex((item) => item.name && item.name === name);
  }
  return -1;
}

function recordOpenedTerminalLifecycle(sessionLike = {}) {
  const incoming = normalizeTerminalLifecycleEntry(sessionLike);
  if (!incoming) {
    return null;
  }
  const existingList = readTerminalLifecycleHistory();
  const matchIndex = findTerminalLifecycleIndex(existingList, incoming);
  const previous = matchIndex >= 0 ? existingList[matchIndex] : {};
  const openedAt =
    (previous.openedAt > 0 && incoming.openedAt > 0
      ? Math.min(previous.openedAt, incoming.openedAt)
      : previous.openedAt || incoming.openedAt) || Date.now();
  const nextEntry = normalizeTerminalLifecycleEntry({
    id: incoming.id || previous.id,
    name: incoming.name || previous.name,
    path: incoming.path || previous.path,
    displayPath: incoming.displayPath || previous.displayPath,
    resumeId: incoming.resumeId || previous.resumeId,
    command: incoming.command || previous.command,
    agentProgram: incoming.agentProgram || previous.agentProgram,
    openedAt,
    closedAt: 0,
    updatedAt: Math.max(openedAt, Date.now()),
    status: "open",
  });
  const rest = matchIndex >= 0
    ? existingList.filter((_, index) => index !== matchIndex)
    : existingList;
  writeTerminalLifecycleHistory([nextEntry, ...rest]);
  return nextEntry;
}

function updateTerminalLifecycleMetadata(sessionLike = {}) {
  const incoming = normalizeTerminalLifecycleEntry(sessionLike);
  if (!incoming) {
    return null;
  }
  const existingList = readTerminalLifecycleHistory();
  const matchIndex = findTerminalLifecycleIndex(existingList, incoming);
  const previous = matchIndex >= 0 ? existingList[matchIndex] : {};
  const openedAt = previous.openedAt || incoming.openedAt || Date.now();
  const closedAt = previous.closedAt || incoming.closedAt || 0;
  const status = closedAt > 0 ? (previous.status || incoming.status || "closed") : "open";
  const nextEntry = normalizeTerminalLifecycleEntry({
    id: incoming.id || previous.id,
    name: incoming.name || previous.name,
    path: incoming.path || previous.path,
    displayPath: incoming.displayPath || previous.displayPath,
    resumeId: incoming.resumeId || previous.resumeId,
    command: incoming.command || previous.command,
    agentProgram: incoming.agentProgram || previous.agentProgram,
    openedAt,
    closedAt,
    updatedAt: Date.now(),
    status,
  });
  const rest = matchIndex >= 0
    ? existingList.filter((_, index) => index !== matchIndex)
    : existingList;
  writeTerminalLifecycleHistory([nextEntry, ...rest]);
  return nextEntry;
}

function recordClosedTerminalLifecycle(sessionLike = {}) {
  const incoming = normalizeTerminalLifecycleEntry(sessionLike);
  if (!incoming) {
    return null;
  }
  const existingList = readTerminalLifecycleHistory();
  const matchIndex = findTerminalLifecycleIndex(existingList, incoming);
  const previous = matchIndex >= 0 ? existingList[matchIndex] : {};
  const openedAt = previous.openedAt || incoming.openedAt || 0;
  const closedAt = incoming.closedAt || Date.now();
  const nextEntry = normalizeTerminalLifecycleEntry({
    id: incoming.id || previous.id,
    name: incoming.name || previous.name,
    path: incoming.path || previous.path,
    displayPath: incoming.displayPath || previous.displayPath,
    resumeId: incoming.resumeId || previous.resumeId,
    command: incoming.command || previous.command,
    agentProgram: incoming.agentProgram || previous.agentProgram,
    openedAt,
    closedAt,
    updatedAt: Math.max(closedAt, openedAt, Date.now()),
    status: incoming.status === "closing" ? "closing" : "closed",
  });
  const rest = matchIndex >= 0
    ? existingList.filter((_, index) => index !== matchIndex)
    : existingList;
  writeTerminalLifecycleHistory([nextEntry, ...rest]);
  return nextEntry;
}

function reopenTerminalLifecycleEntry(sessionId, sessionLike = {}) {
  const targetId = String(sessionId || sessionLike?.id || "").trim();
  const resumeId = String(sessionLike?.resumeId ?? sessionLike?.resume_id ?? "").trim();
  const existingList = readTerminalLifecycleHistory();
  const matchIndex = findTerminalLifecycleIndex(existingList, { id: targetId, resumeId });
  if (matchIndex < 0 && !targetId) {
    return null;
  }
  const previous = matchIndex >= 0 ? existingList[matchIndex] : {};
  const openedAt = previous.openedAt
    || normalizeLifecycleTimestampMs(sessionLike?.openedAt ?? sessionLike?.created_at ?? sessionLike?.createdAt)
    || Date.now();
  const nextEntry = normalizeTerminalLifecycleEntry({
    id: targetId || previous.id,
    name: String(sessionLike?.name || previous.name || "").trim(),
    path: String(sessionLike?.path ?? previous.path ?? "").trim(),
    displayPath: resolveLifecycleDisplayPath(sessionLike) || previous.displayPath || "",
    resumeId: resumeId || previous.resumeId || "",
    command: String(sessionLike?.command || previous.command || "").trim(),
    agentProgram: String(sessionLike?.agentProgram || previous.agentProgram || "").trim(),
    openedAt,
    closedAt: 0,
    updatedAt: Date.now(),
    status: "open",
  });
  const rest = matchIndex >= 0
    ? existingList.filter((_, index) => index !== matchIndex)
    : existingList;
  writeTerminalLifecycleHistory([nextEntry, ...rest]);
  return nextEntry;
}

globalThis.WebClxTerminalLifecycle = {
  readTerminalLifecycleHistory,
  writeTerminalLifecycleHistory,
  recordOpenedTerminalLifecycle,
  updateTerminalLifecycleMetadata,
  recordClosedTerminalLifecycle,
  reopenTerminalLifecycleEntry,
  normalizeLifecycleTimestampMs,
};

function readRecentlyClosedTerminals() {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return [];
    }
    const raw = window.localStorage.getItem(TERMINAL_RECENTLY_CLOSED_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item) => item && typeof item === "object" && (item.id || item.name))
      : [];
  } catch {
    return [];
  }
}

function writeRecentlyClosedTerminals(entries) {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return;
    }
    const normalized = (Array.isArray(entries) ? entries : [])
      .filter((item) => item && typeof item === "object" && (item.id || item.name))
      .slice(0, TERMINAL_RECENTLY_CLOSED_MAX);
    window.localStorage.setItem(TERMINAL_RECENTLY_CLOSED_STORAGE_KEY, JSON.stringify(normalized));
  } catch {
    // Keep working even if localStorage is unavailable.
  }
}

function rememberRecentlyClosedTerminal(entry = {}) {
  const id = String(entry.id || entry.session_id || "").trim();
  const name = String(entry.name || entry.terminal_name || "").trim();
  if (!id && !name) {
    return null;
  }
  const existingList = readRecentlyClosedTerminals();
  const previous = existingList.find((item) => (id && item.id === id) || (!id && item.name === name)) || {};
  const openedAt = normalizeLifecycleTimestampMs(
    entry.openedAt ?? entry.opened_at ?? entry.created_at ?? entry.createdAt ?? previous.openedAt,
  );
  const closedAt = normalizeLifecycleTimestampMs(entry.closedAt ?? entry.closed_at) || Date.now();
  const command = String(entry.command ?? entry.resume_command ?? previous.command ?? "").trim();
  const agentProgram = normalizeLifecycleAgentProgram(
    entry.agentProgram ?? entry.agent_program ?? previous.agentProgram,
  ) || inferTerminalLifecycleAgentProgram(command);
  const nextEntry = {
    id: id || previous.id || "",
    name: name || previous.name || "",
    path: String(entry.path ?? previous.path ?? "").trim(),
    displayPath: String(entry.displayPath ?? entry.display_path ?? previous.displayPath ?? "").trim(),
    resumeId: String(entry.resumeId ?? entry.resume_id ?? previous.resumeId ?? "").trim(),
    command,
    agentProgram,
    state: entry.state || previous.state || "closing",
    openedAt,
    closedAt,
  };
  const filtered = existingList.filter((item) => (id ? item.id !== id : item.name !== name));
  writeRecentlyClosedTerminals([nextEntry, ...filtered]);
  recordClosedTerminalLifecycle({
    ...nextEntry,
    created_at: entry.created_at,
  });
  return nextEntry;
}

function removeRecentlyClosedTerminal(sessionId, terminalName = "") {
  const id = String(sessionId || "").trim();
  const name = String(terminalName || "").trim();
  const existingList = readRecentlyClosedTerminals();
  const nextList = existingList.filter((item) => {
    if (id && item.id === id) {
      return false;
    }
    if (!id && name && item.name === name) {
      return false;
    }
    return true;
  });
  writeRecentlyClosedTerminals(nextList);
}

function latestRecentlyClosedTerminal() {
  const list = readRecentlyClosedTerminals();
  return list[0] || null;
}

function isUndoCloseTerminalShortcut(event) {
  if (!event || event.defaultPrevented) {
    return false;
  }
  if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey) {
    return false;
  }
  const key = String(event.key || "").toLowerCase();
  const code = String(event.code || "");
  return key === "z" || code === "KeyZ";
}

function restoredTerminalNameCandidateForAttempt(terminalName, attempt, freshTerminalName = "") {
  if (typeof restoredTerminalNameForAttempt === "function") {
    return restoredTerminalNameForAttempt(terminalName, attempt, freshTerminalName);
  }
  const restoredTerminalName = String(terminalName || "").trim();
  if (attempt <= 1) {
    return restoredTerminalName;
  }
  const freshName = String(freshTerminalName || "").trim();
  const freshAutoMatch = freshName.match(/^(.*?)([_#])\d+$/);
  if (!freshAutoMatch || !restoredTerminalName.startsWith(freshAutoMatch[1])) {
    return `${restoredTerminalName}${attempt}`;
  }
  const restoredTail = restoredTerminalName.slice(freshAutoMatch[1].length);
  const restoredAutoMatch = restoredTail.match(/^[_#]\d+(?=$|[_\s])/);
  if (!restoredAutoMatch) {
    return `${restoredTerminalName}${attempt}`;
  }
  const suffix = restoredTail
    .slice(restoredAutoMatch[0].length)
    .replace(/^[_#\s]+/, "")
    .replace(/([_#])(\d+)(?=$|[_\s])/g, "$1n$2");
  return suffix ? `${freshName}_${suffix}` : freshName;
}

function isTerminalRestoreNameConflictError(error) {
  if (typeof isRestoredTerminalNameConflict === "function") {
    return isRestoredTerminalNameConflict(error);
  }
  const message = String(error?.message || error || "");
  return message.includes("名称") && (message.includes("已存在") || message.includes("自动编号已被"));
}

async function renameRestoredTerminalSession(session, requestedPath, terminalName) {
  if (typeof renameFreshTerminalForRestore === "function") {
    return renameFreshTerminalForRestore(session, requestedPath, terminalName);
  }
  const restoredTerminalName = String(terminalName || "").trim();
  if (!session?.id || !restoredTerminalName || restoredTerminalName === session.name) {
    return session;
  }
  const maxAttempts = 8;
  const fallbackName = restoredTerminalNameCandidateForAttempt(restoredTerminalName, 2, session.name);
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidateName = restoredTerminalNameCandidateForAttempt(
      restoredTerminalName,
      attempt,
      session.name,
    );
    if (candidateName === session.name) {
      return session;
    }
    try {
      const renamedSession = await requestJson(
        `/api/terminal/sessions/${encodeURIComponent(session.id)}`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            path: session.path || requestedPath,
            name: candidateName,
          }),
        },
      );
      if (typeof announceSessionMutation === "function") {
        announceSessionMutation("renamed", renamedSession);
      }
      return renamedSession;
    } catch (error) {
      if (!isTerminalRestoreNameConflictError(error)) {
        throw error;
      }
      if (
        attempt > 1 &&
        candidateName === fallbackName &&
        fallbackName !== `${restoredTerminalName}${attempt}`
      ) {
        return session;
      }
    }
  }
  return session;
}

async function resolveClosedTerminalReloadInfo(entry = {}) {
  let resumeId = String(entry.resumeId || entry.resume_id || "").trim();
  let command = String(entry.command || entry.resume_command || "").trim();
  let path = String(entry.path || "").trim();
  let name = String(entry.name || entry.terminal_name || "").trim();

  if ((!command || !path) && typeof requestJson === "function") {
    try {
      const response = await requestJson("/api/terminal/resume-archives");
      const archives = Array.isArray(response?.archives) ? response.archives : [];
      if (typeof state !== "undefined" && Array.isArray(state?.resumeArchives)) {
        state.resumeArchives = archives;
      }
      const matched = archives.find((archive) => {
        const archiveResume = String(archive?.resume_id || archive?.resumeId || "").trim();
        const archiveName = String(archive?.terminal_name || archive?.terminalName || "").trim();
        if (resumeId && archiveResume === resumeId) {
          return true;
        }
        return Boolean(name && archiveName === name);
      });
      if (matched) {
        resumeId = resumeId || String(matched.resume_id || matched.resumeId || "").trim();
        command = command || String(matched.command || "").trim();
        path = path || String(matched.cwd || matched.working_dir || matched.path || "").trim();
        name = name || String(matched.terminal_name || matched.terminalName || "").trim();
      }
    } catch {
      // Fall back to the locally remembered entry when archive fetch fails.
    }
  }

  if (!command && resumeId) {
    command = typeof resumeCommandFromId === "function"
      ? resumeCommandFromId(resumeId)
      : `codex resume ${resumeId}`;
  }

  return {
    id: String(entry.id || "").trim(),
    name,
    path,
    resumeId,
    command,
  };
}

function terminalExperienceSavePrompt(session = {}, { closeAfterSave = true } = {}) {
  const sessionId = session?.id || "";
  const encodedId = typeof encodeURIComponent === "function" ? encodeURIComponent(sessionId) : sessionId;
  const closeCmd = sessionId
    ? `webclx terminal close "${sessionId}" || curl -s -X POST -H "X-WebClx-Local-Token: \${WEBCLX_LOCAL_API_TOKEN:-$(cat ~/.webclx-local-api-token 2>/dev/null)}" "http://127.0.0.1:11111/api/terminal/sessions/${encodedId}/close"`
    : `webclx terminal close || curl -s -X POST -H "X-WebClx-Local-Token: \${WEBCLX_LOCAL_API_TOKEN:-$(cat ~/.webclx-local-api-token 2>/dev/null)}" "http://127.0.0.1:11111/api/terminal/sessions/close"`;
  const completion = closeAfterSave
    ? `完成后立即关闭本终端：${closeCmd}`
    : "完成后汇报结果，保持本终端打开，不要关闭。";
  return `[经验落盘] 仅当本次存在可复用的运维/部署/环境约束、隐蔽踩坑根因或旧规则纠偏时，落盘到 .agents/skills/<项目名>-ops/SKILL.md（已有不同名运维技能则改名为 <项目名>-ops 并同步 name；无则新建含 name/description）。一次性功能改动、常规排查流水账不落盘。写法：只记关键字与反查指路（详文另存文档，此处留索引），与旧条冲突时直接覆盖更新。有变更时用 skill-bidirectional-sync 同步各 Agent；无值得落盘的经验则跳过。${completion}`;
}

const TERMINAL_EXPERIENCE_SAVE_PROMPT = terminalExperienceSavePrompt();

async function sendTerminalExperienceSave(event) {
  const button = event.currentTarget;
  if (button.disabled) return;
  const sessionId = state.activeSessionId;
  const session = state.sessions.find((item) => item.id === sessionId);
  if (!session || !isTerminalConnected()) {
    setTerminalToolsStatus("当前终端尚未连接。", "warn");
    return;
  }
  button.disabled = true;
  setTerminalToolsStatus("正在发送经验落盘要求…", "info");
  try {
    const sent = await sendTerminalAutoTypedInput(
      terminalExperienceSavePrompt(session, { closeAfterSave: false }),
      { sessionId, throwOnError: true },
    );
    if (!sent) throw new Error("经验落盘要求未发送。");
    setTerminalToolsStatus("已发送经验落盘要求", "ok");
    updateStatus(`已向终端“${session.name || sessionId}”发送经验落盘要求。`, "ok");
    closeTerminalToolsMenu();
  } catch (error) {
    setTerminalToolsStatus(error?.message || "经验落盘要求发送失败。", "warn");
  } finally {
    button.disabled = false;
  }
}

function terminalExperienceSaveDialogRefs() {
  return {
    dialog: document.getElementById("terminal-experience-save-dialog"),
    form: document.getElementById("terminal-experience-save-form"),
    title: document.getElementById("terminal-experience-save-title"),
    countdown: document.getElementById("terminal-experience-save-countdown"),
    status: document.getElementById("terminal-experience-save-status"),
    yes: document.getElementById("terminal-experience-save-yes"),
    no: document.getElementById("terminal-experience-save-no"),
    cancel: document.getElementById("terminal-experience-save-cancel"),
  };
}

function setTerminalExperienceSaveStatus(refs, message, tone = "muted") {
  if (!refs.status) return;
  refs.status.textContent = message;
  refs.status.dataset.tone = tone;
  refs.status.hidden = !message;
}

function scheduleTerminalExperienceSave(session, { delayMs = TERMINAL_EXPERIENCE_SAVE_DELAY_MS } = {}) {
  const parsedDelay = Number(delayMs);
  const effectiveDelayMs = Math.max(
    1000,
    Number.isFinite(parsedDelay) ? parsedDelay : TERMINAL_EXPERIENCE_SAVE_DELAY_MS,
  );
  return requestJson("/api/terminal/scheduled-inputs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      session_id: session.id,
      text: terminalExperienceSavePrompt(session),
      due_at: Date.now() + effectiveDelayMs,
      label: "经验落盘",
      send_enter: true,
      task_type: "agent_message",
      terminal_mode: "existing",
      repeat_interval_millis: 0,
    }),
  });
}

function cancelScheduledTerminalExperienceSave(taskId) {
  const normalizedId = String(taskId || "").trim();
  if (!normalizedId || typeof requestJson !== "function") {
    return Promise.resolve(false);
  }
  return requestJson(`/api/terminal/scheduled-inputs/${encodeURIComponent(normalizedId)}`, {
    method: "DELETE",
  }).then(() => true, () => false);
}

function reportTerminalExperienceSaveOutcome(confirmation, report) {
  confirmation.experienceResult?.then((outcome) => {
    if (outcome.experienceScheduled) report("已登记经验落盘指令。", "ok");
    else if (outcome.error) report(`经验落盘指令登记结果未确认：${outcome.error}。请核查定时任务，勿重复发送。`, "warn");
  });
}

async function confirmTerminalExperienceSaveAndHide(session) {
  const refs = terminalExperienceSaveDialogRefs();
  if (!refs.dialog || !refs.yes || !refs.no || !session?.id) {
    return { shouldHide: false, shouldClose: false, action: "cancel", experienceScheduled: false, error: "隐藏终端确认窗口不可用。" };
  }
  if (refs.dialog.open) return { shouldHide: false, shouldClose: false, action: "cancel" };

  return new Promise((resolve) => {
    const attempt = {
      timer: null,
      deadline: Date.now() + 10000,
      settled: false,
    };

    // outcome: "yes" = 落盘并隐藏, "no" = 正常关闭, "cancel" = 中止操作
    const finishYes = () => settle("yes");
    const finishNo = () => settle("no");
    const finishCancel = () => settle("cancel");

    const handleFormCancel = (event) => {
      event.preventDefault();
      finishCancel();
    };

    const handleWindowKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finishCancel();
      }
    };

    const settle = (outcome) => {
      if (attempt.settled) return;
      attempt.settled = true;
      window.clearInterval(attempt.timer);
      window.removeEventListener("keydown", handleWindowKeyDown);
      refs.dialog.removeEventListener("close", finishNo);
      refs.dialog.removeEventListener("cancel", handleFormCancel);
      refs.form?.removeEventListener("submit", handleFormCancel);
      refs.yes.removeEventListener("click", finishYes);
      refs.no.removeEventListener("click", finishNo);
      refs.cancel?.removeEventListener("click", finishCancel);

      // Cancel: aborts entirely; no change, no close, no hide.
      if (outcome === "cancel") {
        if (refs.dialog.open) refs.dialog.close("cancel");
        resolve({ shouldHide: false, shouldClose: false, action: "cancel" });
        return;
      }

      if (refs.dialog.open) refs.dialog.close(outcome);

      if (outcome === "yes") {
        // "是"：需要长时间后台处理经验落盘，转入隐藏终端并在落盘后自毁关闭
        const experienceResult = Promise.resolve().then(() => scheduleTerminalExperienceSave(session)).then(
          () => ({ experienceScheduled: true, error: "" }),
          (error) => ({ experienceScheduled: false, error: error?.message || "经验落盘指令排程失败。" }),
        );
        resolve({
          shouldHide: true,
          shouldClose: false,
          action: "save_and_hide",
          experienceResult,
        });
      } else {
        // "否" 或超时：无需经验落盘，正常关闭终端
        resolve({
          shouldHide: false,
          shouldClose: true,
          action: "close",
        });
      }
    };

    const tick = () => {
      const remaining = Math.max(0, Math.ceil((attempt.deadline - Date.now()) / 1000));
      if (refs.countdown) refs.countdown.textContent = `${remaining} 秒后默认直接关闭`;
      if (remaining === 0) finishNo();
    };

    window.addEventListener("keydown", handleWindowKeyDown);
    refs.dialog.addEventListener("close", finishNo);
    refs.dialog.addEventListener("cancel", handleFormCancel);
    refs.form?.addEventListener("submit", handleFormCancel);
    if (refs.title) refs.title.textContent = `结束终端"${session.name || session.id}"`;
    setTerminalExperienceSaveStatus(refs, "");
    refs.yes.disabled = false;
    refs.no.disabled = false;
    if (refs.cancel) refs.cancel.disabled = false;
    tick();
    attempt.timer = window.setInterval(tick, 250);
    if (typeof refs.dialog.show === "function") {
      refs.dialog.show();
    } else {
      refs.dialog.showModal();
    }
    refs.no?.focus();
    refs.yes.addEventListener("click", finishYes);
    refs.no.addEventListener("click", finishNo);
    refs.cancel?.addEventListener("click", finishCancel);
  });
}

