// Terminal session list loading, search, create, rename, and delete actions for the home page.
// Loaded before app.js; functions run after app.js globals are initialized.

const homePendingLifecycleMutations = new Map();
const homeRecentSettledLifecycleMutations = new Map();
let homeInFlightSessionLoads = 0;

function homeLifecyclePendingMutation(sessionId, action = "") {
  const entry = homePendingLifecycleMutations.get(String(sessionId || "").trim());
  return entry && (!action || entry.action === action) ? entry : null;
}

function beginHomeLifecycleMutation(session, action) {
  const sessionId = String(session?.id || "").trim();
  if (!sessionId) {
    return null;
  }
  homeRecentSettledLifecycleMutations.delete(sessionId);
  const mutation = {
    token: {},
    action,
    sessionId,
    previous: { ...session },
    hadSessions: Array.isArray(state.sessions) && state.sessions.some((item) => item.id === sessionId),
    hadDirectorySessions:
      Array.isArray(state.directorySessions) && state.directorySessions.some((item) => item.id === sessionId),
    previousPreferredSessionId: state.preferredSessionId || "",
    previousDirectorySessionId: state.directorySessionId || "",
    promise: null,
  };
  homePendingLifecycleMutations.set(sessionId, mutation);
  return mutation;
}

function finishHomeLifecycleMutation(mutation, { recordSettled = true } = {}) {
  if (!mutation) {
    return;
  }
  const entry = homeLifecyclePendingMutation(mutation.sessionId);
  if (entry?.token === mutation.token) {
    homePendingLifecycleMutations.delete(mutation.sessionId);
  }
  if (recordSettled && (mutation.action === "idle" || mutation.action === "hidden") && homeInFlightSessionLoads > 0) {
    homeRecentSettledLifecycleMutations.set(mutation.sessionId, {
      action: mutation.action,
      settledRequestToken: state.sessionRequestToken || 0,
    });
  } else if (!recordSettled) {
    homeRecentSettledLifecycleMutations.delete(mutation.sessionId);
  }
}

function rollbackHomeLifecycleMutation(mutation) {
  if (!mutation) {
    return;
  }
  homeRecentSettledLifecycleMutations.delete(mutation.sessionId);
  const entry = homeLifecyclePendingMutation(mutation.sessionId);
  if (!entry || entry.token !== mutation.token) {
    return;
  }
  const restore = (items, wasPresent) => {
    const next = (Array.isArray(items) ? items : []).filter((item) => item.id !== mutation.sessionId);
    if (wasPresent) {
      next.push({ ...mutation.previous });
    }
    return typeof sortSessionsByRecentActivity === "function"
      ? sortSessionsByRecentActivity(next)
      : next;
  };
  state.sessions = restore(state.sessions, mutation.hadSessions);
  state.directorySessions = restore(state.directorySessions, mutation.hadDirectorySessions);
  const restorePreferred = mutation.previousPreferredSessionId === mutation.sessionId
    && (state.preferredSessionId === mutation.optimisticPreferredReplacement || !state.preferredSessionId);
  if (restorePreferred) {
    state.preferredSessionId = mutation.sessionId;
  }
  const restoreDirectory = mutation.previousDirectorySessionId === mutation.sessionId
    && (state.directorySessionId === mutation.optimisticDirectoryReplacement || !state.directorySessionId);
  if (restoreDirectory) {
    state.directorySessionId = mutation.sessionId;
  }
  if (restorePreferred) {
    state.returnTerminalSessionId = mutation.sessionId;
    if (typeof storeGlobalSessionId === "function") {
      storeGlobalSessionId(mutation.sessionId);
    }
    if (typeof storeSessionId === "function") {
      storeSessionId(mutation.previous.path || "", mutation.sessionId);
    }
  }
  homePendingLifecycleMutations.delete(mutation.sessionId);
}

