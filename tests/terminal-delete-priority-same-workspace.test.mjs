import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const sessionsSource = readFileSync(
  new URL("../static/terminal-sessions.js", import.meta.url),
  "utf8",
);

function createDeleteSessionSandbox({
  sessions,
  activeSessionId,
  currentPath = "workspace-a",
  showAllWorkspaceSessions = true,
  withTimers = false,
}) {
  const selected = [];
  const requestedJson = [];
  const pendingTimers = new Map();
  let nextTimerId = 1;
  const state = {
    sessions: [...sessions],
    activeSessionId,
    loadingSessions: false,
    pendingSessionRefresh: null,
    showAllWorkspaceSessions,
    currentPath,
    pendingCreatedSessionIds: new Set(),
  };

  const createSessionButton = { disabled: false };
  const windowObj = {
    confirm: () => true,
    requestAnimationFrame: (cb) => cb(),
  };
  if (withTimers) {
    windowObj.setTimeout = (fn, delay) => {
      const id = nextTimerId++;
      pendingTimers.set(id, { id, fn, delay });
      return id;
    };
    windowObj.clearTimeout = (id) => {
      pendingTimers.delete(id);
    };
  }
  const sandbox = {
    console,
    state,
    TERMINAL_CLOSE_GRACE_MS: 5000,
    window: windowObj,
    createSessionButton,
    async requestJson(url, options) {
      requestedJson.push({ url, options });
      if (options?.method === "PUT" && url.endsWith("/hide")) {
        const hiddenId = decodeURIComponent(url.split("/").at(-2));
        const hidden = state.sessions.find((s) => s.id === hiddenId);
        if (hidden) {
          hidden.hidden = true;
          hidden.idle = false;
        }
        return hidden || { id: hiddenId, name: hiddenId };
      }
      return { sessions: state.sessions, path: state.currentPath, display_path: `/${state.currentPath}` };
    },
    shouldDeferSessionListRender: () => false,
    mergePendingSessionRefresh() {},
    normalizeTerminalPath: (value) => String(value || ""),
    sortSessionsByRecentActivity: (sessions) => sessions,
    sessionTimestamp: () => 0,
    updateSessionHiddenState(sessionId, hidden) {
      const target = state.sessions.find((item) => item.id === sessionId);
      if (target) {
        target.hidden = Boolean(hidden);
        target.idle = false;
      }
    },
    pruneTerminalSessionContexts() {},
    maybePlayTerminalCompletionSound() {},
    migrateLegacyIdleSessionIds: async () => {},
    syncCurrentPathDisplay() {},
    cancelNewSessionQuickStart() {},
    renderSessions() {},
    clearActiveSession() {
      state.activeSessionId = "";
    },
    closeSocket() {},
    updateStatus() {},
    updateSessionStatus() {},
    confirmTerminalExperienceSaveAndHide: async () => ({ shouldHide: true }),
    reportTerminalExperienceSaveOutcome() {},
    currentLocationSessionId: () => state.activeSessionId,
    getStoredSessionId: () => "",
    getStoredGlobalSessionId: () => "",
    sessionPath: (session) => session?.path || "",
    visibleSessions: () => state.sessions.filter((session) => !session.idle && !session.hidden),
    isIdleSession: (sessionId) => Boolean(state.sessions.find((item) => item.id === sessionId)?.idle),
    isTerminalConnected: () => false,
    activeTerminalContext: null,
    selectSession(sessionId) {
      selected.push(sessionId);
      state.activeSessionId = sessionId;
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) {
        state.currentPath = target.path;
      }
    },
    disposeTerminalSessionContext() {},
    forgetSessionPreference(pathValue, sessionId) {
      if (state.activeSessionId === sessionId) {
        state.activeSessionId = "";
      }
    },
    announceSessionMutation() {},
    navigateBackWithFallback() {},
    syncAutoContinueHandledErrors() {},
    maybeAutoContinueErroredSessions() {},
  };

  vm.createContext(sandbox);
  vm.runInContext(sessionsSource, sandbox);
  async function flushAllTimers() {
    await new Promise((resolve) => setImmediate(resolve));
    while (pendingTimers.size > 0) {
      const entries = [...pendingTimers.values()];
      pendingTimers.clear();
      for (const entry of entries) {
        entry.fn();
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  return { sandbox, selected, state, requestedJson, pendingTimers, flushAllTimers };
}

test("deleteSession prioritizes another terminal in the same workspace over other workspaces", async () => {
  const sessions = [
    { id: "ws-b-recent", name: "ws_b_1", path: "workspace-b", idle: false },
    { id: "ws-a-active", name: "ws_a_1", path: "workspace-a", idle: false },
    { id: "ws-a-other", name: "ws_a_2", path: "workspace-a", idle: false },
  ];

  const env = createDeleteSessionSandbox({
    sessions,
    activeSessionId: "ws-a-active",
    currentPath: "workspace-a",
  });

  const sessionToDelete = env.state.sessions.find((s) => s.id === "ws-a-active");
  await env.sandbox.deleteSession(sessionToDelete);

  assert.equal(
    env.state.activeSessionId,
    "ws-a-other",
    "should select the terminal in the same workspace rather than the one in workspace-b",
  );
  assert.equal(env.selected.at(-1), "ws-a-other");
});

test("deleteSession falls back to other workspace terminal if no other terminal exists in same workspace", async () => {
  const sessions = [
    { id: "ws-b-session", name: "ws_b_1", path: "workspace-b", idle: false },
    { id: "ws-a-only", name: "ws_a_1", path: "workspace-a", idle: false },
  ];

  const env = createDeleteSessionSandbox({
    sessions,
    activeSessionId: "ws-a-only",
    currentPath: "workspace-a",
  });

  const sessionToDelete = env.state.sessions.find((s) => s.id === "ws-a-only");
  await env.sandbox.deleteSession(sessionToDelete);

  assert.equal(
    env.state.activeSessionId,
    "ws-b-session",
    "should fallback to another workspace terminal when same workspace has none",
  );
});

test("deleteSession on non-active terminal keeps active terminal selected", async () => {
  const sessions = [
    { id: "ws-a-active", name: "ws_a_1", path: "workspace-a", idle: false },
    { id: "ws-b-bg", name: "ws_b_1", path: "workspace-b", idle: false },
  ];

  const env = createDeleteSessionSandbox({
    sessions,
    activeSessionId: "ws-a-active",
    currentPath: "workspace-a",
  });

  const sessionToDelete = env.state.sessions.find((s) => s.id === "ws-b-bg");
  await env.sandbox.deleteSession(sessionToDelete);

  assert.equal(env.state.activeSessionId, "ws-a-active", "should keep currently active terminal");
});

test("deleteSession removes the target before a slow hide request settles", async () => {
  let resolveHide;
  const hidePromise = new Promise((resolve) => {
    resolveHide = resolve;
  });
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "slow-hide", name: "slow_hide", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    activeSessionId: "slow-hide",
    currentPath: "workspace-a",
  });
  env.sandbox.requestJson = async (url, options) => {
    if (options?.method === "PUT" && url.endsWith("/hide")) {
      return hidePromise;
    }
    return { id: "slow-hide", name: "slow_hide" };
  };

  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.state.sessions.find((session) => session.id === "slow-hide")?.hidden, true);
  assert.equal(env.state.activeSessionId, "survivor");

  resolveHide({ id: "slow-hide", name: "slow_hide", hidden: true });
  await deletion;
});

