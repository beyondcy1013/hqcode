import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const scriptSource = readFileSync(new URL("../static/app-unified-tasks.js", import.meta.url), "utf8");

function createMockElement(tagName = "div") {
  const listeners = new Map();
  const children = [];
  let textValue = "";
  let htmlValue = "";
  const el = {
    tagName: tagName.toUpperCase(),
    id: "",
    className: "",
    dataset: {},
    style: {},
    children,
    parentNode: null,
    attributes: new Map(),
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    },
    getAttribute(name) {
      return this.attributes.get(name) ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    insertBefore(node, refNode) {
      node.parentNode = this;
      const idx = children.indexOf(refNode);
      if (idx === -1) {
        children.push(node);
      } else {
        children.splice(idx, 0, node);
      }
      return node;
    },
    appendChild(node) {
      node.parentNode = this;
      children.push(node);
      return node;
    },
    closest() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      },
    },
    get textContent() {
      return textValue;
    },
    set textContent(v) {
      textValue = String(v ?? "");
    },
    get innerHTML() {
      return htmlValue;
    },
    set innerHTML(v) {
      htmlValue = String(v ?? "");
    },
  };
  return el;
}

function setupUnifiedTasksSandbox(apiHandlers = {}) {
  const byId = new Map();
  const formParent = createMockElement("div");
  const tableWrap = createMockElement("div");
  tableWrap.className = "unified-task-table-wrap";
  const tbody = createMockElement("tbody");
  tbody.id = "unified-task-list";
  tbody.closest = (sel) => (sel === ".unified-task-table-wrap" ? tableWrap : null);
  tableWrap.appendChild(tbody);
  formParent.appendChild(tableWrap);
  byId.set("unified-task-list", tbody);

  const listStatusEl = createMockElement("div");
  listStatusEl.id = "unified-task-list-status";
  byId.set("unified-task-list-status", listStatusEl);

  const documentMock = {
    readyState: "complete",
    body: createMockElement("body"),
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      for (const child of formParent.children) {
        if (child.id === id) {
          byId.set(id, child);
          return child;
        }
      }
      return null;
    },
    querySelector(sel) {
      if (sel === ".unified-task-table-wrap") return tableWrap;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    createElement(tag) {
      const node = createMockElement(tag);
      return node;
    },
    addEventListener() {},
  };

  const sandbox = {
    window: {
      location: { search: "" },
      setInterval: () => 1,
      clearInterval: () => {},
      confirm: () => true,
    },
    document: documentMock,
    URLSearchParams,
    Date,
    Math,
    Number,
    String,
    Array,
    Set,
    Map,
    Promise,
    requestJson: async (url) => {
      if (apiHandlers[url]) {
        return apiHandlers[url](url);
      }
      return {};
    },
    setTimeout,
    clearTimeout,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSource, sandbox);
  return { sandbox, documentMock, formParent, tableWrap };
}

test("normalizes running and queued compile tasks cleanly", () => {
  const { sandbox } = setupUnifiedTasksSandbox();
  const runtime = sandbox.WebClxUnifiedTasksRuntime;
  const items = runtime.normalizeUnifiedRuntimeCompileTasks({
    runs: [
      {
        run_id: "run-123",
        status: "running",
        projects: ["webClx"],
        current_command: "cargo build --release",
        started_at: new Date(Date.now() - 12_000).toISOString(),
      },
      {
        run_id: "run-done",
        status: "succeeded",
        projects: ["webClx"],
      },
    ],
    pending_requests: [
      {
        request_id: "req-456",
        project: "stockScreener",
        command: "cargo check",
      },
    ],
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].kind, "compile-running");
  assert.equal(items[0].badge, "编译运行中");
  assert.match(items[0].title, /webClx/);
  assert.match(items[0].detail, /cargo build --release/);
  assert.equal(items[1].kind, "compile-pending");
  assert.equal(items[1].badge, "编译排队中");
  assert.equal(items[1].title, "stockScreener");
});

