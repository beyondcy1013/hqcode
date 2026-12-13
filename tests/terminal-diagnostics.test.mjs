import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const scriptSource = readFileSync(new URL("../static/terminal-diagnostics.js", import.meta.url), "utf8");

function setupDiagnosticsSandbox({
  activeSessionId = "s1",
  sessions = [{ id: "s1", name: "webClx_46" }],
  contexts = [],
} = {}) {
  let closedContexts = 0;
  let connectedContexts = [];
  const activeCtx = contexts.find((c) => c.sessionId === activeSessionId) || contexts[0] || null;

  const sandbox = {
    state: { activeSessionId, sessions },
    activeTerminalContext: activeCtx,
    forEachTerminalSessionContext: (cb) => contexts.forEach(cb),
    closeTerminalContextSocket: (ctx) => {
      closedContexts += 1;
      if (ctx.socket) ctx.socket.readyState = 3;
    },
    connectTerminal: (ctx) => {
      connectedContexts.push(ctx);
    },
    WebClxMessageBasket: {
      counts: () => ({ all: 12 }),
      unreadCount: () => 2,
      list: ({ pinnedOnly } = {}) => (pinnedOnly ? [{ id: "p1" }] : []),
      isStorageDegraded: () => false,
    },
    WebClxPollScheduler: {
      listStats: () => [{ id: "terminal-paste-scheduled", runCount: 5, errorCount: 0 }],
    },
    WebClxAgyTaskStatus: {
      getDebugState: () => ({ cachedAt: 1000, hasCachedData: true, inFlight: false }),
    },
    WebClxWorkspaceScenes: {
      list: () => [{ id: "sc1" }, { id: "sc2" }],
    },
    navigator: { onLine: true },
    document: { visibilityState: "visible", readyState: "complete" },
    location: { origin: "http://127.0.0.1:11111" },
    performance: { memory: { usedJSHeapSize: 42 * 1024 * 1024, totalJSHeapSize: 64 * 1024 * 1024 } },
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSource, sandbox);
  return {
    api: sandbox.WebClxDiagnostics,
    activeCtx,
    getClosedContexts: () => closedContexts,
    connectedContexts,
  };
}

test("sanitizeDiagnosticsPayload recursively redacts sensitive keys and handles circular refs", () => {
  const { api } = setupDiagnosticsSandbox();
  const payload = {
    session: "s1",
    api_key: "sk-12345",
    nested: {
      authToken: "secret-abc",
      passwordHash: "pw",
      authorization: "Bearer xyz",
      cookie: "sid=99",
      credentials: { access_token: "tok" },
      safeValue: 42,
    },
    list: [{ secretNote: "s", ok: true }],
  };
  payload.self = payload;

  const clean = api.sanitizeDiagnosticsPayload(payload);
  assert.equal(clean.session, "s1");
  assert.equal(clean.api_key, "[REDACTED]");
  assert.equal(clean.nested.authToken, "[REDACTED]");
  assert.equal(clean.nested.passwordHash, "[REDACTED]");
  assert.equal(clean.nested.authorization, "[REDACTED]");
  assert.equal(clean.nested.cookie, "[REDACTED]");
  assert.equal(clean.nested.credentials, "[REDACTED]");
  assert.equal(clean.nested.safeValue, 42);
  assert.equal(clean.list[0].secretNote, "[REDACTED]");
  assert.equal(clean.list[0].ok, true);
  assert.equal(clean.self, "[Circular]");
});

test("collectSnapshot gathers terminal WS, cache contexts, basket health, and pollers cleanly", () => {
  const { api } = setupDiagnosticsSandbox({
    activeSessionId: "s1",
    sessions: [{ id: "s1", name: "webClx_46" }],
    contexts: [
      { sessionId: "s1", socket: { readyState: 1 }, reconnectAttempts: 0, reconnectDeferred: false },
      { sessionId: "s2", socket: { readyState: 3 }, reconnectAttempts: 4, reconnectDeferred: true, disconnected: true },
    ],
  });

  const snap = api.collectSnapshot();
  assert.equal(snap.activeTerminal.id, "s1");
  assert.equal(snap.activeTerminal.title, "webClx_46");
  assert.equal(snap.activeTerminal.wsState, "OPEN");
  assert.equal(snap.cachedContexts.cachedCount, 2);
  assert.equal(snap.cachedContexts.openSockets, 1);
  assert.equal(snap.cachedContexts.deferredReconnects, 1);
  assert.equal(snap.messageBasket.totalCount, 12);
  assert.equal(snap.messageBasket.unreadCount, 2);
  assert.equal(snap.messageBasket.pinnedCount, 1);
  assert.equal(snap.backgroundSchedulers.pollers.length, 1);
  assert.equal(snap.backgroundSchedulers.workspaceScenesCount, 2);
  assert.equal(snap.environment.memory.usedMb, 42);
});