function applyHomePendingLifecycleMutations(sessions, requestToken = state.sessionRequestToken || 0) {
  return (Array.isArray(sessions) ? sessions : []).map((session) => {
    const mutation = homePendingLifecycleMutations.get(session?.id);
    if (!mutation) {
      const settled = homeRecentSettledLifecycleMutations.get(session?.id);
      if (settled) {
        if (requestToken <= settled.settledRequestToken) {
          return settled.action === "idle"
            ? { ...session, idle: true, hidden: false }
            : { ...session, idle: false, hidden: true };
        }
        homeRecentSettledLifecycleMutations.delete(session.id);
      }
      return session;
    }
    const authoritative = mutation.action === "idle"
      ? Boolean(session?.idle) && !Boolean(session?.hidden)
      : Boolean(session?.hidden);
    if (authoritative) {
      mutation.confirmed = true;
      mutation.confirmedSession = session;
      homePendingLifecycleMutations.delete(session.id);
      return session;
    }
    if (mutation.timedOut) {
      mutation.authoritativeMismatch = true;
    }
    return mutation.action === "idle"
      ? { ...session, idle: true, hidden: false }
      : { ...session, idle: false, hidden: true };
  });
}

function homeLifecycleRequestTimedOut(error) {
  return /(?:超时|timeout|timed out)/i.test(String(error?.message || error || ""));
}

function renderHomeLifecycleViews() {
  renderSessions();
  if (typeof renderDirectorySessions === "function") {
    renderDirectorySessions();
  }
}

function scheduleHomeLifecycleRefresh(mutation, onFailure, onConfirmed = null, onExhausted = null) {
  if (!mutation) {
    return;
  }
  let attempt = 0;
  const maxAttempts = 3;
  const refresh = async () => {
    const before = homeLifecyclePendingMutation(mutation.sessionId);
    if (!before || before.token !== mutation.token) {
      if (mutation.confirmed && typeof onConfirmed === "function") {
        void Promise.resolve(onConfirmed(mutation.confirmedSession || null));
      }
      return;
    }
    before.authoritativeMismatch = false;
    await Promise.all([
      typeof loadSessions === "function"
        ? loadSessions({ preserveCurrentList: true, silentStatus: true, background: true })
        : Promise.resolve(),
      typeof loadDirectorySessions === "function"
        ? loadDirectorySessions({ preserveCurrentList: true })
        : Promise.resolve(),
    ]).catch(() => {});
    const entry = homeLifecyclePendingMutation(mutation.sessionId);
    if (!entry || entry.token !== mutation.token) {
      if (mutation.confirmed && typeof onConfirmed === "function") {
        void Promise.resolve(onConfirmed(mutation.confirmedSession || null));
      }
      return;
    }
    if (entry.authoritativeMismatch && attempt + 1 >= maxAttempts) {
      entry.failed = true;
      if (typeof onFailure === "function") {
        onFailure();
      }
      return;
    }
    if (attempt + 1 >= maxAttempts) {
      if (typeof onExhausted === "function") {
        onExhausted();
      }
      return;
    }
    attempt += 1;
    const delay = 800 * (2 ** Math.min(attempt, 2));
    if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
      window.setTimeout(() => void refresh(), delay);
    }
  };
  if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
    window.setTimeout(() => void refresh(), 800);
  } else {
    void refresh();
  }
}
async function hydrateHomeSessionInputHistory(requestToken, sessions) {
  await Promise.all(sessions.map(async (session) => {
    try {
      const payload = await requestJson(`/api/terminal/sessions/${encodeURIComponent(session.id)}/input-history`);
      if (requestToken === state.sessionRequestToken) {
        session.input_history_text = workspaceHistoryInputHistoryText(payload.entries || []);
      }
    } catch {
      if (requestToken === state.sessionRequestToken) {
        session.input_history_text = "";
      }
    }
  }));

  if (requestToken === state.sessionRequestToken) {
    renderSessions();
  }
}

