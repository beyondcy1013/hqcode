import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const scriptSource = readFileSync(new URL("../static/terminal-workspace-scenes.js", import.meta.url), "utf8");

function createMockStorage({ failWrites = false } = {}) {
  const store = new Map();
  return {
    store,
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      if (failWrites) throw new Error("QuotaExceededError");
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
}

function setupScenesSandbox({ sessions = [], activeSessionId = "", requestJson, selectSession, loadSessions, storage } = {}) {
  const createdRequests = [];
  const selectedCalls = [];
  let reloaded = 0;

  const sandbox = {
    localStorage: storage || createMockStorage(),
    state: {
      sessions,
      activeSessionId,
    },
    WebClxNewTerminal: {
      createSession: async (reqFn, opts) => reqFn("/api/terminal/sessions", {
        method: "POST",
        body: JSON.stringify({ path: opts.path || "" }),
      }),
    },
    requestJson: requestJson || (async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : {};
      createdRequests.push({ url, body });
      return { id: `new-${createdRequests.length}`, path: body.path, name: `term-${createdRequests.length}` };
    }),
    selectSession: selectSession || (async (id, opts) => {
      selectedCalls.push({ id, opts });
    }),
    loadSessions: loadSessions || (async () => {
      reloaded += 1;
    }),
    Date,
    Math,
    JSON,
    Promise,
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSource, sandbox);
  return {
    api: sandbox.WebClxWorkspaceScenes,
    sandbox,
    createdRequests,
    selectedCalls,
    getReloaded: () => reloaded,
  };
}

test("captures current non-idle sessions without credentials or env overrides and plans restore accurately", () => {
  const { api } = setupScenesSandbox({
    activeSessionId: "s2",
    sessions: [
      { id: "s1", name: "backend", display_path: "/home/codes/webClx", group_token: "g1" },
      { id: "s2", name: "frontend", path: "/home/codes/webClx/static", group_token: "g1" },
      { id: "s3", name: "idle-one", path: "/tmp", idle: true },
    ],
  });

  const saved = api.captureCurrentScene("日常开发");
  assert.equal(saved.name, "日常开发");
  assert.equal(saved.activeSessionId, "s2");
  assert.equal(saved.sessions.length, 2);
  assert.deepEqual(Object.keys(saved.sessions[0]).sort(), ["group_token", "id", "path", "title"]);

  // Plan against current sessions where s1 moved id (matched by path+title) and s2 is missing.
  const plan = api.planSceneRestore(saved, [
    { id: "s1-reborn", name: "backend", display_path: "/home/codes/webClx" },
  ]);
  assert.equal(plan.existing.length, 1);
  assert.equal(plan.existing[0].liveSession.id, "s1-reborn");
  assert.equal(plan.missing.length, 1);
  assert.equal(plan.missing[0].id, "s2");
  assert.equal(plan.targetActiveId, "s1-reborn");
});

test("restoreScene switches existing without creating missing unless createMissing is true", async () => {
  const { api, sandbox, createdRequests, selectedCalls, getReloaded } = setupScenesSandbox({
    activeSessionId: "s1",
    sessions: [
      { id: "s1", name: "main", display_path: "/proj/a" },
      { id: "s2", name: "worker", display_path: "/proj/b" },
    ],
  });

  const scene = api.captureCurrentScene("双端现场");
  // Now s2 went away, only s1 remains.
  sandbox.state.sessions = [{ id: "s1", name: "main", display_path: "/proj/a" }];

  const switchOnly = await api.restoreScene(scene.id, { createMissing: false });
  assert.equal(switchOnly.ok, true);
  assert.equal(switchOnly.createdCount, 0);
  assert.equal(createdRequests.length, 0);
  assert.equal(selectedCalls.length, 1);
  assert.equal(selectedCalls[0].id, "s1");
  assert.equal(selectedCalls[0].opts.connect, true);

  const withCreate = await api.restoreScene(scene.id, { createMissing: true });
  assert.equal(withCreate.ok, true);
  assert.equal(withCreate.createdCount, 1);
  assert.equal(createdRequests.length, 1);
  assert.equal(createdRequests[0].url, "/api/terminal/sessions");
  assert.equal(createdRequests[0].body.path, "/proj/b");
  assert.equal(Object.keys(createdRequests[0].body).length, 1);
  assert.equal(getReloaded(), 1);
});

test("falls back safely to in-memory scene list on storage QuotaExceededError and supports delete", () => {
  const { api } = setupScenesSandbox({
    sessions: [{ id: "s1", name: "only", path: "/proj" }],
    storage: createMockStorage({ failWrites: true }),
  });

  const saved = api.captureCurrentScene("受限场景");
  assert.equal(api.isStorageDegraded(), true);
  assert.equal(api.list().length, 1);
  assert.equal(api.list()[0].name, "受限场景");

  assert.equal(api.removeScene(saved.id), true);
  assert.equal(api.list().length, 0);
});
