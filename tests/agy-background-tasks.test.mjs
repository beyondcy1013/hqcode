import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const agyJs = readFileSync(new URL("../static/app-agy-manager.js", import.meta.url), "utf8");

function createStorage() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
}

function createNode(tag = "div") {
  return {
    tagName: tag.toUpperCase(),
    children: [],
    className: "",
    classList: {
      set: new Set(),
      add(...cls) { cls.forEach((c) => this.set.add(c)); },
      remove(...cls) { cls.forEach((c) => this.set.delete(c)); },
      contains(c) { return this.set.has(c); },
      toggle(c, f) {
        if (f === undefined) {
          if (this.set.has(c)) this.set.delete(c);
          else this.set.add(c);
          return this.set.has(c);
        }
        if (f) this.set.add(c);
        else this.set.delete(c);
        return Boolean(f);
      },
    },
    dataset: {},
    attrs: {},
    listeners: {},
    style: {},
    title: "",
    hidden: false,
    disabled: false,
    _textContent: "",
    _innerHTML: "",
    set textContent(v) {
      this._textContent = String(v ?? "");
      this._innerHTML = this._textContent;
      if (this._textContent === "") this.children = [];
    },
    get textContent() { return this._textContent; },
    set innerHTML(v) {
      this._innerHTML = String(v ?? "");
      this._textContent = this._innerHTML.replace(/<[^>]+>/g, "");
      if (this._innerHTML === "") this.children = [];
    },
    get innerHTML() { return this._innerHTML; },
    insertAdjacentHTML(_pos, html) {
      this._innerHTML += String(html || "");
    },
    replaceChildren(...nodes) { this.children = [...nodes]; if (!nodes.length) this._textContent = ""; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    remove() {},
  };
}

function createAgyContext(fetchImpl) {
  const listEl = createNode("tbody");
  const statusEl = createNode("div");
  const globalStatusEl = createNode("div");
  const quotaAllBtn = createNode("button");
  quotaAllBtn.textContent = "刷新全部额度";
  const quotaPaidBtn = createNode("button");
  quotaPaidBtn.textContent = "快速刷新付费 Pro";
  const quotaFreeBtn = createNode("button");
  quotaFreeBtn.textContent = "快速刷新免费 Pro";
  const agyViewEl = createNode("section");
  const apiViewEl = createNode("section");

  const doc = {
    visibilityState: "visible",
    createElement: (tag) => createNode(tag),
    addEventListener: () => {},
    getElementById: (id) => {
      if (id === "agy-preset-list") return listEl;
      if (id === "agy-status") return statusEl;
      if (id === "codex-account-status") return globalStatusEl;
      if (id === "agy-quota-all") return quotaAllBtn;
      if (id === "agy-quota-paid") return quotaPaidBtn;
      if (id === "agy-quota-free") return quotaFreeBtn;
      if (id === "agy-editor-panel") return { hidden: true };
      if (id === "agy-view") return agyViewEl;
      if (id === "api-view") return apiViewEl;
      return null;
    },
  };
  const win = {
    formatAccountRefreshedTime: () => "刚刚",
    addEventListener() {},
  };
  const fastSetTimeout = (fn, ms) => setTimeout(fn, Math.min(Number(ms) || 0, 15));
  const context = vm.createContext({
    console,
    document: doc,
    window: win,
    CSS: { escape: (v) => v },
    sessionStorage: createStorage(),
    localStorage: createStorage(),
    setTimeout: fastSetTimeout,
    clearTimeout,
    Date,
    Map,
    Set,
    Array,
    JSON,
    fetch: fetchImpl,
  });
  vm.runInContext(agyJs, context);
  return { win, listEl, statusEl, quotaAllBtn, quotaPaidBtn, quotaFreeBtn };
}

test("apply, quota, and quota-all send keepalive: true and quotaAll polls backend task status", async () => {
  const calls = [];
  let statusPolls = 0;
  const presets = [
    { id: "agy-1", name: "Acct 1", email: "1@test", valid: true, disabled: false, current: false },
    { id: "agy-2", name: "Acct 2", email: "2@test", valid: true, disabled: false, current: true },
  ];
  const { win, listEl, statusEl, quotaAllBtn } = createAgyContext(async (url, options = {}) => {
    calls.push({ url, options });
    if (url === "/api/agy/presets") {
      return { ok: true, status: 200, json: async () => presets };
    }
    if (url === "/api/agy/presets/agy-1/apply") {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === "/api/agy/presets/agy-1/quota") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          quotaSummary: { groups: [{ displayName: "Gemini Models", buckets: [{ window: "weekly", remainingFraction: 0.9 }] }] },
          models: {},
        }),
      };
    }
    if (url === "/api/agy/presets/quota-all") {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          started: true,
          task: {
            running: true,
            total: 2,
            completed: 0,
            succeeded: 0,
            failed: 0,
            skipped_in_flight: 0,
            current_id: "agy-1",
            current_name: "Acct 1",
            errors: [],
            started_at_ms: 1000,
            finished_at_ms: null,
          },
        }),
      };
    }
    if (url === "/api/agy/tasks/status") {
      statusPolls += 1;
      if (statusPolls === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            applying_id: null,
            quoting_ids: ["agy-2"],
            last_apply: null,
            quota_errors: {},
            quota_all: {
              running: true,
              total: 2,
              completed: 1,
              succeeded: 1,
              failed: 0,
              skipped_in_flight: 0,
              current_id: "agy-2",
              current_name: "Acct 2",
              errors: [],
              started_at_ms: 1000,
              finished_at_ms: null,
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          applying_id: null,
          quoting_ids: [],
          last_apply: null,
          quota_errors: {},
          quota_all: {
            running: false,
            total: 2,
            completed: 2,
            succeeded: 2,
            failed: 0,
            skipped_in_flight: 0,
            current_id: null,
            current_name: null,
            errors: [],
            started_at_ms: 1000,
            finished_at_ms: 2000,
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });

  await win.agyManager.load();
  await listEl.listeners.click({
    target: {
      closest: (sel) => (sel === "button[data-id]"
        ? { disabled: false, dataset: { id: "agy-1" }, classList: { contains: (c) => c === "agy-apply" } }
        : null),
    },
  });
  const applyCall = calls.find((c) => c.url === "/api/agy/presets/agy-1/apply");
  assert.equal(applyCall?.options?.keepalive, true);

  await win.agyManager.quota("agy-1");
  const quotaCall = calls.find((c) => c.url === "/api/agy/presets/agy-1/quota");
  assert.equal(quotaCall?.options?.keepalive, true);

  const summary = await win.agyManager.quotaAll();
  const batchCall = calls.find((c) => c.url === "/api/agy/presets/quota-all");
  assert.equal(batchCall?.options?.keepalive, true);
  assert.equal(summary.succeeded, 2);
  assert.equal(summary.failed, 0);
  assert.equal(quotaAllBtn.disabled, false);
  assert.match(statusEl.textContent, /成功 2 个/);
});

