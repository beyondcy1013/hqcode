import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

function createMockLocalStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function loadBasketWithStorage() {
  const mockStorage = createMockLocalStorage();
  globalThis.localStorage = mockStorage;
  const modPath = require.resolve("../static/message-basket.js");
  delete require.cache[modPath];
  const basket = require(modPath);
  basket.resetForTests();
  return { basket, mockStorage };
}

test("captureToast normalizes tones, skips empty messages, and auto-categorizes", () => {
  const { basket } = loadBasketWithStorage();

  assert.equal(basket.captureToast("", "info"), null);
  assert.equal(basket.captureToast("   ", "warn"), null);

  const e1 = basket.captureToast("保存成功", "success", { timestamp: 1000 });
  assert.equal(e1.tone, "ok");
  assert.equal(e1.category, "general");

  const e2 = basket.captureToast("发生错误", "error", { timestamp: 2000 });
  assert.equal(e2.tone, "warn");

  const e3 = basket.captureToast("已刷新全部 3 个 Codex OAuth 账号额度。", "ok", { timestamp: 3000 });
  assert.equal(e3.category, "quota");

  const e4 = basket.captureToast("已关闭终端 dev-1（按 Ctrl+Alt+Z 可重新载入）。", "ok", { timestamp: 4000 });
  assert.equal(e4.category, "window_close");

  const e5 = basket.captureToast("正在启动 AGY 计时激活…", "info", { timestamp: 5000 });
  assert.equal(e5.category, "agy_timer");

  assert.deepEqual(basket.counts(), {
    all: 5,
    quota: 1,
    window_close: 1,
    agy_timer: 1,
    warn: 1,
    general: 2,
  });
});

test("groupKey coalesces in-place, dedupeKey prevents duplicates, and 3s repeats increment count", () => {
  const { basket } = loadBasketWithStorage();

  basket.captureToast("激活 agy 计时：1/3", "info", {
    category: "agy_timer",
    groupKey: "agy-activate-timers-progress",
    timestamp: 10_000,
  });
  basket.captureToast("激活 agy 计时：3/3", "info", {
    category: "agy_timer",
    groupKey: "agy-activate-timers-progress",
    timestamp: 12_000,
  });

  let entries = basket.list();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].message, "激活 agy 计时：3/3");
  assert.equal(entries[0].count, 2);

  basket.captureToast("终端「t1」已关闭。", "info", {
    category: "window_close",
    dedupeKey: "session-close:s1",
    timestamp: 20_000,
  });
  basket.captureToast("已关闭终端 t1（按 Ctrl+Alt+Z 可重新载入）。", "ok", {
    category: "window_close",
    dedupeKey: "session-close:s1",
    details: "终端：t1\n会话 ID：s1\n工作区：/tmp/demo",
    timestamp: 20_500,
  });

  entries = basket.list({ category: "window_close" });
  assert.equal(entries.length, 1);
  assert.match(entries[0].details, /工作区：\/tmp\/demo/);

  basket.captureToast("请先选择一个终端会话。", "warn", { timestamp: 30_000 });
  basket.captureToast("请先选择一个终端会话。", "warn", { timestamp: 31_500 });
  entries = basket.list({ category: "warn" });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, 2);
});

test("enforces 200-item cap and tracks unreadCount and markAllRead", () => {
  const { basket } = loadBasketWithStorage();

  for (let i = 1; i <= 215; i += 1) {
    basket.captureToast(`消息 #${i}`, "info", { timestamp: 1000 + i * 4000 });
  }

  const all = basket.list();
  assert.equal(all.length, 200);
  assert.equal(all[0].message, "消息 #215");
  assert.equal(all[all.length - 1].message, "消息 #16");
  assert.equal(basket.unreadCount(), 200);

  basket.markAllRead();
  assert.equal(basket.unreadCount(), 0);

  basket.captureToast("新到达消息", "ok", { timestamp: Date.now() + 5000 });
  assert.equal(basket.unreadCount(), 1);

  basket.clear();
  assert.equal(basket.list().length, 0);
  assert.equal(basket.unreadCount(), 0);
});

test("recordQuotaChange records baseline silently, logs changes, and records errors", () => {
  const { basket } = loadBasketWithStorage();

  // First snapshot establishes baseline without spamming a change toast.
  const first = basket.recordQuotaChange({
    provider: "agy",
    accountId: "acc-1",
    accountName: "主力AGY",
    afterLabel: "额度: 5h 100% | 周 100%",
  });
  assert.equal(first, null);
  assert.equal(basket.list().length, 0);

  // Same label produces no change entry.
  const same = basket.recordQuotaChange({
    provider: "agy",
    accountId: "acc-1",
    accountName: "主力AGY",
    afterLabel: "额度: 5h 100% | 周 100%",
  });
  assert.equal(same, null);

  // Changed label logs a quota change entry with before/after details.
  const changed = basket.recordQuotaChange({
    provider: "agy",
    accountId: "acc-1",
    accountName: "主力AGY",
    afterLabel: "额度: 5h 80% | 周 95%",
  });
  assert.ok(changed);
  assert.equal(changed.category, "quota");
  assert.match(changed.message, /主力AGY/);
  assert.match(changed.message, /100%.*→.*80%/);
  assert.match(changed.details, /变化前：额度: 5h 100% \| 周 100%/);
  assert.match(changed.details, /变化后：额度: 5h 80% \| 周 95%/);

  // Explicit error logs warn entry.
  const errEntry = basket.recordQuotaChange({
    provider: "codex",
    accountId: "cx-1",
    accountName: "CodexOne",
    error: "token expired",
  });
  assert.ok(errEntry);
  assert.equal(errEntry.tone, "warn");
  assert.equal(errEntry.category, "quota");
  assert.match(errEntry.details, /token expired/);
});

