import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const scriptSource = readFileSync(new URL("../static/terminal-quick-search.js", import.meta.url), "utf8");

function createMockElement(tagName = "div") {
  const listeners = new Map();
  const children = [];
  const attrs = new Map();
  let textValue = "";
  const classes = new Set();
  return {
    tagName: tagName.toUpperCase(),
    id: "",
    value: "",
    open: false,
    dataset: {},
    children,
    className: "",
    classList: {
      toggle(name, force) {
        if (force) classes.add(name);
        else classes.delete(name);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(type, extra = {}) {
      const evt = {
        type,
        preventDefault() {},
        stopPropagation() {},
        ...extra,
      };
      for (const fn of listeners.get(type) || []) fn(evt);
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
    scrollIntoView() {},
    get textContent() {
      return textValue;
    },
    set textContent(v) {
      textValue = String(v ?? "");
      if (textValue === "") children.length = 0;
    },
  };
}

function setupQuickSearchSandbox({ sessions = [], scenes = [], messages = [] } = {}) {
  const selectedSessions = [];
  const docListeners = [];
  const ids = {
    "terminal-quick-search-open": createMockElement("button"),
    "terminal-quick-search-dialog": createMockElement("dialog"),
    "terminal-quick-search-close": createMockElement("button"),
    "terminal-quick-search-input": createMockElement("input"),
    "terminal-quick-search-list": createMockElement("div"),
  };

  const sandbox = {
    state: { sessions, activeSessionId: sessions[0]?.id || "" },
    WebClxWorkspaceScenes: { list: () => scenes, openDialog: () => {} },
    WebClxMessageBasket: { list: () => messages },
    selectSession: (sid, opts) => {
      selectedSessions.push({ sid, opts });
    },
    document: {
      readyState: "complete",
      activeElement: null,
      getElementById: (id) => ids[id] || null,
      createElement: (tag) => createMockElement(tag),
      addEventListener: (type, fn) => docListeners.push({ type, fn }),
    },
    location: { assign() {} },
    console,
  };
  sandbox.globalThis = sandbox;
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scriptSource, sandbox);
  return { api: sandbox.WebClxQuickSearch, ids, docListeners, selectedSessions };
}

test("shortcut matcher accepts Ctrl+Shift+K and Alt+K but NEVER hijacks Ctrl+K or IME composition", () => {
  const { api } = setupQuickSearchSandbox();
  assert.equal(api.matchesQuickSearchShortcut({ key: "k", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }), true);
  assert.equal(api.matchesQuickSearchShortcut({ key: "K", metaKey: true, shiftKey: true, altKey: false, ctrlKey: false }), true);
  assert.equal(api.matchesQuickSearchShortcut({ key: "k", altKey: true, ctrlKey: false, shiftKey: false, metaKey: false }), true);

  // CRITICAL: bare Ctrl+K toggles the soft keyboard; must remain untouched.
  assert.equal(api.matchesQuickSearchShortcut({ key: "k", ctrlKey: true, shiftKey: false, altKey: false, metaKey: false }), false);
  // IME composing must be ignored.
  assert.equal(api.matchesQuickSearchShortcut({ key: "k", altKey: true, isComposing: true }), false);
  assert.equal(api.matchesQuickSearchShortcut({ key: "k", altKey: true, keyCode: 229 }), false);
});

test("aggregates 5 sources, ranks prefix session matches cleanly, and executes keyboard Enter", () => {
  const { api, ids, docListeners, selectedSessions } = setupQuickSearchSandbox({
    sessions: [
      { id: "s10", name: "stockScreener", display_path: "/home/codes/stockScreener", group_token: "g1" },
      { id: "s11", name: "webClx_dev", display_path: "/home/codes/tools/webClx" },
    ],
    scenes: [{ id: "sc1", name: "收盘复盘场景", sessions: [{ id: "s10", title: "stockScreener" }] }],
    messages: [{ id: "m1", message: "额度切换成功", sessionName: "webClx_dev", sessionId: "s11", category: "quota" }],
  });

  const all = api.buildQuickSearchItems();
  const categories = new Set(all.map((i) => i.category));
  assert.ok(categories.has("session"));
  assert.ok(categories.has("action"));
  assert.ok(categories.has("scene"));
  assert.ok(categories.has("setting"));
  assert.ok(categories.has("message"));

  const ranked = api.filterQuickSearchItems(all, "webclx_dev");
  assert.equal(ranked[0].id, "session:s11");

  // Trigger dialog via Alt+K, filter to stockScreener, ArrowDown/Up, and Enter.
  const keyHandler = docListeners.find((l) => l.type === "keydown")?.fn;
  assert.ok(keyHandler);
  keyHandler({
    key: "k",
    altKey: true,
    ctrlKey: false,
    shiftKey: false,
    metaKey: false,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(ids["terminal-quick-search-dialog"].open, true);

  ids["terminal-quick-search-input"].value = "s";
  ids["terminal-quick-search-input"].dispatchEvent("input");
  assert.ok(ids["terminal-quick-search-list"].children.length >= 2);
  ids["terminal-quick-search-input"].dispatchEvent("keydown", { key: "ArrowDown" });
  assert.equal(ids["terminal-quick-search-list"].children[1].getAttribute("aria-selected"), "true");
  ids["terminal-quick-search-input"].dispatchEvent("keydown", { key: "ArrowUp" });
  assert.equal(ids["terminal-quick-search-list"].children[0].getAttribute("aria-selected"), "true");

  ids["terminal-quick-search-input"].value = "stock";
  ids["terminal-quick-search-input"].dispatchEvent("input");
  assert.ok(ids["terminal-quick-search-list"].children.length >= 1);

  ids["terminal-quick-search-input"].dispatchEvent("keydown", { key: "Enter" });
  assert.equal(ids["terminal-quick-search-dialog"].open, false);
  assert.equal(selectedSessions.length, 1);
  assert.equal(selectedSessions[0].sid, "s10");
});