test("returning to AGY page syncs in-progress apply/quota tasks from server and updates when finished", async () => {
  let pollCount = 0;
  let presets = [
    { id: "agy-1", name: "Acct 1", email: "1@test", valid: true, disabled: false, current: false },
    { id: "agy-2", name: "Acct 2", email: "2@test", valid: true, disabled: false, current: true },
  ];
  const { win, listEl, statusEl } = createAgyContext(async (url) => {
    if (url === "/api/agy/presets") {
      return { ok: true, status: 200, json: async () => presets };
    }
    if (url === "/api/agy/tasks/status") {
      pollCount += 1;
      if (pollCount === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            applying_id: "agy-1",
            quoting_ids: ["agy-2"],
            last_apply: null,
            quota_errors: {},
            quota_all: { running: false, total: 0, completed: 0, succeeded: 0, failed: 0, skipped_in_flight: 0, errors: [] },
          }),
        };
      }
      presets = [
        { id: "agy-1", name: "Acct 1", email: "1@test", valid: true, disabled: false, current: true },
        { id: "agy-2", name: "Acct 2", email: "2@test", valid: true, disabled: false, current: false },
      ];
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          applying_id: null,
          quoting_ids: [],
          last_apply: { id: "agy-1", name: "Acct 1", ok: true, error: null, finished_at_ms: 5000 },
          quota_errors: {},
          quota_all: { running: false, total: 0, completed: 0, succeeded: 0, failed: 0, skipped_in_flight: 0, errors: [] },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });

  await win.agyManager.load();
  assert.equal(win.agyManager.isApplying("agy-1"), true);
  assert.equal(win.agyManager.isQuoting("agy-2"), true);
  assert.match(listEl.children[0]._innerHTML, /切换中/);
  assert.match(listEl.children[1]._innerHTML, /查询中/);
  assert.match(statusEl.textContent, /正在切换 AGY 账号/);

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(win.agyManager.isApplying("agy-1"), false);
  assert.equal(win.agyManager.isQuoting("agy-2"), false);
  assert.match(listEl.children[0]._innerHTML, /当前/);
  assert.match(statusEl.textContent, /已切换/);
});