async function loadSessions({ preserveCurrentList = false, silentStatus = false, background = false } = {}) {
  const requestToken = ++state.sessionRequestToken;
  if (!silentStatus) {
    updateSessionsStatus("正在读取终端会话列表…", "info", { sticky: true });
  }
  if (!background) {
    refreshSessionsButton.disabled = true;
    createSessionButton.disabled = true;
  }
  const hadSessionsBeforeLoad = state.sessions.length > 0;
  const keepCurrentList = preserveCurrentList && hadSessionsBeforeLoad;
  if (hasSessionsSessionControls && !keepCurrentList) {
    sessionsSessionListEl.innerHTML = "";
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = "正在读取终端会话列表…";
    placeholder.selected = true;
    sessionsSessionListEl.appendChild(placeholder);
    sessionsSessionListEl.disabled = true;
  }
  syncSessionsTerminalLink();

  homeInFlightSessionLoads += 1;
  try {
    const response = await requestJson("/api/terminal/sessions?all=true");
    if (requestToken !== state.sessionRequestToken) {
      return;
    }

    const lifecycleAwareSessions = applyHomePendingLifecycleMutations(response.sessions, requestToken);
    state.sessions = sortSessionsByRecentActivity(activeTerminalSessions(lifecycleAwareSessions));
    const storedSessionId = getStoredGlobalSessionId();
    applyCurrentWorkspaceSessionSelection(state.sessions);
    if (storedSessionId && !state.sessions.some((session) => session.id === storedSessionId)) {
      storeGlobalSessionId("");
    }

    renderSessions();
    void hydrateHomeSessionInputHistory(requestToken, state.sessions);
    if (state.activeTab === "workspace") {
      syncTabUrl();
    }
    if (!silentStatus) {
      updateSessionsStatus(
        state.sessions.length === 0 ? "还没有终端会话。" : "终端会话列表已更新。",
        state.sessions.length === 0 ? "muted" : "ok",
      );
    }
  } catch (error) {
    if (requestToken !== state.sessionRequestToken) {
      return;
    }

    if (!hadSessionsBeforeLoad) {
      state.sessions = [];
      state.preferredSessionId = "";
      renderSessions();
      if (!silentStatus) {
        updateSessionsStatus(error.message, "warn");
      }
    } else {
      renderSessions();
      if (!silentStatus) {
        updateSessionsStatus(`读取失败，已保留当前终端列表：${error.message}`, "warn");
      }
    }
  } finally {
    homeInFlightSessionLoads = Math.max(0, homeInFlightSessionLoads - 1);
    if (homeInFlightSessionLoads === 0) {
      for (const [sessionId, settled] of homeRecentSettledLifecycleMutations.entries()) {
        if (settled.settledRequestToken <= requestToken) {
          homeRecentSettledLifecycleMutations.delete(sessionId);
        }
      }
    }
    if (requestToken === state.sessionRequestToken) {
      if (!background) {
        refreshSessionsButton.disabled = false;
        createSessionButton.disabled = false;
      }
    }
  }
}

async function searchSessionsOutput(query) {
  const normalizedQuery = String(query || "").trim();
  state.sessionSearchQuery = normalizedQuery;
  if (sessionsSearchInputEl && sessionsSearchInputEl.value !== normalizedQuery) {
    sessionsSearchInputEl.value = normalizedQuery;
  }

  if (!normalizedQuery) {
    state.sessionSearchResults = [];
    renderSessions();
    updateSessionsStatus(
      state.sessions.length === 0 ? "还没有终端会话。" : "终端会话列表已更新。",
      state.sessions.length === 0 ? "muted" : "ok",
    );
    return;
  }

  const requestToken = ++state.sessionSearchRequestToken;
  setSessionSearchControlsBusy(true);
  updateSessionsStatus(`正在搜索终端输出：${normalizedQuery}`, "info", { sticky: true });

  try {
    const response = await requestJson(
      `/api/terminal/sessions/search?q=${encodeURIComponent(normalizedQuery)}`,
    );
    if (requestToken !== state.sessionSearchRequestToken) {
      return;
    }

    state.sessionSearchResults = Array.isArray(response.matches) ? response.matches : [];
    renderSessions();
    updateSessionsStatus(
      state.sessionSearchResults.length === 0
        ? `没有终端输出包含“${normalizedQuery}”。`
        : `找到 ${state.sessionSearchResults.length} 个匹配终端。`,
      state.sessionSearchResults.length === 0 ? "muted" : "ok",
    );
  } catch (error) {
    if (requestToken !== state.sessionSearchRequestToken) {
      return;
    }

    state.sessionSearchResults = [];
    renderSessions();
    updateSessionsStatus(`搜索终端输出失败：${error.message}`, "warn");
  } finally {
    if (requestToken === state.sessionSearchRequestToken) {
      setSessionSearchControlsBusy(false);
    }
  }
}

function clearSessionsOutputSearch() {
  state.sessionSearchRequestToken += 1;
  state.sessionSearchQuery = "";
  state.sessionSearchResults = [];
  if (sessionsSearchInputEl) {
    sessionsSearchInputEl.value = "";
  }
  setSessionSearchControlsBusy(false);
  renderSessions();
  updateSessionsStatus(
    state.sessions.length === 0 ? "还没有终端会话。" : "已清除终端输出搜索。",
    state.sessions.length === 0 ? "muted" : "ok",
  );
}