test("normalizes active AGY apply, quota probes, and batch quota refresh", () => {
  const { sandbox } = setupUnifiedTasksSandbox();
  const runtime = sandbox.WebClxUnifiedTasksRuntime;
  const items = runtime.normalizeUnifiedRuntimeAgyTasks({
    ok: true,
    applying_id: "acc-1",
    quoting_ids: ["acc-2", "acc-3", "acc-4", "acc-5"],
    quota_all: { running: true, completed: 3, total: 10 },
  });
  assert.equal(items.length, 3);
  assert.equal(items[0].kind, "agy-apply");
  assert.match(items[0].title, /acc-1/);
  assert.equal(items[1].kind, "agy-quota");
  assert.match(items[1].title, /4 个账号额度/);
  assert.equal(items[2].kind, "agy-quota-all");
  assert.match(items[2].detail, /3\/10/);

  assert.equal(runtime.normalizeUnifiedRuntimeAgyTasks({ ok: false }).length, 0);
});

test("loadUnifiedTasks fetches compile and AGY status in parallel and renders runtime strip", async () => {
  const seenUrls = [];
  const { sandbox, documentMock } = setupUnifiedTasksSandbox({
    "/api/terminal/scheduled-inputs": async () => ({ tasks: [] }),
    "/api/terminal/auto-continue-tasks": async () => ({ auto_continue_tasks: [] }),
    "/api/auth/preset-test-schedules": async () => ({ schedules: [] }),
    "/api/workflow-schedules": async () => ({ workflows: [], schedules: [] }),
    "/api/build/compile/status?include_history=false": async (url) => {
      seenUrls.push(url);
      return {
        runs: [{ run_id: "run-9", status: "stalled", projects: ["webClx"], current_command: "npm test" }],
        pending_requests: [],
      };
    },
    "/api/agy/tasks/status": async (url) => {
      seenUrls.push(url);
      return { ok: true, applying_id: "acc-live", quoting_ids: [], quota_all: { running: false } };
    },
  });

  await sandbox.loadUnifiedTasks();
  assert.ok(seenUrls.includes("/api/build/compile/status?include_history=false"));
  assert.ok(seenUrls.includes("/api/agy/tasks/status"));

  const strip = documentMock.getElementById("unified-task-runtime-strip");
  assert.ok(strip, "runtime summary strip should be created dynamically");
  assert.equal(strip.dataset.hasActive, "true");
  assert.match(strip.innerHTML, /编译卡顿/);
  assert.match(strip.innerHTML, /acc-live/);
  assert.match(strip.innerHTML, /\/settings\/compile/);
  assert.match(strip.innerHTML, /\/settings\/model/);
});