const paidQuota = { ok: true, models: { "gemini-4-neon": {} } };
const freeQuota = { ok: true, models: { "gemini-2.5-pro": {} } };
const quickPresets = [
  { id: "agy-free", name: "Free", email: "free@test", valid: true, disabled: false, quota_cache: freeQuota },
  { id: "agy-unknown", name: "Unknown", email: "unknown@test", valid: true, disabled: false },
  { id: "agy-paid", name: "Paid", email: "paid@test", valid: true, disabled: false, quota_cache: paidQuota },
  { id: "agy-off", name: "Off", email: "off@test", valid: true, disabled: true, quota_cache: paidQuota },
];
const okJson = (data) => ({ ok: true, status: 200, json: async () => data });
const finishedTask = (total) => ({
  running: false,
  total,
  completed: total,
  succeeded: total,
  failed: 0,
  skipped_in_flight: 0,
  current_id: null,
  current_name: null,
  errors: [],
  started_at_ms: 1000,
  finished_at_ms: 2000,
});

test("quick refresh paid/free batches only accounts whose plan badge matches, reusing the server quota-all task", async () => {
  const batchBodies = [];
  const buttonStates = [];
  const { win, quotaAllBtn, quotaPaidBtn, quotaFreeBtn, statusEl } = createAgyContext(async (url, options = {}) => {
    if (url === "/api/agy/presets") return okJson(quickPresets);
    if (url === "/api/agy/presets/quota-all") {
      const body = JSON.parse(options.body);
      batchBodies.push(body);
      buttonStates.push({
        all: [quotaAllBtn.disabled, quotaAllBtn.textContent],
        paid: [quotaPaidBtn.disabled, quotaPaidBtn.textContent],
        free: [quotaFreeBtn.disabled, quotaFreeBtn.textContent],
        start: statusEl.textContent,
      });
      return okJson({ ok: true, started: true, task: finishedTask(body.ids.length) });
    }
    return okJson({});
  });

  const paidSummary = await win.agyManager.quotaAll("paid");
  assert.deepEqual(batchBodies[0], { ids: ["agy-paid"] }, "paid quick refresh must exclude free, unknown and disabled accounts");
  assert.deepEqual(buttonStates[0], {
    all: [true, "刷新全部额度"],
    paid: [true, "刷新中…"],
    free: [true, "快速刷新免费 Pro"],
    start: "正在快速刷新付费 Pro 账号额度…",
  });
  assert.equal(paidSummary.succeeded, 1);
  assert.match(statusEl.textContent, /^付费 Pro 账号额度已刷新完成：成功 1 个$/);
  assert.deepEqual([quotaAllBtn.disabled, quotaPaidBtn.disabled, quotaFreeBtn.disabled], [false, false, false]);
  assert.deepEqual([quotaAllBtn.textContent, quotaPaidBtn.textContent, quotaFreeBtn.textContent], ["刷新全部额度", "快速刷新付费 Pro", "快速刷新免费 Pro"]);

  await win.agyManager.quotaAll("free");
  assert.deepEqual(batchBodies[1], { ids: ["agy-free"] }, "free quick refresh must exclude paid, unknown and disabled accounts");
  assert.deepEqual(buttonStates[1].paid, [true, "快速刷新付费 Pro"]);
  assert.deepEqual(buttonStates[1].free, [true, "刷新中…"]);
  assert.match(statusEl.textContent, /^免费 Pro 账号额度已刷新完成：成功 1 个$/);

  // 刷新全部额度仍覆盖未识别套餐的账号，并保持付费优先；未知 scope 按全部处理。
  const allSummary = await win.agyManager.quotaAll("bogus");
  assert.deepEqual(batchBodies[2], { ids: ["agy-paid", "agy-free", "agy-unknown"] });
  assert.equal(allSummary.succeeded, 3);
  assert.match(statusEl.textContent, /^所有 AGY 账号额度已刷新完成：成功 3 个$/);

  // 按钮点击走同一入口。
  quotaPaidBtn.listeners.click();
  quotaFreeBtn.listeners.click();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(batchBodies.slice(3), [{ ids: ["agy-paid"] }], "a second quick click during an in-flight batch must be skipped");
  assert.deepEqual([quotaAllBtn.disabled, quotaPaidBtn.disabled, quotaFreeBtn.disabled], [false, false, false]);
});