test("deleteSession rolls back the optimistic hide when the server rejects it", async () => {
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "failed-hide", name: "failed_hide", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    activeSessionId: "failed-hide",
    currentPath: "workspace-a",
  });
  env.sandbox.requestJson = async (url, options) => {
    if (options?.method === "PUT" && url.endsWith("/hide")) {
      throw new Error("hide rejected");
    }
    return { id: "failed-hide", name: "failed_hide" };
  };

  await env.sandbox.deleteSession(env.state.sessions[0]);
  const restored = env.state.sessions.find((session) => session.id === "failed-hide");
  assert.equal(restored?.hidden, false);
  assert.equal(env.state.activeSessionId, "failed-hide");
});

test("undo waits for the in-flight hide before sending restore", async () => {
  let resolveHide;
  const hidePromise = new Promise((resolve) => {
    resolveHide = resolve;
  });
  const calls = [];
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "undo-hide", name: "undo_hide", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    activeSessionId: "undo-hide",
    currentPath: "workspace-a",
  });
  env.sandbox.requestJson = async (url, options) => {
    calls.push([url, options?.method]);
    if (options?.method === "PUT" && url.endsWith("/hide")) {
      return hidePromise;
    }
    if (options?.method === "PUT" && url.endsWith("/restore")) {
      return { id: "undo-hide", name: "undo_hide", hidden: false, idle: false };
    }
    return { id: "undo-hide", name: "undo_hide" };
  };

  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  const restore = env.sandbox.restoreHiddenSession("undo-hide");
  await Promise.resolve();
  assert.equal(calls.some(([url, method]) => method === "PUT" && url.endsWith("/restore")), false);

  resolveHide({ id: "undo-hide", name: "undo_hide", hidden: true });
  await Promise.all([deletion, restore]);
  const restoreIndex = calls.findIndex(([url, method]) => method === "PUT" && url.endsWith("/restore"));
  const hideIndex = calls.findIndex(([url, method]) => method === "PUT" && url.endsWith("/hide"));
  assert.ok(hideIndex >= 0 && restoreIndex > hideIndex);
});

