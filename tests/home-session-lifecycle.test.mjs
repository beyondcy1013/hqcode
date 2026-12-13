import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../static/app-session-actions.js", import.meta.url), "utf8");

function createSandbox({ sessions, requestJson, withTimers = false }) {
  const pendingTimers = new Map();
  let nextTimerId = 1;
  const state = {
    sessions: sessions.map((session) => ({ ...session })),
    directorySessions: sessions.map((session) => ({ ...session })),
    preferredSessionId: sessions[0]?.id || "",
    directorySessionId: sessions[0]?.id || "",
    returnTerminalSessionId: sessions[0]?.id || "",
    currentPath: sessions[0]?.path || "",
    sessionRequestToken: 0,
    activeTab: "sessions",
  };
  const renders = { sessions: 0, directory: 0 };
  const statuses = [];
  const windowObj = {};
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
  const context = {
    console,
    state,
    window: windowObj,
    TERMINAL_CLOSE_GRACE_MS: 5000,
    TERMINAL_EXPERIENCE_SAVE_GRACE_MS: 6000,
    hasSessionsSessionControls: false,
    refreshSessionsButton: { disabled: false },
    createSessionButton: { disabled: false },
    renderSessions() {
      renders.sessions += 1;
    },
    renderDirectorySessions() {
      renders.directory += 1;
    },
    sortSessionsByRecentActivity: (items) => items,
    activeTerminalSessions: (items) => items.filter((item) => !item.idle && !item.hidden),
    requestJson,
    updateSessionsStatus(message) {
      statuses.push(message);
    },
    syncSessionsTerminalLink() {},
    applyCurrentWorkspaceSessionSelection() {},
    getStoredGlobalSessionId: () => "",
    getStoredSessionId: () => "",
    storeGlobalSessionId() {},
    storeSessionId() {},
    forgetPreferredSession() {},
    announceSessionMutation() {},
    loadDirectorySessions: async () => {},
  };
  vm.createContext(context);
  vm.runInContext(source, context);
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
  return { context, state, renders, statuses, pendingTimers, flushAllTimers };
}

test("home ending removes the row before a slow hide response", async () => {
  let resolveHide;
  const hide = new Promise((resolve) => {
    resolveHide = resolve;
  });
  const env = createSandbox({
    sessions: [
      { id: "home-a", name: "home_a", path: "workspace-a", idle: false, hidden: false },
      { id: "home-b", name: "home_b", path: "workspace-a", idle: false, hidden: false },
    ],
    requestJson: async (url, options) => {
      if (options?.method === "PUT" && url.endsWith("/hide")) {
        return hide;
      }
      return { id: "home-a", name: "home_a", hidden: false, idle: false };
    },
  });

  const ending = env.context.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.state.sessions.some((session) => session.id === "home-a"), false);
  assert.equal(env.state.preferredSessionId, "home-b");
  assert.ok(env.renders.sessions > 0);

  resolveHide({ id: "home-a", name: "home_a", hidden: true, idle: false });
  await ending;
});

test("home ending restores the row when hide fails", async () => {
  const env = createSandbox({
    sessions: [
      { id: "home-fail", name: "home_fail", path: "workspace-a", idle: false, hidden: false },
      { id: "home-other", name: "home_other", path: "workspace-a", idle: false, hidden: false },
    ],
    requestJson: async (url, options) => {
      if (options?.method === "PUT" && url.endsWith("/hide")) {
        throw new Error("hide failed");
      }
      return { id: "home-fail", name: "home_fail" };
    },
  });

  await env.context.deleteSession(env.state.sessions[0]);
  assert.equal(env.state.sessions.some((session) => session.id === "home-fail"), true);
  assert.equal(env.state.sessions.find((session) => session.id === "home-fail")?.hidden, false);
  assert.match(env.statuses.at(-1), /hide failed/);
});

test("home cancel during in-flight hide prevents delayed close after /hide settles", async () => {
  let resolveHide;
  const hidePromise = new Promise((resolve) => {
    resolveHide = resolve;
  });
  const calls = [];
  const env = createSandbox({
    sessions: [
      { id: "home-cancel", name: "home_cancel", path: "workspace-a", idle: false, hidden: false },
      { id: "home-other", name: "home_other", path: "workspace-a", idle: false, hidden: false },
    ],
    withTimers: true,
    requestJson: async (url, options = {}) => {
      calls.push([options.method || "GET", url]);
      if (options.method === "PUT" && url.endsWith("/hide")) {
        return hidePromise;
      }
      if (options.method === "POST" && url.endsWith("/close")) {
        return { ok: true, session_id: "home-cancel" };
      }
      return { id: "home-cancel", name: "home_cancel", hidden: false, idle: false };
    },
  });

  const ending = env.context.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  assert.ok(env.context.cancelHomePendingDelayedClose("home-cancel"));

  resolveHide({ id: "home-cancel", name: "home_cancel", hidden: true, idle: false });
  await Promise.resolve();
  await env.flushAllTimers();
  await ending;

  assert.equal(
    calls.some(([method, url]) => method === "POST" && url.endsWith("/close")),
    false,
    "cancelled hide must not start grace timer or send POST /close",
  );
});