test("quick refresh reports when no account is identified as paid/free and points at the full refresh", async () => {
  let batchCalls = 0;
  const { win, statusEl } = createAgyContext(async (url) => {
    if (url === "/api/agy/presets") {
      return okJson([
        { id: "agy-free", name: "Free", disabled: false, quota_cache: freeQuota },
        { id: "agy-unknown", name: "Unknown", disabled: false },
      ]);
    }
    if (url === "/api/agy/presets/quota-all") batchCalls++;
    return okJson({});
  });

  const summary = await win.agyManager.quotaAll("paid");
  assert.equal(batchCalls, 0, "empty scope must not start a batch task");
  assert.equal(summary.total, 0);
  assert.match(statusEl.textContent, /^没有套餐为付费 Pro 的账号；另有 1 个账号尚未识别套餐，可先刷新全部额度$/);

  await win.agyManager.quotaAll("free");
  assert.equal(batchCalls, 1, "free accounts are still refreshed when no paid account exists");
});

test("quick refresh stays exclusive while a batch runs and keeps its scope label in the polled progress", async () => {
  let polls = 0;
  let batchCalls = 0;
  let markFirstPoll;
  const firstPoll = new Promise((resolve) => { markFirstPoll = resolve; });
  const observed = {};
  const { win, quotaAllBtn, quotaPaidBtn, quotaFreeBtn, statusEl } = createAgyContext(async (url, options = {}) => {
    if (url === "/api/agy/presets") return okJson(quickPresets);
    if (url === "/api/agy/presets/quota-all") {
      batchCalls++;
      const ids = JSON.parse(options.body).ids;
      return okJson({ ok: true, started: true, task: { ...finishedTask(ids.length), running: true, completed: 0, succeeded: 0, finished_at_ms: null } });
    }
    if (url === "/api/agy/tasks/status") {
      polls += 1;
      if (polls === 1) {
        markFirstPoll();
        return okJson({ ok: true, applying_id: null, quoting_ids: [], last_apply: null, quota_errors: {}, quota_all: { ...finishedTask(1), running: true, completed: 0, succeeded: 0, current_id: "agy-paid", current_name: "Paid", finished_at_ms: null } });
      }
      if (polls === 2) {
        observed.status = statusEl.textContent;
        observed.buttons = [quotaAllBtn.disabled, quotaPaidBtn.disabled, quotaPaidBtn.textContent, quotaFreeBtn.disabled];
      }
      return okJson({ ok: true, applying_id: null, quoting_ids: [], last_apply: null, quota_errors: {}, quota_all: finishedTask(1) });
    }
    return okJson({});
  });

  const running = win.agyManager.quotaAll("paid");
  await firstPoll;
  const overlapping = await win.agyManager.quotaAll("free");
  assert.equal(overlapping.skipped, true, "another scope must not start while a batch is running");
  const overlappingAll = await win.agyManager.quotaAll();
  assert.equal(overlappingAll.skipped, true, "full refresh must not start while a quick batch is running");
  const summary = await running;

  assert.equal(batchCalls, 1);
  assert.equal(summary.succeeded, 1);
  assert.match(observed.status, /^正在刷新付费 Pro 账号额度 \(1\/1\)：Paid…$/);
  assert.deepEqual(observed.buttons, [true, true, "刷新中…", true]);
  assert.match(statusEl.textContent, /^付费 Pro 账号额度已刷新完成：成功 1 个$/);
  assert.deepEqual([quotaAllBtn.disabled, quotaPaidBtn.disabled, quotaFreeBtn.disabled], [false, false, false]);
});

test("quick refresh falls back to the paced per-account loop and still queries only the matching scope", async () => {
  const quotaCalls = [];
  const { win, statusEl } = createAgyContext(async (url) => {
    if (url === "/api/agy/presets") return okJson(quickPresets);
    if (url === "/api/agy/presets/quota-all") return okJson({ ok: false, error: "批量任务不可用" });
    if (/^\/api\/agy\/presets\/[^/]+\/quota$/.test(url)) {
      quotaCalls.push(url.split("/").at(-2));
      return okJson({ ok: true, quotaSummary: { groups: [] }, models: {} });
    }
    return okJson({});
  });

  const freeSummary = await win.agyManager.quotaAll("free");
  assert.deepEqual(quotaCalls, ["agy-free"]);
  assert.equal(freeSummary.succeeded, 1);
  assert.match(statusEl.textContent, /^免费 Pro 账号额度已刷新完成：成功 1 个$/);

  quotaCalls.length = 0;
  await win.agyManager.quotaAll("paid");
  assert.deepEqual(quotaCalls, ["agy-paid"]);
  assert.match(statusEl.textContent, /^付费 Pro 账号额度已刷新完成：成功 1 个$/);
});