test("mouse cancellation restores the only terminal and a stale target never reloads history", async () => {
  const env = createDeleteSessionSandbox({
    sessions: [{ id: "only", name: "唯一终端", path: "workspace-a", hidden: false }],
    activeSessionId: "only",
    withTimers: true,
  });
  const button = { hidden: true, dataset: {} };
  env.sandbox.document = { getElementById: (id) => id === "cancel-close-session" ? button : null };
  env.sandbox.closeSessionRenameEditor = () => {};
  env.sandbox.hiddenSessionSelectEl = null;
  env.sandbox.updateSessionIdleState = () => {};
  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(env.state.activeSessionId, "");
  assert.equal(button.hidden, false);
  assert.equal(button.dataset.sessionId, "only");
  assert.equal(await env.sandbox.cancelTerminalCloseFromButton(button.dataset.sessionId), true);
  await deletion;
  await env.flushAllTimers();
  assert.equal(button.hidden, true);
  assert.equal(env.state.activeSessionId, "only");
  assert.equal(env.state.sessions[0].hidden, false);
  assert.equal(env.requestedJson.some(({ url }) => url.endsWith("/close")), false);
  const requestCount = env.requestedJson.length;
  assert.equal(await env.sandbox.cancelTerminalCloseFromButton("only"), false);
  assert.equal(env.requestedJson.length, requestCount);
});

test("loadSessions prefers surviving terminal in the same workspace when active terminal exited", async () => {
  const previousSessions = [
    { id: "exited-session", name: "ws_a_1", path: "workspace-a", idle: false },
  ];
  const fetchedSessions = [
    { id: "ws-b-recent", name: "ws_b_1", path: "workspace-b", idle: false },
    { id: "ws-a-survivor", name: "ws_a_2", path: "workspace-a", idle: false },
  ];

  const env = createDeleteSessionSandbox({
    sessions: previousSessions,
    activeSessionId: "exited-session",
    currentPath: "workspace-a",
  });

  env.sandbox.requestJson = async () => ({
    sessions: fetchedSessions,
    path: "workspace-a",
    display_path: "/workspace-a",
  });

  await env.sandbox.loadSessions({ preferredSessionId: "exited-session" });

  assert.equal(
    env.state.activeSessionId,
    "ws-a-survivor",
    "loadSessions should pick surviving terminal in workspace-a over ws-b-recent",
  );
});