test("renderUnifiedRuntimeSummary distinguishes genuine idle vs endpoint failure vs stale cached state", async () => {
  // 1. Clean idle only when all endpoints succeed with no running/pending jobs.
  const idleEnv = setupUnifiedTasksSandbox({
    "/api/terminal/scheduled-inputs": async () => ({ tasks: [] }),
    "/api/terminal/auto-continue-tasks": async () => ({ auto_continue_tasks: [] }),
    "/api/auth/preset-test-schedules": async () => ({ schedules: [] }),
    "/api/workflow-schedules": async () => ({ workflows: [], schedules: [] }),
    "/api/build/compile/status?include_history=false": async () => ({ runs: [], pending_requests: [] }),
    "/api/agy/tasks/status": async () => ({ ok: true, applying_id: null, quoting_ids: [] }),
  });

  await idleEnv.sandbox.loadUnifiedTasks();
  const idleStrip = idleEnv.documentMock.getElementById("unified-task-runtime-strip");
  assert.ok(idleStrip);
  assert.equal(idleStrip.dataset.state, "idle");
  assert.equal(idleStrip.dataset.hasActive, "false");
  assert.match(idleStrip.innerHTML, /当前空闲/);

  // 2. Endpoint failure must report error and NEVER misreport as idle.
  let compileShouldFail = false;
  let agyShouldFail = false;
  const errEnv = setupUnifiedTasksSandbox({
    "/api/terminal/scheduled-inputs": async () => ({ tasks: [] }),
    "/api/terminal/auto-continue-tasks": async () => ({ auto_continue_tasks: [] }),
    "/api/auth/preset-test-schedules": async () => ({ schedules: [] }),
    "/api/workflow-schedules": async () => ({ workflows: [], schedules: [] }),
    "/api/build/compile/status?include_history=false": async () => {
      if (compileShouldFail) throw new Error("compile unavailable");
      return {
        runs: [{ run_id: "r1", status: "running", projects: ["webClx"], current_command: "cargo check" }],
        pending_requests: [],
      };
    },
    "/api/agy/tasks/status": async () => {
      if (agyShouldFail) throw new Error("agy offline");
      return { ok: true, applying_id: null, quoting_ids: [] };
    },
  });

  await errEnv.sandbox.loadUnifiedTasks();
  const errStrip = errEnv.documentMock.getElementById("unified-task-runtime-strip");
  assert.equal(errStrip.dataset.state, "active");

  compileShouldFail = true;
  agyShouldFail = true;
  await errEnv.sandbox.loadUnifiedTasks();
  assert.equal(errStrip.dataset.state, "error");
  assert.match(errStrip.innerHTML, /编译队列状态读取失败.*compile unavailable/);
  assert.match(errStrip.innerHTML, /AGY 任务态读取失败.*agy offline/);
  assert.match(errStrip.innerHTML, /上次状态已过期/);
  assert.doesNotMatch(errStrip.innerHTML, /当前空闲/);

  // 3. Initial failure with no prior cache still reports error (never idle).
  const coldErrEnv = setupUnifiedTasksSandbox({
    "/api/terminal/scheduled-inputs": async () => ({ tasks: [] }),
    "/api/terminal/auto-continue-tasks": async () => ({ auto_continue_tasks: [] }),
    "/api/auth/preset-test-schedules": async () => ({ schedules: [] }),
    "/api/workflow-schedules": async () => ({ workflows: [], schedules: [] }),
    "/api/build/compile/status?include_history=false": async () => {
      throw new Error("timeout 504");
    },
    "/api/agy/tasks/status": async () => ({ ok: true, applying_id: null, quoting_ids: [] }),
  });

  await coldErrEnv.sandbox.loadUnifiedTasks();
  const coldStrip = coldErrEnv.documentMock.getElementById("unified-task-runtime-strip");
  assert.equal(coldStrip.dataset.state, "error");
  assert.match(coldStrip.innerHTML, /编译队列状态读取失败.*timeout 504/);
  assert.doesNotMatch(coldStrip.innerHTML, /当前空闲/);

  // 4. Compile endpoint fails on first load (no prior cache), while AGY succeeds live -> partial failure title, NOT stale!
  const partialEnv = setupUnifiedTasksSandbox({
    "/api/terminal/scheduled-inputs": async () => ({ tasks: [] }),
    "/api/terminal/auto-continue-tasks": async () => ({ auto_continue_tasks: [] }),
    "/api/auth/preset-test-schedules": async () => ({ schedules: [] }),
    "/api/workflow-schedules": async () => ({ workflows: [], schedules: [] }),
    "/api/build/compile/status?include_history=false": async () => {
      throw new Error("offline");
    },
    "/api/agy/tasks/status": async () => ({ ok: true, applying_id: "live", quoting_ids: [] }),
  });

  await partialEnv.sandbox.loadUnifiedTasks();
  const partialStrip = partialEnv.documentMock.getElementById("unified-task-runtime-strip");
  assert.equal(partialStrip.dataset.state, "error");
  assert.match(partialStrip.innerHTML, /部分状态读取失败/);
  assert.match(partialStrip.innerHTML, /编译队列状态读取失败.*offline/);
  assert.match(partialStrip.innerHTML, /AGY 切换中/);
  assert.doesNotMatch(partialStrip.innerHTML, /已过期/);
  assert.doesNotMatch(partialStrip.innerHTML, /data-stale="true"/);
});
