import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const pathUtilsSource = readFileSync(new URL("../static/app-path-utils.js", import.meta.url), "utf8");
const source = readFileSync(new URL("../static/app-workspace-history.js", import.meta.url), "utf8");

function createMockElement(tagName = "div") {
  const el = {
    tagName: tagName.toUpperCase(),
    children: [],
    dataset: {},
    className: "",
    classList: {
      classes: new Set(),
      add(...cls) { cls.forEach((c) => this.classes.add(c)); },
      remove(...cls) { cls.forEach((c) => this.classes.delete(c)); },
      contains(cls) { return this.classes.has(cls); },
    },
    _textContent: "",
    set textContent(val) {
      this._textContent = String(val);
      if (val === "") {
        this.children = [];
      }
    },
    get textContent() {
      return this._textContent;
    },
    value: "",
    checked: false,
    hidden: false,
    open: false,
    attributes: {},
    listeners: {},
    tabIndex: -1,
    setAttribute(name, val) {
      this.attributes[name] = String(val);
    },
    getAttribute(name) {
      return this.attributes[name] ?? null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...children) {
      this.children.push(...children);
    },
    replaceChildren(...children) {
      this.children = [...children];
    },
    addEventListener(type, handler) {
      if (!this.listeners[type]) {
        this.listeners[type] = [];
      }
      this.listeners[type].push(handler);
    },
    async dispatch(type, eventObj = {}) {
      const handlers = this.listeners[type] || [];
      for (const h of handlers) {
        await h(eventObj);
      }
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    querySelector(sel) {
      return this.children.find((c) => c.className?.includes(sel.replace(".", ""))) || null;
    },
    querySelectorAll(sel) {
      return this.children.filter((c) => c.className?.includes(sel.replace(".", "")));
    },
  };
  return el;
}

function createHarness() {
  const elements = {
    "terminal-input-history-dialog": createMockElement("dialog"),
    "terminal-input-history-form": createMockElement("form"),
    "terminal-input-history-title": createMockElement("h2"),
    "terminal-input-history-hide-messages": createMockElement("input"),
    "terminal-input-history-hide-compile": createMockElement("input"),
    "terminal-input-history-status": createMockElement("div"),
    "terminal-input-history-list": createMockElement("div"),
    "terminal-input-history-clear-messages": createMockElement("button"),
    "terminal-input-history-clear-compile": createMockElement("button"),
    "terminal-input-history-clear": createMockElement("button"),
    "terminal-input-history-copy": createMockElement("button"),
    "terminal-input-history-close": createMockElement("button"),
  };

  const state = {
    codexConversationRequestToken: 0,
    sessions: [],
    terminalArchives: [],
    codexConversations: [],
    workspaceDir: "/home/codes",
    workspaceHistory: [
      { path: "/home/codes/tools/webClx", last_opened_at: 1 },
    ],
    workspaceHistorySelectedPath: "/home/codes/tools/webClx",
    workspaceHistorySearchAllWorkspaces: false,
    workspaceHistorySearchQuery: "",
    workspaceHistoryRecentOnly: true,
    workspaceHistoryUserOnly: true,
  };

  let lastCopiedText = "";
  const document = {
    createElement(tag) {
      return createMockElement(tag);
    },
    getElementById(id) {
      return elements[id] || null;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  const context = vm.createContext({
    console,
    state,
    document,
    window: {
      confirm: () => true,
      hideWorkspaceHistoryTooltip: () => {},
      navigator: {
        clipboard: {
          writeText: async (text) => {
            lastCopiedText = text;
            return true;
          },
        },
      },
    },
    navigator: {
      clipboard: {
        writeText: async (text) => {
          lastCopiedText = text;
          return true;
        },
      },
    },
    sortSessionsByRecentActivity: (sessions) => sessions,
    activeTerminalSessions: (sessions) => sessions,
    sortTerminalArchives: (archives) => archives,
    normalizeAbsolutePath: (path) => String(path || "").replace(/\/$/, "") || "/",
    relativePathBetweenAbsolute: (_basePath, targetPath) => targetPath,
    sessionWorkspacePath: (session) => String(session?.display_path || session?.path || ""),
    archiveWorkspacePath: (archive) => String(archive?.cwd || ""),
    archiveResumeId: (archive) => String(archive?.resume_id || archive?.id || "").trim(),
    archiveCommand: (archive) => String(archive?.command || ""),
    shortResumeId: (id) => String(id || "").slice(0, 8),
    createActionButton: (label, action, className) => {
      const btn = createMockElement("button");
      btn.textContent = label;
      btn.className = className || "";
      return btn;
    },
    createActionLink: (label, href, className) => {
      const a = createMockElement("a");
      a.textContent = label;
      a.className = className || "";
      return a;
    },
    createPresetActionMenu: () => {
      const btn = createMockElement("button");
      btn.textContent = "…";
      return btn;
    },
    buildTerminalUrl: () => "#",
    attachWorkspaceHistoryTooltip: () => {},
    workspaceHistoryRefreshButton: { disabled: false },
    workspaceHistoryStatusEl: createMockElement(),
    workspaceHistoryListEl: createMockElement(),
    workspaceHistoryPathCopyButton: null,
    workspaceHistoryPathSelectEl: createMockElement(),
    workspaceHistoryOpenButton: null,
    workspaceHistoryTerminalButton: null,
    workspaceHistoryDeleteButton: null,
    requestJson: async () => ({}),
    updateTableCardStatus: () => {},
    showToast: () => {},
    formatDateLikeMonthDayTime: () => "11-16 10:30",
    formatSize: () => "1 KB",
  });

  vm.runInContext(pathUtilsSource, context);
  vm.runInContext(source, context);

  return {
    context,
    elements,
    state,
    getLastCopied: () => lastCopiedText,
  };
}

test("openWorkspaceHistoryConversationDialog opens dialog and populates user entries", async () => {
  const { context, elements } = createHarness();

  const item = {
    type: "conversation",
    sessionId: "sess-123",
    title: "第一条用户消息",
    activeTerminalName: "终端A",
    conversation: {
      title: "第一条用户消息\n[from webClx-compile-api] 编译完成\n第二条用户消息",
    },
  };

  await context.openWorkspaceHistoryConversationDialog(item);

  const dialog = elements["terminal-input-history-dialog"];
  assert.equal(dialog.open, true, "dialog should be opened");

  const titleEl = elements["terminal-input-history-title"];
  assert.match(titleEl.textContent, /终端A 对话历史/);

  // Both hide checkboxes should be checked by default since state.workspaceHistoryUserOnly is true
  const hideMessages = elements["terminal-input-history-hide-messages"];
  const hideCompile = elements["terminal-input-history-hide-compile"];
  assert.equal(hideMessages.checked, true, "hideMessages should default to true");
  assert.equal(hideCompile.checked, true, "hideCompile should default to true");

  // In conversation mode, clear buttons should be hidden
  assert.equal(elements["terminal-input-history-clear-messages"].hidden, true);
  assert.equal(elements["terminal-input-history-clear-compile"].hidden, true);
  assert.equal(elements["terminal-input-history-clear"].hidden, true);

  const list = elements["terminal-input-history-list"];
  // Since hideCompile is true, the compile notification should be filtered out
  assert.equal(list.children.length, 2, "should only display the 2 user messages");

  // Now uncheck hideCompile and trigger change
  hideCompile.checked = false;
  hideCompile.dispatch("change");
  assert.equal(list.children.length, 3, "should now display 3 messages including compile callback");
});

test("openWorkspaceHistoryConversationDialog enables clear buttons and fetches input-history for active terminal", async () => {
  const { context, elements } = createHarness();

  const terminalItem = {
    type: "terminal",
    terminal: {
      id: "term-xyz",
      name: "开发终端",
      input_history_entries: [
        { text: "cargo test", created_at: 1000 },
        { text: "[from webClx-compile-api] 编译完成", created_at: 2000 },
      ],
    },
    activeTerminalName: "开发终端",
    title: "cargo test",
  };

  context.requestJson = async (url) => {
    if (url.includes("/input-history")) {
      return {
        entries: [
          { text: "cargo test", created_at: 1000 },
          { text: "[from webClx-compile-api] 编译完成", created_at: 2000 },
          { text: "git status", created_at: 3000 },
        ],
      };
    }
    return {};
  };

  await context.openWorkspaceHistoryConversationDialog(terminalItem);

  const dialog = elements["terminal-input-history-dialog"];
  assert.equal(dialog.open, true);

  // Active terminal clear buttons should be visible
  assert.equal(elements["terminal-input-history-clear-messages"].hidden, false);
  assert.equal(elements["terminal-input-history-clear-compile"].hidden, false);
  assert.equal(elements["terminal-input-history-clear"].hidden, false);

  const list = elements["terminal-input-history-list"];
  // Default filter hides compile notifications: should have "cargo test" and "git status"
  assert.equal(list.children.length, 2);
});

test("dialog copy-all and close buttons function correctly", async () => {
  const { context, elements, getLastCopied } = createHarness();

  const item = {
    type: "conversation",
    title: "第一条消息\n第二条消息",
    conversation: {
      title: "第一条消息\n第二条消息",
    },
  };

  await context.openWorkspaceHistoryConversationDialog(item);
  assert.equal(elements["terminal-input-history-dialog"].open, true);

  // Click Copy All button
  const copyBtn = elements["terminal-input-history-copy"];
  await copyBtn.dispatch("click");

  assert.equal(getLastCopied(), "第一条消息\n\n第二条消息");
  assert.match(elements["terminal-input-history-status"].textContent, /已复制全部对话历史/);

  // Click Close button
  const closeBtn = elements["terminal-input-history-close"];
  await closeBtn.dispatch("click");
  assert.equal(elements["terminal-input-history-dialog"].open, false, "dialog should be closed");
});

test("clicking titleCell in workspace history table opens conversation dialog", async () => {
  const { context, elements } = createHarness();

  context.state.workspaceHistoryLoadState = "idle";
  context.state.workspaceHistoryRecentOnly = false;
  context.state.codexConversations = [
    {
      session_id: "conv-1",
      cwd: "/home/codes/tools/webClx",
      title: "优化对话历史弹窗展示",
      updated_at: Date.now(),
    },
  ];

  context.renderWorkspaceHistory();

  const tbody = context.workspaceHistoryListEl;
  assert.equal(tbody.children.length, 1, "should render 1 row");

  const row = tbody.children[0];
  const titleCell = row.children.find((c) => c.className?.includes("workspace-history-title-cell"));
  assert.ok(titleCell, "row should have titleCell");
  assert.equal(titleCell.getAttribute("role"), "button");
  assert.equal(titleCell.tabIndex, 0);

  // Click on titleCell
  await titleCell.dispatch("click", { stopPropagation: () => {} });

  assert.equal(elements["terminal-input-history-dialog"].open, true, "dialog should open on titleCell click");
  const list = elements["terminal-input-history-list"];
  assert.equal(list.children.length, 1);
});