test("home stale in-flight loadSessions does not flash hidden session back after /hide settles", async () => {
  let resolveStaleGet;
  const staleGetPromise = new Promise((resolve) => {
    resolveStaleGet = resolve;
  });
  const calls = [];
  const env = createSandbox({
    sessions: [
      { id: "home-stale", name: "home_stale", path: "workspace-a", idle: false, hidden: false },
      { id: "home-keep", name: "home_keep", path: "workspace-a", idle: false, hidden: false },
    ],
    withTimers: true,
    requestJson: async (url, options = {}) => {
      calls.push([options.method || "GET", url]);
      if (options.method === "PUT" && url.endsWith("/hide")) {
        return { id: "home-stale", name: "home_stale", hidden: true, idle: false };
      }
      if (options.method === "POST" && url.endsWith("/close")) {
        return { ok: true, session_id: "home-stale" };
      }
      if (url === "/api/terminal/sessions?all=true") {
        return staleGetPromise;
      }
      return { entries: [] };
    },
  });

  const staleLoad = env.context.loadSessions({ preserveCurrentList: true, silentStatus: true, background: true });
  const ending = env.context.deleteSession(env.state.sessions[0]);
  await Promise.resolve();
  await Promise.resolve();

  resolveStaleGet({
    sessions: [
      { id: "home-stale", name: "home_stale", path: "workspace-a", idle: false, hidden: false },
      { id: "home-keep", name: "home_keep", path: "workspace-a", idle: false, hidden: false },
    ],
  });
  await staleLoad;

  assert.equal(
    env.state.sessions.some((session) => session.id === "home-stale"),
    false,
    "stale in-flight GET must not restore hidden session into active list",
  );
  await env.flushAllTimers();
  await ending;
  assert.ok(calls.some(([method, url]) => method === "POST" && url === "/api/terminal/sessions/home-stale/close"));
});

test("home timed-out /hide confirmed by background refresh still completes POST /close", async () => {
  const calls = [];
  const env = createSandbox({
    sessions: [
      { id: "home-timeout", name: "home_timeout", path: "workspace-a", idle: false, hidden: false },
      { id: "home-keep", name: "home_keep", path: "workspace-a", idle: false, hidden: false },
    ],
    withTimers: true,
    requestJson: async (url, options = {}) => {
      calls.push([options.method || "GET", url]);
      if (options.method === "PUT" && url.endsWith("/hide")) {
        throw new Error("请求超时");
      }
      if (options.method === "POST" && url.endsWith("/close")) {
        return { ok: true, session_id: "home-timeout" };
      }
      if (url === "/api/terminal/sessions?all=true") {
        return {
          sessions: [
            { id: "home-timeout", name: "home_timeout", path: "workspace-a", idle: false, hidden: true },
            { id: "home-keep", name: "home_keep", path: "workspace-a", idle: false, hidden: false },
          ],
        };
      }
      return { entries: [] };
    },
  });

  await env.context.deleteSession(env.state.sessions[0]);
  assert.equal(env.pendingTimers.size, 1);

  await env.flushAllTimers();
  assert.ok(
    calls.some(([method, url]) => method === "POST" && url === "/api/terminal/sessions/home-timeout/close"),
    `expected POST /close after timed-out hide reconciled, got: ${JSON.stringify(calls)}`,
  );
});

test("home saveExperienceAndCloseSession waits grace period and honours cancellation before scheduling", async () => {
  const scheduled = [];
  const env = createSandbox({
    sessions: [
      { id: "home-save-cancel", name: "home_save_cancel", path: "workspace-a", idle: false, hidden: false },
      { id: "home-save-run", name: "home_save_run", path: "workspace-a", idle: false, hidden: false },
    ],
    withTimers: true,
    requestJson: async (url, options = {}) => {
      if (options.method === "PUT" && url.endsWith("/hide")) {
        const id = decodeURIComponent(url.split("/").at(-2));
        return { id, name: id, path: "workspace-a", hidden: true, idle: false };
      }
      return { sessions: [], entries: [] };
    },
  });
  env.context.scheduleTerminalExperienceSave = async (session) => {
    scheduled.push(session.id);
    return { ok: true };
  };

  // Cancelled during grace period: must not schedule
  const cancelled = env.context.saveExperienceAndCloseSession(env.state.sessions[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal([...env.pendingTimers.values()][0]?.delay, 6000);
  assert.equal(scheduled.length, 0);
  assert.ok(env.context.cancelHomePendingDelayedClose("home-save-cancel"));
  await env.flushAllTimers();
  await cancelled;
  assert.deepEqual(scheduled, []);

  // Not cancelled: schedules only after grace timer expires
  const completed = env.context.saveExperienceAndCloseSession(env.state.sessions[0]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal([...env.pendingTimers.values()][0]?.delay, 6000);
  assert.deepEqual(scheduled, [], "must wait for grace period before scheduling");
  await env.flushAllTimers();
  await completed;
  assert.deepEqual(scheduled, ["home-save-run"]);
});