test("recordAgyActivateTimersResult captures per-account successes & failures and dedupes", () => {
  const { basket } = loadBasketWithStorage();

  // Running tasks are ignored.
  assert.equal(
    basket.recordAgyActivateTimersResult({ running: true, total: 2 }),
    null,
  );

  const task = {
    running: false,
    total: 3,
    completed: 3,
    succeeded: 2,
    failed: 1,
    prompt: "回复OK",
    restored_original: true,
    started_at_ms: 1700000000000,
    finished_at_ms: 1700000015000,
    results: [
      { id: "a1", name: "号1", email: "a1@test", ok: true, reply_preview: "OK", duration_ms: 1200 },
      { id: "a2", name: "号2", email: "a2@test", ok: true, reply_preview: "好的", duration_ms: 2500 },
      { id: "a3", name: "号3", email: "a3@test", ok: false, error: "403 Forbidden", duration_ms: 800 },
    ],
    errors: ["号3：403 Forbidden"],
  };

  const entry = basket.recordAgyActivateTimersResult(task);
  assert.ok(entry);
  assert.equal(entry.category, "agy_timer");
  assert.equal(entry.tone, "warn");
  assert.match(entry.message, /成功 2\/3，失败 1，已恢复原账号/);
  assert.match(entry.details, /【成功 \(2\)】/);
  assert.match(entry.details, /✓ 号1 \(1\.2s\) · OK/);
  assert.match(entry.details, /【失败 \(1\)】/);
  assert.match(entry.details, /✗ 号3 \(0\.8s\) · 403 Forbidden/);

  // Re-syncing the same finished task does not create a duplicate.
  basket.recordAgyActivateTimersResult(task);
  assert.equal(basket.list({ category: "agy_timer" }).length, 1);

  // Search filtering matches account names in details.
  assert.equal(basket.list({ query: "403 Forbidden" }).length, 1);
  assert.equal(basket.list({ query: "不存在" }).length, 0);
});

test("static HTML and JS files wire unified toast choke points and 消息动态 UI", () => {
  const readStatic = (rel) => readFileSync(new URL(`../static/${rel}`, import.meta.url), "utf8");

  const terminalHtml = readStatic("terminal.html");
  assert.match(terminalHtml, /\/assets\/message-basket\.js/);
  assert.match(terminalHtml, /\/assets\/terminal-message-basket\.js/);
  assert.match(terminalHtml, /id="terminal-message-basket-open"[^>]*><span>消息动态<\/span>/);
  assert.match(terminalHtml, /id="terminal-message-basket-dialog"/);

  const indexHtml = readStatic("index.html");
  assert.match(indexHtml, /\/assets\/message-basket\.js/);

  const terminalJs = readStatic("terminal.js");
  assert.match(terminalJs, /function updateStatus\(message, tone, options = null\)/);
  assert.match(terminalJs, /WebClxMessageBasket\.captureToast/);

  const appJs = readStatic("app.js");
  assert.match(appJs, /function showToast\(message, tone = "info", duration = 0, options = null\)/);
  assert.match(appJs, /WebClxMessageBasket\.captureToast/);

  const connJs = readStatic("terminal-layout-connection.js");
  assert.match(connJs, /message\.action === "deleted"/);
  assert.match(connJs, /session-close:/);

  const sessionsJs = readStatic("terminal-sessions.js");
  assert.match(sessionsJs, /category: "window_close"/);

  const toolActionsJs = readStatic("terminal-tool-actions.js");
  assert.match(toolActionsJs, /recordAgyActivateTimersResult\(task\)/);

  const specifiedTaskJs = readStatic("terminal-specified-task.js");
  assert.match(specifiedTaskJs, /WebClxMessageBasket\.captureToast/);
  assert.match(specifiedTaskJs, /WebClxMessageBasket\.recordQuotaChange/);
});