async function createSession() {
  updateSessionsStatus("正在创建新终端…", "info", { sticky: true });
  refreshSessionsButton.disabled = true;
  createSessionButton.disabled = true;

  try {
    const session = await requestJson("/api/terminal/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: state.currentPath,
      }),
    });
    announceSessionMutation("created", session);
    if (typeof recordOpenedTerminalLifecycle === "function") {
      recordOpenedTerminalLifecycle(session);
    }
    rememberPreferredSession(session.path || state.currentPath, session.id);
    updateSessionsStatus(`已创建 ${session.name}，正在打开终端启动默认快捷命令…`, "ok");
    window.location.assign(
      buildTerminalUrl(session.path || state.currentPath, session.id, {
        quickStart: true,
      }),
    );
  } catch (error) {
    updateSessionsStatus(error.message, "warn");
  } finally {
    refreshSessionsButton.disabled = false;
    createSessionButton.disabled = false;
  }
}

async function renameSession() {
  const session = editingSession();
  if (!session || !sessionRenameInputEl) {
    closeSessionRenameEditor();
    return;
  }

  const nextName = sessionRenameSavedName(sessionRenameInputEl.value);
  if (!nextName) {
    updateTerminalRenameDialogStatus("请输入新的终端名称。", "warn");
    sessionRenameInputEl.focus();
    return;
  }
  if (nextName === session.name) {
    closeSessionRenameEditor();
    updateSessionsStatus("终端名称未变化。", "muted");
    return;
  }

  closeTerminalRenameDialog();
  updateSessionsStatus(`正在改名 ${session.name}…`, "info");

  try {
    const renamed = await requestJson(`/api/terminal/sessions/${encodeURIComponent(session.id)}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        path: session.path || state.currentPath,
        name: nextName,
      }),
    });

    announceSessionMutation("renamed", renamed);
    if (typeof updateTerminalLifecycleMetadata === "function") {
      updateTerminalLifecycleMetadata(renamed);
    }
    state.sessions = sortSessionsByRecentActivity(
      state.sessions.map((item) => (item.id === renamed.id ? renamed : item)),
    );
    if ((renamed.path || "") === state.currentPath) {
      state.directorySessions = sortSessionsByRecentActivity(
        state.directorySessions.map((item) => (item.id === renamed.id ? renamed : item)),
      );
      renderDirectorySessions();
    }
    renderSessions();
    if (state.activeTab === "workspace-history") {
      renderWorkspaceHistory();
    }
    updateSessionsStatus(`终端已改名为 ${renamed.name}。`, "ok");
  } catch (error) {
    updateSessionsStatus(`终端改名失败：${error.message}`, "warn");
  }
}

const homePendingDelayedCloseTimers = new Map();

function cancelHomePendingDelayedClose(sessionId) {
  const targetId = String(sessionId || "").trim();
  if (!targetId) {
    return false;
  }
  homeRecentSettledLifecycleMutations.delete(targetId);
  const entry = homePendingDelayedCloseTimers.get(targetId);
  if (!entry) {
    return null;
  }
  if (entry.timerId !== null && typeof window !== "undefined" && typeof window.clearTimeout === "function") {
    window.clearTimeout(entry.timerId);
  }
  if (entry.countdownTimerId !== null && typeof window !== "undefined" && typeof window.clearInterval === "function") {
    window.clearInterval(entry.countdownTimerId);
    entry.countdownTimerId = null;
  }
  if (entry.scheduledTaskId && typeof cancelScheduledTerminalExperienceSave === "function") {
    void cancelScheduledTerminalExperienceSave(entry.scheduledTaskId);
    entry.scheduledTaskId = "";
  }
  entry.cancelled = true;
  homePendingDelayedCloseTimers.delete(targetId);
  if (typeof entry.cancelWait === "function") {
    entry.cancelWait();
  }
  return entry;
}

let homeUndoCloseTerminalBusy = false;
async function undoOrReloadRecentlyClosedTerminalFromHome() {
  if (homeUndoCloseTerminalBusy) {
    return false;
  }
  const pendingHiddenId = Array.from(homePendingDelayedCloseTimers.keys()).at(-1) || "";
  const latest = typeof latestRecentlyClosedTerminal === "function"
    ? latestRecentlyClosedTerminal()
    : null;
  const hiddenCandidateId = pendingHiddenId
    || (latest?.id && state.sessions.find((item) => item.id === latest.id && item.hidden)?.id)
    || (latest?.name && state.sessions.find((item) => item.name === latest.name && item.hidden)?.id)
    || "";

  if (hiddenCandidateId) {
    homeUndoCloseTerminalBusy = true;
    const pendingClose = homePendingDelayedCloseTimers.get(hiddenCandidateId);
    const wasPendingClose = Boolean(cancelHomePendingDelayedClose(hiddenCandidateId));
    if (pendingClose?.hidePromise) {
      await Promise.resolve(pendingClose.hidePromise).catch(() => {});
    }
    const pendingHidden = homeLifecyclePendingMutation(hiddenCandidateId, "hidden");
    if (pendingClose?.hideFailed || pendingHidden?.failed) {
      renderHomeLifecycleViews();
      homeUndoCloseTerminalBusy = false;
      return false;
    }
    if (pendingClose?.hideTimedOut || pendingHidden?.timedOut) {
      updateSessionsStatus("隐藏请求仍在后台处理，请稍后再撤回。", "info");
      homeUndoCloseTerminalBusy = false;
      return false;
    }
    const targetSession = state.sessions.find((item) => item.id === hiddenCandidateId) || latest || {};
    updateSessionsStatus(
      `${wasPendingClose ? "正在撤回关闭并恢复终端" : "正在恢复隐藏终端"}：${targetSession.name || hiddenCandidateId}…`,
      "info",
    );
    try {
      homeRecentSettledLifecycleMutations.delete(hiddenCandidateId);
      const restored = await requestJson(
        `/api/terminal/sessions/${encodeURIComponent(hiddenCandidateId)}/restore`,
        { method: "PUT" },
      );
      if (typeof removeRecentlyClosedTerminal === "function") {
        removeRecentlyClosedTerminal(hiddenCandidateId, restored?.name || targetSession.name);
      }
      if (typeof reopenTerminalLifecycleEntry === "function") {
        reopenTerminalLifecycleEntry(hiddenCandidateId, restored);
      }
      if (pendingHidden) {
        finishHomeLifecycleMutation(pendingHidden, { recordSettled: false });
      }
      homeRecentSettledLifecycleMutations.delete(hiddenCandidateId);
      announceSessionMutation("restored", restored);
      void Promise.all([
        loadSessions({ preserveCurrentList: true, silentStatus: true, background: true }),
        loadDirectorySessions({ preserveCurrentList: true }),
      ]).catch(() => {});
      updateSessionsStatus(`已撤回关闭并恢复终端：${restored?.name || targetSession.name}。`, "ok");
      return true;
    } catch (error) {
      updateSessionsStatus(error.message || "撤回关闭失败。", "warn");
      return false;
    } finally {
      homeUndoCloseTerminalBusy = false;
    }
  }

  if (!latest) {
    updateSessionsStatus("没有可撤回或重新载入的已关闭终端。", "muted");
    return false;
  }

  homeUndoCloseTerminalBusy = true;
  try {
    const reloadInfo = typeof resolveClosedTerminalReloadInfo === "function"
      ? await resolveClosedTerminalReloadInfo(latest)
      : latest;
    const targetPath = reloadInfo.path || state.currentPath || "";
    const targetName = String(reloadInfo.name || "").trim();
    const runCommand = String(reloadInfo.command || "").trim();
    if (typeof removeRecentlyClosedTerminal === "function") {
      removeRecentlyClosedTerminal(latest.id, latest.name);
    }
    updateSessionsStatus(`正在重新载入已关闭终端：${targetName || reloadInfo.id || "新终端"}…`, "info");
    await openFreshTerminalSession(targetPath, {
      runCommand,
      quickStart: !runCommand,
      terminalName: targetName,
    });
    return true;
  } catch (error) {
    updateSessionsStatus(error.message || "重新载入已关闭终端失败。", "warn");
    return false;
  } finally {
    homeUndoCloseTerminalBusy = false;
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("keydown", (event) => {
    if (typeof isUndoCloseTerminalShortcut === "function" && isUndoCloseTerminalShortcut(event)) {
      event.preventDefault();
      event.stopPropagation();
      undoOrReloadRecentlyClosedTerminalFromHome();
    }
  }, true);
}

async function saveExperienceAndCloseSession(session) {
  return deleteSession(session, { withExperienceSave: true });
}

async function deleteSession(session) {
  if (!session?.id || homeLifecyclePendingMutation(session.id)) {
    return;
  }

  const options = arguments[1] || {};
  let withExperienceSave = Boolean(options.withExperienceSave);
  const confirm = Boolean(options.confirm);

  let confirmation = null;
  if (confirm) {
    confirmation = await confirmTerminalExperienceSaveAndHide(session);
    if (confirmation.action === "cancel" || (!confirmation.shouldHide && !confirmation.shouldClose)) {
      return;
    }
    withExperienceSave = confirmation.shouldHide;
  }

  const affectsCurrentPath = (session.path || "") === state.currentPath;
  const mutation = beginHomeLifecycleMutation(session, "hidden");
  if (!mutation) {
    return;
  }

  const replacement = state.sessions
    .filter((item) => item.id !== session.id)
    .find((item) => (item.path || "") === (session.path || ""))
    || state.sessions.find((item) => item.id !== session.id)
    || null;
  mutation.optimisticPreferredReplacement = replacement?.id || "";
  mutation.optimisticDirectoryReplacement = replacement?.id || "";
  state.sessions = state.sessions.filter((item) => item.id !== session.id);
  state.directorySessions = (state.directorySessions || []).filter((item) => item.id !== session.id);
  if (state.preferredSessionId === session.id) {
    state.preferredSessionId = replacement?.id || "";
  }
  if (state.returnTerminalSessionId === session.id) {
    state.returnTerminalSessionId = replacement?.id || "";
  }
  if (state.directorySessionId === session.id) {
    state.directorySessionId = replacement?.id || "";
  }
  if (typeof getStoredGlobalSessionId === "function" && getStoredGlobalSessionId() === session.id) {
    storeGlobalSessionId(replacement?.id || "");
  }
  if (typeof getStoredSessionId === "function" && getStoredSessionId(session.path || "") === session.id) {
    storeSessionId(session.path || "", replacement?.id || "");
  }
  renderHomeLifecycleViews();

  const delayedEntry = {
    withExperienceSave,
    timerId: null,
    countdownTimerId: null,
    scheduledTaskId: "",
    hidePromise: null,
    cancelWait: null,
    cancelled: false,
    hideFailed: false,
    hideTimedOut: false,
    pendingMutation: mutation,
    reconcileOnly: false,
  };
  delayedEntry.hidePromise = Promise.resolve()
    .then(() => requestJson(`/api/terminal/sessions/${encodeURIComponent(session.id)}/hide`, {
      method: "PUT",
    }))
    .then(
      (hidden) => hidden,
      (error) => {
        delayedEntry.hideFailed = true;
        delayedEntry.hideTimedOut = homeLifecycleRequestTimedOut(error);
        throw error;
      },
    );
  mutation.promise = delayedEntry.hidePromise;
  homePendingDelayedCloseTimers.set(session.id, delayedEntry);

  const rollback = (error) => {
    rollbackHomeLifecycleMutation(mutation);
    renderHomeLifecycleViews();
    updateSessionsStatus(`隐藏终端 ${session.name} 失败：${error?.message || "请稍后重试。"}`, "warn");
  };
  const keepTimedOutHideInBackground = (onConfirmed = null) => {
    const entry = homeLifecyclePendingMutation(session.id, "hidden");
    if (entry) {
      entry.timedOut = true;
      entry.authoritativeMismatch = false;
    }
    delayedEntry.reconcileOnly = true;
    updateSessionsStatus("隐藏请求仍在后台处理，活动列表已先更新。", "info");
    scheduleHomeLifecycleRefresh(
      mutation,
      () => {
        rollback(new Error("隐藏请求未生效"));
        homePendingDelayedCloseTimers.delete(session.id);
      },
      onConfirmed,
      () => {
        homePendingDelayedCloseTimers.delete(session.id);
      },
    );
  };

  const preScheduledExperience = Boolean(withExperienceSave && confirmation?.experienceResult);
  updateSessionsStatus(
    withExperienceSave
      ? `正在转入隐藏并准备落盘：${session.name}…`
      : `正在转入隐藏专区：${session.name}…`,
    "info",
    { sticky: true },
  );

  const continueDelayedClose = async (hidden) => {
    if (typeof rememberRecentlyClosedTerminal === "function") {
      rememberRecentlyClosedTerminal({
        id: hidden?.id || session.id,
        name: hidden?.name || session.name,
        path: hidden?.path || session.path || "",
        displayPath: hidden?.display_path || session.display_path || "",
        resumeId: session.agent_session_id || "",
        openedAt: session.created_at || 0,
        state: "closing",
      });
    }
    announceSessionMutation("idle", hidden || session);
    forgetPreferredSession(session.path || "", session.id);

    if (!preScheduledExperience) {
      const graceMs = withExperienceSave
        ? (typeof TERMINAL_EXPERIENCE_SAVE_GRACE_MS === "number" ? TERMINAL_EXPERIENCE_SAVE_GRACE_MS : 6000)
        : (typeof TERMINAL_CLOSE_GRACE_MS === "number" ? TERMINAL_CLOSE_GRACE_MS : 5000);
      const graceSeconds = Math.max(1, Math.round(graceMs / 1000));
      let remainingSeconds = graceSeconds;
      const sessionLabel = hidden?.name || session.name;
      const renderGraceStatus = (seconds) => {
        updateSessionsStatus(
          withExperienceSave
            ? `${sessionLabel} 已放入隐藏专区，${seconds} 秒后落盘并关闭（按 Ctrl+Alt+Z 撤回）…`
            : `${sessionLabel} 已放入隐藏专区，${seconds} 秒后关闭（按 Ctrl+Alt+Z 撤回）…`,
          "info",
          { sticky: true },
        );
      };
      renderGraceStatus(graceSeconds);

      if (typeof window !== "undefined" && typeof window.setTimeout === "function") {
        await new Promise((resolve) => {
          if (withExperienceSave && typeof window.setInterval === "function") {
            const deadline = Date.now() + graceMs;
            delayedEntry.countdownTimerId = window.setInterval(() => {
              if (delayedEntry.cancelled) {
                return;
              }
              const nextSeconds = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
              if (nextSeconds !== remainingSeconds) {
                remainingSeconds = nextSeconds;
                renderGraceStatus(nextSeconds);
              }
            }, 250);
          }
          delayedEntry.timerId = window.setTimeout(() => {
            if (delayedEntry.countdownTimerId !== null && typeof window.clearInterval === "function") {
              window.clearInterval(delayedEntry.countdownTimerId);
              delayedEntry.countdownTimerId = null;
            }
            homePendingDelayedCloseTimers.delete(session.id);
            resolve();
          }, graceMs);
          delayedEntry.cancelWait = () => {
            if (delayedEntry.countdownTimerId !== null && typeof window.clearInterval === "function") {
              window.clearInterval(delayedEntry.countdownTimerId);
              delayedEntry.countdownTimerId = null;
            }
            delayedEntry.cancelled = true;
            resolve();
          };
        });
      } else {
        homePendingDelayedCloseTimers.delete(session.id);
      }
    } else {
      homePendingDelayedCloseTimers.delete(session.id);
    }

    if (delayedEntry.cancelled) {
      return;
    }

    if (withExperienceSave) {
      const savedName = hidden?.name || session.name;
      if (typeof scheduleTerminalExperienceSave === "function" && !preScheduledExperience) {
        updateSessionsStatus(`正在提交经验落盘任务：${savedName}…`, "info", { sticky: true });
        try {
          const scheduleResponse = await scheduleTerminalExperienceSave(session, { delayMs: 1000 });
          const scheduledTaskId = String(scheduleResponse?.task?.id || scheduleResponse?.id || "").trim();
          if (delayedEntry.cancelled) {
            if (scheduledTaskId && typeof cancelScheduledTerminalExperienceSave === "function") {
              void cancelScheduledTerminalExperienceSave(scheduledTaskId);
            }
            return;
          }
          delayedEntry.scheduledTaskId = scheduledTaskId;
        } catch (err) {
          console.warn("经验落盘指令排程未确认:", err);
          updateSessionsStatus(
            `经验落盘指令排程未确认：${err?.message || "请到隐藏专区核查或重试。"}`,
            "warn",
          );
          return;
        }
      }

      if (delayedEntry.cancelled) {
        if (delayedEntry.scheduledTaskId && typeof cancelScheduledTerminalExperienceSave === "function") {
          void cancelScheduledTerminalExperienceSave(delayedEntry.scheduledTaskId);
          delayedEntry.scheduledTaskId = "";
        }
        return;
      }

      if (typeof rememberRecentlyClosedTerminal === "function") {
        rememberRecentlyClosedTerminal({
          id: hidden?.id || session.id,
          name: savedName,
          path: hidden?.path || session.path || "",
          displayPath: hidden?.display_path || session.display_path || "",
          resumeId: session.agent_session_id || "",
          openedAt: session.created_at || 0,
          state: "closed",
        });
      } else if (typeof recordClosedTerminalLifecycle === "function") {
        recordClosedTerminalLifecycle({
          id: hidden?.id || session.id,
          name: savedName,
          path: hidden?.path || session.path || "",
          displayPath: hidden?.display_path || session.display_path || "",
          resumeId: session.agent_session_id || "",
          openedAt: session.created_at || 0,
          state: "closed",
        });
      }
      void Promise.all([
        loadSessions({ preserveCurrentList: true, silentStatus: true, background: true }),
        affectsCurrentPath
          ? loadDirectorySessions({ preserveCurrentList: true })
          : Promise.resolve(),
      ]).catch(() => {});
      updateSessionsStatus(`已提交经验落盘任务，${savedName} 已转入隐藏专区，完成后将自行关闭。`, "ok");
      if (confirmation) {
        reportTerminalExperienceSaveOutcome(confirmation, updateSessionsStatus);
      }
      return;
    }

    const closed = await requestJson(`/api/terminal/sessions/${encodeURIComponent(session.id)}/close`, {
      method: "POST",
    });

    if (delayedEntry.cancelled) {
      return;
    }

    if (typeof rememberRecentlyClosedTerminal === "function") {
      rememberRecentlyClosedTerminal({
        id: session.id,
        name: closed?.name || hidden?.name || session.name,
        path: closed?.path || hidden?.path || session.path || "",
        displayPath: closed?.display_path || hidden?.display_path || session.display_path || "",
        resumeId: closed?.resume_id || session.agent_session_id || "",
        command: closed?.resume_command || "",
        openedAt: session.created_at || 0,
        state: "closed",
      });
    }
    announceSessionMutation("deleted", closed);
    forgetPreferredSession(session.path || "", session.id);
    void Promise.all([
      loadSessions({ preserveCurrentList: true, silentStatus: true, background: true }),
      affectsCurrentPath
        ? loadDirectorySessions({ preserveCurrentList: true })
        : Promise.resolve(),
    ]).catch(() => {});
    updateSessionsStatus(`已关闭终端 ${session.name}（按 Ctrl+Alt+Z 可重新载入）。`, "ok");
  };

  try {
    const hidden = await delayedEntry.hidePromise;
    if (delayedEntry.cancelled) {
      finishHomeLifecycleMutation(mutation, { recordSettled: false });
      return;
    }
    finishHomeLifecycleMutation(mutation);
    await continueDelayedClose(hidden);
  } catch (error) {
    if (delayedEntry.hideTimedOut) {
      keepTimedOutHideInBackground(async (confirmedSession) => {
        if (delayedEntry.cancelled) {
          homePendingDelayedCloseTimers.delete(session.id);
          return;
        }
        try {
          await continueDelayedClose(confirmedSession || session);
        } catch (closeError) {
          updateSessionsStatus(
            withExperienceSave
              ? `经验落盘指令排程未确认：${closeError?.message || "请到隐藏专区核查或重试。"}`
              : (closeError?.message || "关闭终端失败，终端已保留在隐藏专区。"),
            "warn",
          );
        } finally {
          homePendingDelayedCloseTimers.delete(session.id);
        }
      });
    } else if (delayedEntry.hideFailed) {
      rollback(error);
    } else {
      updateSessionsStatus(
        withExperienceSave
          ? `经验落盘指令排程未确认：${error?.message || "请到隐藏专区核查或重试。"}`
          : (error.message || "关闭终端失败，终端已保留在隐藏专区。"),
        "warn",
      );
    }
  } finally {
    if (!delayedEntry.reconcileOnly) {
      homePendingDelayedCloseTimers.delete(session.id);
    }
  }
}