test("deleteSession still closes after concurrent loadSessions confirms hidden=true before /hide resolves", async () => {
  let resolveHide;
  const hidePromise = new Promise((resolve) => {
    resolveHide = resolve;
  });
  const calls = [];
  let serverSessions = [
    { id: "target", name: "target", path: "workspace-a", idle: false, hidden: false },
    { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
  ];
  const env = createDeleteSessionSandbox({
    sessions: serverSessions,
    activeSessionId: "target",
    currentPath: "workspace-a",
    withTimers: true,
  });
  env.sandbox.requestJson = async (url, options = {}) => {
    calls.push([options.method || "GET", url]);
    if (options.method === "PUT" && url.endsWith("/hide")) {
      return hidePromise;
    }
    if (options.method === "POST" && url.endsWith("/close")) {
      serverSessions = serverSessions.filter((s) => s.id !== "target");
      return { ok: true, session_id: "target" };
    }
    if (url.startsWith("/api/terminal/sessions?")) {
      return { sessions: serverSessions.map((s) => ({ ...s })), path: "workspace-a", display_path: "/workspace-a" };
    }
    return {};
  };

  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  // Simulate server already persisted hidden=true and broadcast triggered loadSessions before /hide response arrived.
  serverSessions[0].hidden = true;
  await env.sandbox.loadSessions({ preferredSessionId: "survivor", preserveCurrentList: true });

  resolveHide({ id: "target", name: "target", path: "workspace-a", idle: false, hidden: true });
  await Promise.resolve();
  await Promise.resolve();
  await env.flushAllTimers();
  await deletion;

  assert.ok(
    calls.some(([method, url]) => method === "POST" && url === "/api/terminal/sessions/target/close"),
    `expected POST /close after concurrent loadSessions, got: ${JSON.stringify(calls)}`,
  );
  assert.equal(env.state.sessions.some((s) => s.id === "target"), false);
});

test("deleteSession still closes when a stale in-flight loadSessions resolves with hidden=false after /hide settles", async () => {
  let resolveStaleGet;
  const staleGetPromise = new Promise((resolve) => {
    resolveStaleGet = resolve;
  });
  const calls = [];
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "target", name: "target", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    activeSessionId: "target",
    currentPath: "workspace-a",
    withTimers: true,
  });
  env.sandbox.requestJson = async (url, options = {}) => {
    calls.push([options.method || "GET", url]);
    if (options.method === "PUT" && url.endsWith("/hide")) {
      return { id: "target", name: "target", path: "workspace-a", idle: false, hidden: true };
    }
    if (options.method === "POST" && url.endsWith("/close")) {
      return { ok: true, session_id: "target" };
    }
    if (url.startsWith("/api/terminal/sessions?")) {
      return staleGetPromise;
    }
    return {};
  };

  const staleLoad = env.sandbox.loadSessions({ preferredSessionId: "target", preserveCurrentList: true });
  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  await Promise.resolve();

  // Stale GET started before /hide resolves with hidden: false while grace timer is waiting.
  resolveStaleGet({
    sessions: [
      { id: "target", name: "target", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    path: "workspace-a",
    display_path: "/workspace-a",
  });
  await staleLoad;

  assert.equal(env.state.sessions.find((s) => s.id === "target")?.hidden, true);
  await env.flushAllTimers();
  await deletion;

  assert.ok(
    calls.some(([method, url]) => method === "POST" && url === "/api/terminal/sessions/target/close"),
    `expected POST /close despite stale GET, got: ${JSON.stringify(calls)}`,
  );
});

test("deleteSession still closes in single-workspace mode when cross-workspace switch omits hidden session from state.sessions", async () => {
  const calls = [];
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "ws-a-target", name: "ws_a_target", path: "workspace-a", idle: false, hidden: false },
      { id: "ws-b-next", name: "ws_b_next", path: "workspace-b", idle: false, hidden: false },
    ],
    activeSessionId: "ws-a-target",
    currentPath: "workspace-a",
    showAllWorkspaceSessions: false,
    withTimers: true,
  });
  env.sandbox.requestJson = async (url, options = {}) => {
    calls.push([options.method || "GET", url]);
    if (options.method === "PUT" && url.endsWith("/hide")) {
      return { id: "ws-a-target", name: "ws_a_target", path: "workspace-a", idle: false, hidden: true };
    }
    if (options.method === "POST" && url.endsWith("/close")) {
      return { ok: true, session_id: "ws-a-target" };
    }
    if (url.startsWith("/api/terminal/sessions?")) {
      return {
        sessions: [{ id: "ws-b-next", name: "ws_b_next", path: "workspace-b", idle: false, hidden: false }],
        path: "workspace-b",
        display_path: "/workspace-b",
      };
    }
    return {};
  };

  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  await Promise.resolve();
  // Single-workspace loadSessions after switching to workspace-b omits ws-a-target.
  await env.sandbox.loadSessions({ preferredSessionId: "ws-b-next", preserveCurrentList: true });
  assert.equal(env.state.sessions.some((s) => s.id === "ws-a-target"), false);

  await env.flushAllTimers();
  await deletion;

  assert.ok(
    calls.some(([method, url]) => method === "POST" && url === "/api/terminal/sessions/ws-a-target/close"),
    `expected POST /close in single-workspace mode, got: ${JSON.stringify(calls)}`,
  );
});