function createMockElement(tagName = "div") {
  const listeners = new Map();
  const children = [];
  const classes = new Set();
  const attrs = new Map();
  let textContentValue = "";
  return {
    tagName: String(tagName).toUpperCase(),
    children,
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    open: false,
    value: "",
    get textContent() {
      return textContentValue;
    },
    set textContent(v) {
      textContentValue = String(v ?? "");
      children.length = 0;
    },
    className: "",
    classList: {
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (force) {
          classes.add(name);
        } else {
          classes.delete(name);
        }
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
      if (k === "open") this.open = true;
    },
    removeAttribute(k) {
      attrs.delete(k);
      if (k === "open") this.open = false;
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    append(...nodes) {
      children.push(...nodes);
    },
    appendChild(node) {
      if (node && Array.isArray(node.children) && node.isFragment) {
        children.push(...node.children);
      } else {
        children.push(node);
      }
      return node;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, extra = {}) {
      const list = listeners.get(type) || [];
      const event = { currentTarget: this, target: this, ...extra };
      for (const fn of list) {
        fn(event);
      }
    },
  };
}

test("prevents markAllRead infinite recursion on dialog open, incoming toast, clear, and naive subscribers", async () => {
  const { basket } = loadBasketWithStorage();
  basket.captureToast("历史未读消息", "info", { timestamp: 1000 });
  assert.equal(basket.unreadCount(), 1);

  let markAllReadCalls = 0;
  const origMarkAllRead = basket.markAllRead;
  const wrappedBasket = {
    ...basket,
    markAllRead(options) {
      markAllReadCalls += 1;
      assert.ok(markAllReadCalls <= 10, `markAllRead recursion detected: ${markAllReadCalls} calls`);
      return origMarkAllRead(options);
    },
  };

  const ids = {
    "terminal-message-basket-open": createMockElement("button"),
    "terminal-message-basket-badge": createMockElement("span"),
    "terminal-message-basket-dialog": (() => {
      const el = createMockElement("dialog");
      el.showModal = function showModal() {
        this.open = true;
      };
      el.close = function close() {
        this.open = false;
      };
      return el;
    })(),
    "terminal-message-basket-count": createMockElement("span"),
    "terminal-message-basket-sync-agy": createMockElement("button"),
    "terminal-message-basket-clear": createMockElement("button"),
    "terminal-message-basket-close": createMockElement("button"),
    "terminal-message-basket-filters": createMockElement("div"),
    "terminal-message-basket-search": createMockElement("input"),
    "terminal-message-basket-list": createMockElement("div"),
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevElement = globalThis.Element;
  const prevRequestJson = globalThis.requestJson;
  const uiModPath = require.resolve("../static/terminal-message-basket.js");

  try {
    globalThis.Element = class MockElement {};
    globalThis.requestJson = async () => ({ activate_timers: null });
    globalThis.window = {
      WebClxMessageBasket: wrappedBasket,
      setTimeout: () => 0,
    };
    globalThis.document = {
      readyState: "complete",
      getElementById(id) {
        return ids[id] || null;
      },
      createElement(tag) {
        return createMockElement(tag);
      },
      createDocumentFragment() {
        const frag = createMockElement("#fragment");
        frag.isFragment = true;
        return frag;
      },
      addEventListener() {},
    };

    delete require.cache[uiModPath];
    require(uiModPath);

    // (a) Opening the dialog must not recursively re-trigger markAllRead.
    ids["terminal-message-basket-open"].dispatchEvent("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(ids["terminal-message-basket-dialog"].open, true);
    assert.equal(markAllReadCalls, 1);
    assert.equal(basket.unreadCount(), 0);

    // (b) Receiving a new message while dialog is open triggers at most 1 silent markAllRead.
    basket.captureToast("弹窗打开时到达的新消息", "ok", { timestamp: Date.now() + 2000 });
    assert.equal(markAllReadCalls, 2);
    assert.equal(basket.unreadCount(), 0);

    // (c) Clicking clear while dialog is open must not trigger recursion.
    ids["terminal-message-basket-clear"].dispatchEvent("click");
    assert.equal(basket.list().length, 0);
    assert.ok(markAllReadCalls <= 3);

    // (d) Even an external naive subscriber calling bare markAllRead() converges cleanly.
    let naiveCalls = 0;
    const unsubscribe = basket.subscribe(() => {
      naiveCalls += 1;
      assert.ok(naiveCalls <= 5, `naive subscriber loop: ${naiveCalls}`);
      basket.markAllRead();
    });
    basket.captureToast("外部朴素订阅消息", "info", { timestamp: Date.now() + 5000 });
    unsubscribe();
    assert.equal(basket.unreadCount(), 0);
    assert.ok(naiveCalls <= 2);
  } finally {
    delete require.cache[uiModPath];
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevElement === undefined) delete globalThis.Element;
    else globalThis.Element = prevElement;
    if (prevRequestJson === undefined) delete globalThis.requestJson;
    else globalThis.requestJson = prevRequestJson;
  }
});

test("preserves in-memory state across QuotaExceededError on entries, lastReadAt, and quotaSnapshots, and recovers when storage clears", () => {
  const store = new Map();
  let failWrites = false;
  const quotaStorage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      if (failWrites) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };

  globalThis.localStorage = quotaStorage;
  const modPath = require.resolve("../static/message-basket.js");
  delete require.cache[modPath];
  const basket = require(modPath);
  basket.resetForTests();

  // Channel 1 (entries): write A successfully, then fail storage write on B.
  basket.captureToast("消息 A", "info", { timestamp: 1000 });
  assert.equal(basket.isStorageDegraded(), false);

  failWrites = true;
  basket.captureToast("消息 B", "ok", { timestamp: 6000 });
  assert.equal(basket.isStorageDegraded(), true);
  const afterB = basket.list().map((item) => item.message);
  assert.deepEqual(afterB, ["消息 B", "消息 A"]);

  // Channel 2 (lastReadAt): markAllRead must keep unreadCount at 0 even when setItem fails.
  basket.markAllRead();
  assert.equal(basket.unreadCount(), 0);
  assert.equal(basket.isStorageDegraded(), true);

  // Channel 3 (quotaSnapshots): baseline before failure, update during failure, then repeat must dedupe.
  failWrites = false;
  basket.captureToast("恢复探针", "info", { timestamp: 10_000 });
  basket.markAllRead();
  assert.equal(basket.isStorageDegraded(), false);
  assert.equal(
    basket.recordQuotaChange({
      provider: "agy",
      accountId: "acc-q",
      accountName: "测试号",
      afterLabel: "5h 100%",
    }),
    null,
  );

  failWrites = true;
  const changed = basket.recordQuotaChange({
    provider: "agy",
    accountId: "acc-q",
    accountName: "测试号",
    afterLabel: "5h 60%",
  });
  assert.ok(changed);
  assert.match(changed.message, /100%.*→.*60%/);
  assert.equal(basket.isStorageDegraded(), true);

  // Repeating the same new label must return null instead of re-reading stale disk snapshot.
  const repeated = basket.recordQuotaChange({
    provider: "agy",
    accountId: "acc-q",
    accountName: "测试号",
    afterLabel: "5h 60%",
  });
  assert.equal(repeated, null);

  // When storage becomes writable again, subsequent writes heal degraded state across all channels.
  failWrites = false;
  basket.captureToast("消息 C", "info", { timestamp: 20_000 });
  basket.markAllRead();
  basket.recordQuotaChange({
    provider: "agy",
    accountId: "acc-q",
    accountName: "测试号",
    afterLabel: "5h 55%",
  });
  assert.equal(basket.isStorageDegraded(), false);
  const persisted = JSON.parse(store.get(basket.STORAGE_KEY));
  assert.match(persisted[0].message, /5h 60%.*→.*5h 55%/);
  assert.ok(persisted.some((item) => item.message === "消息 C"));
  assert.ok(persisted.some((item) => item.message === "消息 B"));
});

test("uses in-memory snapshot cache without re-reading localStorage on repeated reads", () => {
  let getItemCalls = 0;
  const store = new Map();
  globalThis.localStorage = {
    getItem(key) {
      getItemCalls += 1;
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
  const modPath = require.resolve("../static/message-basket.js");
  delete require.cache[modPath];
  const basket = require(modPath);
  basket.resetForTests();

  basket.captureToast("缓存消息 1", "info", { timestamp: 1000 });
  basket.captureToast("缓存消息 2", "ok", { timestamp: 5000 });
  const baselineGets = getItemCalls;

  for (let i = 0; i < 20; i += 1) {
    assert.equal(basket.list().length, 2);
    assert.equal(basket.counts().all, 2);
    assert.equal(basket.unreadCount(), 2);
  }
  assert.equal(getItemCalls, baselineGets);
});

test("caps persisted storage payload to MAX_STORAGE_BYTES while keeping full in-memory list", () => {
  const { basket, mockStorage } = loadBasketWithStorage();
  const bigDetails = "X".repeat(15_000);
  for (let i = 1; i <= 35; i += 1) {
    basket.captureToast(`大消息 #${i}`, "info", {
      timestamp: 1000 + i * 4000,
      details: bigDetails,
    });
  }

  assert.equal(basket.list().length, 35);
  const rawPersisted = mockStorage.getItem(basket.STORAGE_KEY);
  assert.ok(rawPersisted);
  assert.ok(rawPersisted.length <= basket.MAX_STORAGE_BYTES);
});

test("skips redundant DOM rebuilds, preserves scrollTop, and shows degraded mode indicator", async () => {
  let failWrites = false;
  const store = new Map();
  globalThis.localStorage = {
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
  const modPath = require.resolve("../static/message-basket.js");
  delete require.cache[modPath];
  const basket = require(modPath);
  basket.resetForTests();
  basket.captureToast("首条消息", "info", { timestamp: 1000 });

  const listEl = createMockElement("div");
  listEl.scrollTop = 0;
  let appendCalls = 0;
  const origAppendChild = listEl.appendChild.bind(listEl);
  listEl.appendChild = function trackedAppendChild(node) {
    appendCalls += 1;
    return origAppendChild(node);
  };

  const countEl = createMockElement("span");
  const ids = {
    "terminal-message-basket-open": createMockElement("button"),
    "terminal-message-basket-badge": createMockElement("span"),
    "terminal-message-basket-dialog": (() => {
      const el = createMockElement("dialog");
      el.showModal = function showModal() {
        this.open = true;
      };
      el.close = function close() {
        this.open = false;
      };
      return el;
    })(),
    "terminal-message-basket-count": countEl,
    "terminal-message-basket-sync-agy": createMockElement("button"),
    "terminal-message-basket-clear": createMockElement("button"),
    "terminal-message-basket-close": createMockElement("button"),
    "terminal-message-basket-filters": createMockElement("div"),
    "terminal-message-basket-search": createMockElement("input"),
    "terminal-message-basket-list": listEl,
  };

  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevElement = globalThis.Element;
  const prevRequestJson = globalThis.requestJson;
  const uiModPath = require.resolve("../static/terminal-message-basket.js");

  try {
    globalThis.Element = class MockElement {};
    globalThis.requestJson = async () => ({ activate_timers: null });
    globalThis.window = {
      WebClxMessageBasket: basket,
      WebClxAgyTaskStatus: basket.agyTaskStatus,
      setTimeout: () => 0,
      clearTimeout: () => {},
    };
    globalThis.document = {
      readyState: "complete",
      getElementById(id) {
        return ids[id] || null;
      },
      createElement(tag) {
        return createMockElement(tag);
      },
      createDocumentFragment() {
        const frag = createMockElement("#fragment");
        frag.isFragment = true;
        return frag;
      },
      addEventListener() {},
    };

    delete require.cache[uiModPath];
    require(uiModPath);

    ids["terminal-message-basket-open"].dispatchEvent("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(appendCalls, 1);

    // User scrolls down, then triggers a no-op sync that produces identical list signature.
    listEl.scrollTop = 120;
    ids["terminal-message-basket-sync-agy"].dispatchEvent("click");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(appendCalls, 1);
    assert.equal(listEl.scrollTop, 120);

    // Trigger QuotaExceededError and add a new message: count shows degraded indicator and scrollTop is preserved.
    failWrites = true;
    basket.captureToast("降级模式新消息", "warn", { timestamp: Date.now() + 5000 });
    assert.equal(appendCalls, 2);
    assert.equal(listEl.scrollTop, 120);
    assert.match(countEl.textContent, /仅内存模式/);
  } finally {
    delete require.cache[uiModPath];
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevElement === undefined) delete globalThis.Element;
    else globalThis.Element = prevElement;
    if (prevRequestJson === undefined) delete globalThis.requestJson;
    else globalThis.requestJson = prevRequestJson;
  }
});

test("WebClxAgyTaskStatus coalesces concurrent fetches, serves TTL cache, supports force, and ignores stale responses", async () => {
  const { basket } = loadBasketWithStorage();
  const statusClient = basket.agyTaskStatus;

  let fetchCalls = 0;
  let resolveSlow;
  const slowPromise = new Promise((resolve) => {
    resolveSlow = resolve;
  });

  // 3 concurrent callers share 1 in-flight request.
  const p1 = statusClient.fetch({
    fetcher: () => {
      fetchCalls += 1;
      return slowPromise;
    },
    ttlMs: 5000,
  });
  const p2 = statusClient.fetch({
    fetcher: () => {
      fetchCalls += 1;
      return Promise.resolve({ seq: 99 });
    },
    ttlMs: 5000,
  });
  const p3 = statusClient.fetch({
    fetcher: () => {
      fetchCalls += 1;
      return Promise.resolve({ seq: 100 });
    },
    ttlMs: 5000,
  });
  assert.equal(fetchCalls, 1);

  // Forced newer request finishes before the older slow request: stale slow response must not overwrite newer cache.
  const pFast = statusClient.fetch({
    force: true,
    fetcher: () => {
      fetchCalls += 1;
      return Promise.resolve({ ok: true, rev: "newer" });
    },
    ttlMs: 5000,
  });
  assert.equal(fetchCalls, 2);
  const fastResult = await pFast;
  assert.equal(fastResult.rev, "newer");

  resolveSlow({ ok: true, rev: "stale" });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.rev, "newer");
  assert.equal(r2.rev, "newer");
  assert.equal(r3.rev, "newer");

  // Subsequent fetch within TTL hits cache without calling fetcher again.
  const cachedResult = await statusClient.fetch({
    fetcher: () => {
      fetchCalls += 1;
      return Promise.resolve({ ok: true, rev: "should-not-run" });
    },
    ttlMs: 5000,
  });
  assert.equal(cachedResult.rev, "newer");
  assert.equal(fetchCalls, 2);
});

test("togglePin prioritizes pinned entries stably and sessions() aggregates session filters", () => {
  const { basket } = loadBasketWithStorage();
  const e1 = basket.captureToast("终端A消息1", "info", {
    timestamp: 1000,
    sessionId: "s1",
    sessionName: "webClx_1",
  });
  const e2 = basket.captureToast("终端B消息1", "warn", {
    timestamp: 5000,
    sessionId: "s2",
    sessionName: "webClx_2",
  });
  const e3 = basket.captureToast("终端A消息2", "ok", {
    timestamp: 9000,
    sessionId: "s1",
    sessionName: "webClx_1",
  });

  // Default order: newest first (e3, e2, e1).
  assert.deepEqual(
    basket.list().map((e) => e.id),
    [e3.id, e2.id, e1.id],
  );

  // Pin e1 -> moves to top; unpin -> returns to original chronological position.
  assert.equal(basket.togglePin(e1.id), true);
  assert.deepEqual(
    basket.list().map((e) => e.id),
    [e1.id, e3.id, e2.id],
  );
  assert.deepEqual(
    basket.list({ pinnedOnly: true }).map((e) => e.id),
    [e1.id],
  );
  assert.equal(basket.togglePin(e1.id), false);
  assert.deepEqual(
    basket.list().map((e) => e.id),
    [e3.id, e2.id, e1.id],
  );

  // Session aggregation & filtering.
  const sessList = basket.sessions();
  assert.deepEqual(
    sessList.map((s) => ({ key: s.key, count: s.count, name: s.sessionName })),
    [
      { key: "id:s1", count: 2, name: "webClx_1" },
      { key: "id:s2", count: 1, name: "webClx_2" },
    ],
  );
  assert.equal(basket.list({ sessionId: "s1" }).length, 2);
  assert.equal(basket.list({ sessionName: "webClx_2" }).length, 1);
  assert.equal(basket.togglePin("missing-id"), null);
});

test("renders pin/remove controls, session filter dropdown, and contextual quick actions", async () => {
  const { basket } = loadBasketWithStorage();
  const eQuota = basket.captureToast("AGY 账号「主力」额度刷新失败", "warn", {
    timestamp: 1000,
    category: "quota",
  });
  const eTerm = basket.captureToast("终端 webClx_9 编译完成", "ok", {
    timestamp: 6000,
    sessionId: "s9",
    sessionName: "webClx_9",
  });

  const listEl = createMockElement("div");
  listEl.scrollTop = 0;
  const sessionFilterEl = createMockElement("select");
  const dialogEl = (() => {
    const el = createMockElement("dialog");
    el.showModal = function showModal() {
      this.open = true;
    };
    el.close = function close() {
      this.open = false;
    };
    return el;
  })();

  const ids = {
    "terminal-message-basket-open": createMockElement("button"),
    "terminal-message-basket-badge": createMockElement("span"),
    "terminal-message-basket-dialog": dialogEl,
    "terminal-message-basket-count": createMockElement("span"),
    "terminal-message-basket-sync-agy": createMockElement("button"),
    "terminal-message-basket-clear": createMockElement("button"),
    "terminal-message-basket-close": createMockElement("button"),
    "terminal-message-basket-filters": createMockElement("div"),
    "terminal-message-basket-search": createMockElement("input"),
    "terminal-message-basket-session-filter": sessionFilterEl,
    "terminal-message-basket-list": listEl,
  };

  function walkNodes(root, acc = []) {
    if (!root || !Array.isArray(root.children)) return acc;
    for (const child of root.children) {
      acc.push(child);
      walkNodes(child, acc);
    }
    return acc;
  }

  const jumpedSessions = [];
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  const prevElement = globalThis.Element;
  const prevRequestJson = globalThis.requestJson;
  const prevSelectSession = globalThis.selectSession;
  const uiModPath = require.resolve("../static/terminal-message-basket.js");

  try {
    globalThis.Element = class MockElement {};
    globalThis.requestJson = async () => ({ activate_timers: null });
    globalThis.selectSession = (sid, opts) => {
      jumpedSessions.push({ sid, opts });
    };
    globalThis.window = {
      WebClxMessageBasket: basket,
      WebClxAgyTaskStatus: basket.agyTaskStatus,
      setTimeout: () => 0,
      clearTimeout: () => {},
    };
    globalThis.document = {
      readyState: "complete",
      getElementById(id) {
        return ids[id] || null;
      },
      createElement(tag) {
        return createMockElement(tag);
      },
      createDocumentFragment() {
        const frag = createMockElement("#fragment");
        frag.isFragment = true;
        return frag;
      },
      addEventListener() {},
    };

    delete require.cache[uiModPath];
    require(uiModPath);

    ids["terminal-message-basket-open"].dispatchEvent("click");
    await new Promise((resolve) => setImmediate(resolve));

    // Session filter options include 全部终端 + webClx_9.
    assert.equal(sessionFilterEl.children.length, 2);
    assert.equal(sessionFilterEl.children[1].value, "id:s9");

    // Quick actions include 定位终端, 编译任务, and 账号管理.
    let allNodes = walkNodes(listEl);
    const jumpBtn = allNodes.find((n) => n.dataset?.action === "jump-session");
    const compileLink = allNodes.find((n) => n.dataset?.action === "open-compile");
    const accountLink = allNodes.find((n) => n.dataset?.action === "open-accounts");
    assert.ok(jumpBtn);
    assert.equal(compileLink.href, "/settings/compile");
    assert.equal(accountLink.href, "/settings/model");

    // Pin the older quota entry -> moves to first card.
    const pinBtns = allNodes.filter((n) => n.className?.includes("terminal-message-basket-pin"));
    assert.equal(pinBtns.length, 2);
    pinBtns[1].dispatchEvent("click");
    assert.equal(basket.list()[0].id, eQuota.id);

    // Filter by terminal session s9 -> only eTerm shows.
    sessionFilterEl.value = "id:s9";
    sessionFilterEl.dispatchEvent("change");
    allNodes = walkNodes(listEl);
    const texts = allNodes.filter((n) => n.className === "terminal-message-basket-text").map((n) => n.textContent);
    assert.deepEqual(texts, [eTerm.message]);

    // Click 定位终端 -> closes dialog and calls selectSession("s9", { connect: true }).
    const filteredJumpBtn = allNodes.find((n) => n.dataset?.action === "jump-session");
    filteredJumpBtn.dispatchEvent("click");
    assert.equal(dialogEl.open, false);
    assert.deepEqual(jumpedSessions, [{ sid: "s9", opts: { connect: true } }]);

    // Reopen, reset filter, and remove eQuota via 删除 button.
    sessionFilterEl.value = "";
    sessionFilterEl.dispatchEvent("change");
    ids["terminal-message-basket-open"].dispatchEvent("click");
    await new Promise((resolve) => setImmediate(resolve));
    allNodes = walkNodes(listEl);
    const removeBtns = allNodes.filter((n) => n.className?.includes("terminal-message-basket-remove"));
    assert.equal(removeBtns.length, 2);
    removeBtns[0].dispatchEvent("click");
    assert.deepEqual(
      basket.list().map((e) => e.id),
      [eTerm.id],
    );
  } finally {
    delete require.cache[uiModPath];
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
    if (prevElement === undefined) delete globalThis.Element;
    else globalThis.Element = prevElement;
    if (prevRequestJson === undefined) delete globalThis.requestJson;
    else globalThis.requestJson = prevRequestJson;
    if (prevSelectSession === undefined) delete globalThis.selectSession;
    else globalThis.selectSession = prevSelectSession;
  }
});

test("WebClxPollScheduler deduplicates in-flight ticks, skips hidden pages, resumes on visible, and applies exponential backoff", async () => {
  const prevDocument = globalThis.document;
  const visibilityListeners = [];
  const docMock = {
    visibilityState: "visible",
    addEventListener(type, fn) {
      if (type === "visibilitychange") visibilityListeners.push(fn);
    },
  };
  globalThis.document = docMock;
  try {
    const modPath = require.resolve("../static/message-basket.js");
    delete require.cache[modPath];
    const basket = require(modPath);
    basket.resetForTests();

    const scheduler = basket.pollScheduler;
    assert.ok(scheduler);

    let activeCount = 0;
    let maxConcurrent = 0;
    let shouldFail = false;
    let totalCalls = 0;
    let resolveInFlight;

    const poller = scheduler.createPoller({
      id: "unit-poll-test",
      intervalMs: 25,
      maxBackoffMs: 120,
      pauseWhenHidden: true,
      runImmediateOnVisible: true,
      fn: () => {
        totalCalls += 1;
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        if (shouldFail) {
          activeCount -= 1;
          return Promise.reject(new Error("boom"));
        }
        return new Promise((resolve) => {
          resolveInFlight = () => {
            activeCount -= 1;
            resolve("ok");
          };
        });
      },
    });

    // In-flight deduplication: two triggers share one execution.
    const p1 = poller.trigger(true);
    const p2 = poller.trigger(true);
    assert.equal(p1, p2);
    assert.equal(totalCalls, 1);
    assert.equal(maxConcurrent, 1);
    resolveInFlight();
    await p1;

    // Hidden page pause & resume on visibilitychange.
    poller.start();
    docMock.visibilityState = "hidden";
    await poller.trigger(false);
    assert.equal(totalCalls, 1);
    assert.equal(poller.getStats().skippedHiddenCount, 1);

    docMock.visibilityState = "visible";
    visibilityListeners.forEach((fn) => fn());
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(totalCalls, 2);
    resolveInFlight();
    await new Promise((resolve) => setImmediate(resolve));

    // Exponential backoff on errors and stats visibility.
    shouldFail = true;
    await poller.trigger(true);
    assert.equal(poller.getStats().consecutiveErrors, 1);
    assert.equal(poller.getStats().currentDelayMs, 50);

    await poller.trigger(true);
    assert.equal(poller.getStats().consecutiveErrors, 2);
    assert.equal(poller.getStats().currentDelayMs, 100);

    await poller.trigger(true);
    assert.equal(poller.getStats().consecutiveErrors, 3);
    assert.equal(poller.getStats().currentDelayMs, 120);

    const listed = scheduler.listStats();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "unit-poll-test");
    assert.equal(listed[0].errorCount, 3);

    poller.stop();
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test("terminal-paste polling propagates failures to WebClxPollScheduler backoff and resets on recovery", async () => {
  const vm = require("node:vm");
  const { readFileSync } = require("node:fs");
  const basketSrc = readFileSync(require.resolve("../static/message-basket.js"), "utf8");
  const pasteSrc = readFileSync(require.resolve("../static/terminal-paste.js"), "utf8");

  let requestShouldFail = true;
  let requestCalls = 0;
  const noop = () => {};
  const warnOrig = console.warn;
  console.warn = noop;
  let poller = null;
  try {
    const unrefTimeout = (fn, ms) => {
      const id = setTimeout(fn, ms);
      id.unref?.();
      return id;
    };
    const sandbox = {
      window: {
        setInterval: () => 1,
        clearInterval: noop,
        setTimeout: unrefTimeout,
        clearTimeout,
        addEventListener: noop,
      },
      document: { visibilityState: "visible", addEventListener: noop },
      localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
      state: { activeSessionId: "" },
      terminalPasteScheduleChipEl: null,
      terminalPasteScheduledTasks: new Map(),
      terminalAutoContinueScheduledTasks: new Map(),
      terminalPasteScheduledCountdownTimer: null,
      updateStatus: noop,
      requestJson: async () => {
        requestCalls += 1;
        if (requestShouldFail) throw new Error("network down");
        return { tasks: [], auto_continue_tasks: [] };
      },
      setTimeout: unrefTimeout,
      clearTimeout,
      console,
      Date,
      Math,
      Promise,
    };
    sandbox.globalThis = sandbox;
    sandbox.window.localStorage = sandbox.localStorage;
    vm.createContext(sandbox);
    vm.runInContext(basketSrc, sandbox);
    vm.runInContext(pasteSrc, sandbox);

    sandbox.ensureTerminalPasteScheduledRefreshTimer();
    poller = sandbox.terminalPasteScheduledCountdownTimer;
    assert.ok(poller && typeof poller.trigger === "function");

    await poller.trigger(true);
    await poller.trigger(true);
    await poller.trigger(true);

    assert.equal(requestCalls, 6);
    const stats = poller.getStats();
    assert.equal(stats.runCount, 3);
    assert.equal(stats.errorCount, 3);
    assert.equal(stats.consecutiveErrors, 3);
    assert.equal(stats.currentDelayMs, 24_000);
    assert.match(stats.lastError, /network down/);

    // Next successful poll resets consecutiveErrors and delay back to 3000ms.
    requestShouldFail = false;
    await poller.trigger(true);
    const recovered = poller.getStats();
    assert.equal(recovered.consecutiveErrors, 0);
    assert.equal(recovered.currentDelayMs, 3000);
  } finally {
    poller?.stop?.();
    console.warn = warnOrig;
  }
});

test("invalidates memoryQuotaSnapshots across tabs on storage event", () => {
  const vm = require("node:vm");
  const { readFileSync } = require("node:fs");
  const basketSrc = readFileSync(require.resolve("../static/message-basket.js"), "utf8");

  const sharedStore = new Map();
  const tabListeners = new Map();

  function createTab(tabName) {
    tabListeners.set(tabName, []);
    const sandbox = {
      localStorage: {
        getItem(key) {
          return sharedStore.has(key) ? sharedStore.get(key) : null;
        },
        setItem(key, value) {
          sharedStore.set(key, String(value));
          for (const [otherTab, listeners] of tabListeners.entries()) {
            if (otherTab === tabName) continue;
            listeners.forEach((fn) => fn({ key }));
          }
        },
        removeItem(key) {
          sharedStore.delete(key);
        },
      },
      addEventListener(type, fn) {
        if (type === "storage") tabListeners.get(tabName).push(fn);
      },
      Date,
      Math,
      JSON,
      console,
    };
    sandbox.globalThis = sandbox;
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(basketSrc, sandbox);
    return sandbox.WebClxMessageBasket;
  }

  const tabA = createTab("A");
  const tabB = createTab("B");

  // Both tabs observe initial 90%.
  tabA.recordQuotaChange({ provider: "agy", accountId: "acc-multi", accountName: "多标签号", afterLabel: "5h 90%" });
  tabB.recordQuotaChange({ provider: "agy", accountId: "acc-multi", accountName: "多标签号", afterLabel: "5h 90%" });

  // Tab A observes drop 90% -> 80%.
  const evA = tabA.recordQuotaChange({ provider: "agy", accountId: "acc-multi", accountName: "多标签号", afterLabel: "5h 80%" });
  assert.match(evA.message, /90%.*→.*80%/);

  // Tab B later observes 70%: must compare against Tab A's synced 80% baseline, NOT stale 90%.
  const evB = tabB.recordQuotaChange({ provider: "agy", accountId: "acc-multi", accountName: "多标签号", afterLabel: "5h 70%" });
  assert.match(evB.message, /80%.*→.*70%/);
});

test("enforces exact UTF-8 byte cap MAX_STORAGE_BYTES for multi-byte Chinese payloads", () => {
  const { basket, mockStorage } = loadBasketWithStorage();
  const chineseDetails = "中".repeat(10_000);
  for (let i = 1; i <= 30; i += 1) {
    basket.captureToast(`中文长消息 #${i}`, "info", {
      timestamp: 1000 + i * 4000,
      details: chineseDetails,
    });
  }

  const rawPersisted = mockStorage.getItem(basket.STORAGE_KEY);
  assert.ok(rawPersisted);
  const utf8Bytes = Buffer.byteLength(rawPersisted, "utf8");
  assert.ok(utf8Bytes <= basket.MAX_STORAGE_BYTES, `expected <= ${basket.MAX_STORAGE_BYTES} UTF-8 bytes, got ${utf8Bytes}`);
  assert.equal(basket.isStorageDegraded(), true);
});

test("trims oversized 90,000-char Chinese message body without wiping persisted history on reload", () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
  };
  const modPath = require.resolve("../static/message-basket.js");
  delete require.cache[modPath];
  const basket = require(modPath);
  basket.resetForTests();

  for (let i = 1; i <= 10; i += 1) {
    basket.captureToast(`历史普通消息 #${i}`, "info", { timestamp: 1000 + i * 4000 });
  }
  const hugeBody = "巨".repeat(90_000);
  basket.captureToast(hugeBody, "warn", { timestamp: 100_000 });

  assert.equal(basket.list().length, 11);
  assert.equal(basket.list()[0].message.length, 90_000);

  const rawPersisted = store.get(basket.STORAGE_KEY);
  assert.ok(rawPersisted && rawPersisted !== "[]");
  const utf8Bytes = Buffer.byteLength(rawPersisted, "utf8");
  assert.ok(utf8Bytes <= basket.MAX_STORAGE_BYTES);

  // Fresh module reload recovers both the trimmed newest entry and prior history.
  delete require.cache[modPath];
  const reloadedBasket = require(modPath);
  const reloaded = reloadedBasket.list();
  assert.equal(reloaded.length, 11);
  assert.ok(reloaded[0].message.endsWith("…"));
  assert.ok(reloaded.some((item) => item.message === "历史普通消息 #1"));
});