test("forceReconnectActiveTerminal resets attempts, clears timer, closes existing socket, and reconnects", () => {
  const fakeTimer = setTimeout(() => {}, 250);
  fakeTimer.unref?.();
  const { api, activeCtx, getClosedContexts, connectedContexts } = setupDiagnosticsSandbox({
    activeSessionId: "s1",
    contexts: [
      {
        sessionId: "s1",
        socket: { readyState: 1 },
        reconnectAttempts: 7,
        reconnectDeferred: true,
        reconnectTimer: fakeTimer,
      },
    ],
  });

  const ok = api.forceReconnectActiveTerminal();
  assert.equal(ok, true);
  assert.equal(activeCtx.reconnectAttempts, 0);
  assert.equal(activeCtx.reconnectDeferred, false);
  assert.equal(activeCtx.reconnectTimer, null);
  assert.equal(getClosedContexts(), 1);
  assert.equal(connectedContexts.length, 1);
  assert.equal(connectedContexts[0], activeCtx);
});

test("openDialog renders 4 metric cards and sanitized JSON into DOM elements", () => {
  const mk = (tag) => {
    const children = [];
    let text = "";
    const listeners = new Map();
    return {
      tagName: tag.toUpperCase(),
      open: false,
      hidden: false,
      dataset: {},
      className: "",
      children,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      append(...nodes) {
        children.push(...nodes);
      },
      appendChild(node) {
        children.push(node);
        return node;
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
      focus() {},
      get textContent() {
        return text;
      },
      set textContent(v) {
        text = String(v ?? "");
        if (text === "") children.length = 0;
      },
    };
  };
  const ids = {
    "terminal-diagnostics-open": mk("button"),
    "terminal-diagnostics-dialog": mk("dialog"),
    "terminal-diagnostics-close": mk("button"),
    "terminal-diagnostics-refresh": mk("button"),
    "terminal-diagnostics-reconnect": mk("button"),
    "terminal-diagnostics-copy": mk("button"),
    "terminal-diagnostics-status": mk("p"),
    "terminal-diagnostics-cards": mk("div"),
    "terminal-diagnostics-json": mk("pre"),
  };

  const sandbox = {
    state: { activeSessionId: "s1", sessions: [{ id: "s1", name: "diag_term" }] },
    activeTerminalContext: { sessionId: "s1", socket: { readyState: 1 }, reconnectAttempts: 0 },
    forEachTerminalSessionContext: (cb) => cb({ sessionId: "s1", socket: { readyState: 1 } }),
    WebClxMessageBasket: {
      counts: () => ({ all: 3 }),
      unreadCount: () => 1,
      list: () => [],
      isStorageDegraded: () => false,
    },
    WebClxPollScheduler: { listStats: () => [] },
    WebClxAgyTaskStatus: { getDebugState: () => ({ hasCachedData: false }) },
    WebClxWorkspaceScenes: { list: () => [] },
    navigator: { onLine: true },
    document: {
      visibilityState: "visible",
      readyState: "complete",
      activeElement: null,
      getElementById: (id) => ids[id] || null,
      createElement: (tag) => mk(tag),
    },
    location: { origin: "http://127.0.0.1:11111" },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSource, sandbox);

  sandbox.WebClxDiagnostics.openDialog();
  assert.equal(ids["terminal-diagnostics-dialog"].open, true);
  assert.equal(ids["terminal-diagnostics-cards"].children.length, 4);
  const parsed = JSON.parse(ids["terminal-diagnostics-json"].textContent);
  assert.equal(parsed.activeTerminal.title, "diag_term");
  sandbox.WebClxDiagnostics.closeDialog();
  assert.equal(ids["terminal-diagnostics-dialog"].open, false);
});