test("deleteSession aborts close when a fresh loadSessions after /hide reports external restore (hidden=false)", async () => {
  const calls = [];
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "target", name: "target", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    activeSessionId: "target",
    currentPath: "workspace-a",
    withTimers: true,
  });
  env.sandbox.requestJson = async (url, options = {}) => {
    calls.push([options.method || "GET", url]);
    if (options.method === "PUT" && url.endsWith("/hide")) {
      return { id: "target", name: "target", path: "workspace-a", idle: false, hidden: true };
    }
    if (options.method === "POST" && url.endsWith("/close")) {
      return { ok: true, session_id: "target" };
    }
    if (url.startsWith("/api/terminal/sessions?")) {
      return {
        sessions: [
          { id: "target", name: "target", path: "workspace-a", idle: false, hidden: false },
          { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
        ],
        path: "workspace-a",
        display_path: "/workspace-a",
      };
    }
    return {};
  };

  const deletion = env.sandbox.deleteSession(env.state.sessions[0]);
  await new Promise((resolve) => setImmediate(resolve));

  // Fresh loadSessions started AFTER /hide settled reports target was externally restored.
  await env.sandbox.loadSessions({ preferredSessionId: "survivor", preserveCurrentList: true });
  assert.equal(env.state.sessions.find((s) => s.id === "target")?.hidden, false);

  await env.flushAllTimers();
  await deletion;

  assert.equal(
    calls.some(([method, url]) => method === "POST" && url.endsWith("/close")),
    false,
    "externally restored session must not be closed",
  );
});

test("deleteSession continues delayed close when timed-out /hide is confirmed by background refresh", async () => {
  const calls = [];
  const env = createDeleteSessionSandbox({
    sessions: [
      { id: "timeout-target", name: "timeout_target", path: "workspace-a", idle: false, hidden: false },
      { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
    ],
    activeSessionId: "timeout-target",
    currentPath: "workspace-a",
    withTimers: true,
  });
  env.sandbox.requestJson = async (url, options = {}) => {
    calls.push([options.method || "GET", url]);
    if (options.method === "PUT" && url.endsWith("/hide")) {
      throw new Error("请求超时");
    }
    if (options.method === "POST" && url.endsWith("/close")) {
      return { ok: true, session_id: "timeout-target" };
    }
    if (url.startsWith("/api/terminal/sessions?")) {
      return {
        sessions: [
          { id: "timeout-target", name: "timeout_target", path: "workspace-a", idle: false, hidden: true },
          { id: "survivor", name: "survivor", path: "workspace-a", idle: false, hidden: false },
        ],
        path: "workspace-a",
        display_path: "/workspace-a",
      };
    }
    return {};
  };

  await env.sandbox.deleteSession(env.state.sessions[0]);
  assert.equal(env.pendingTimers.size, 1, "should schedule background lifecycle refresh");

  // Flush refresh timer -> confirms hidden=true -> schedules 5s grace timer -> fires POST /close.
  await env.flushAllTimers();

  assert.ok(
    calls.some(([method, url]) => method === "POST" && url === "/api/terminal/sessions/timeout-target/close"),
    `expected POST /close after timed-out hide reconciled, got: ${JSON.stringify(calls)}`,
  );
  assert.equal(env.state.sessions.some((s) => s.id === "timeout-target"), false);
});
