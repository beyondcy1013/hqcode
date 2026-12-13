import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const lifecycleSrc = readFileSync(new URL("../static/terminal-experience-save.js", import.meta.url), "utf8");
const pathUtilsSrc = readFileSync(new URL("../static/app-path-utils.js", import.meta.url), "utf8");
const datetimeSrc = readFileSync(new URL("../static/app-datetime-format.js", import.meta.url), "utf8");
const historySrc = readFileSync(new URL("../static/app-workspace-history.js", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");

function createStorage() {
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
  };
}

function createNode(tagName = "div") {
  return {
    tagName: String(tagName).toUpperCase(),
    children: [],
    className: "",
    classList: {
      set: new Set(),
      add(...cls) { cls.forEach((c) => this.set.add(c)); },
      remove(...cls) { cls.forEach((c) => this.set.delete(c)); },
      toggle(c, force) {
        if (force === undefined) {
          if (this.set.has(c)) this.set.delete(c);
          else this.set.add(c);
          return this.set.has(c);
        }
        if (force) this.set.add(c);
        else this.set.delete(c);
        return Boolean(force);
      },
      contains(c) { return this.set.has(c); },
    },
    attrs: {},
    dataset: {},
    listeners: {},
    hidden: false,
    disabled: false,
    value: "",
    title: "",
    tabIndex: 0,
    colSpan: 1,
    _textContent: "",
    set textContent(val) {
      this._textContent = String(val ?? "");
      if (this._textContent === "") this.children = [];
    },
    get textContent() {
      return this._textContent;
    },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...items) {
      this.children.push(...items);
    },
    querySelectorAll() { return []; },
  };
}

function createHarness() {
  const localStorage = createStorage();
  const win = {
    localStorage,
    setTimeout,
    clearTimeout,
  };
  const historyListEl = createNode("tbody");
  const pathSelectEl = createNode("select");
  const statusEl = createNode("div");

  const state = {
    sessions: [],
    terminalArchives: [],
    codexConversations: [],
    workspaceDir: "/home/codes",
    workspaceHistory: [{ path: "/home/codes/tools/webClx", last_opened_at: Date.now() }],
    workspaceHistorySelectedPath: "/home/codes/tools/webClx",
    workspaceHistorySearchAllWorkspaces: false,
    workspaceHistorySearchQuery: "",
    workspaceHistoryMode: "workspace",
    workspaceHistoryTimeRange: "all",
    workspaceHistoryDateStart: "",
    workspaceHistoryDateEnd: "",
    workspaceHistoryRecentOnly: true,
    workspaceHistoryUserOnly: true,
    workspaceHistorySettingsReady: false,
    workspaceHistoryLoadState: "loaded",
  };

  const context = vm.createContext({
    console,
    Date,
    Math,
    Set,
    Map,
    Array,
    Number,
    String,
    Boolean,
    JSON,
    URLSearchParams,
    globalThis: null,
    window: win,
    document: {
      createElement: (tag) => createNode(tag),
      querySelector: () => null,
    },
    state,
    workspaceHistoryViewEl: null,
    workspaceHistoryHeadingEl: null,
    workspaceHistorySubtabsEl: null,
    workspaceHistoryTimeHeaderEl: null,
    workspaceHistoryTimeRangeEl: null,
    workspaceHistoryCustomDateRangeEl: null,
    workspaceHistoryDateStartEl: null,
    workspaceHistoryDateEndEl: null,
    workspaceHistoryStatusEl: statusEl,
    workspaceHistoryListEl: historyListEl,
    workspaceHistoryPathSelectEl: pathSelectEl,
    workspaceHistoryPathCopyButton: null,
    workspaceHistoryTerminalButton: null,
    workspaceHistoryDeleteButton: null,
    workspaceHistoryRefreshButton: null,
    sortSessionsByRecentActivity: (list) => list,
    activeTerminalSessions: (list) => (Array.isArray(list) ? list.filter((s) => !s?.hidden) : []),
    sortTerminalArchives: (list) => list,
    normalizeAbsolutePath: (p) => String(p || "").replace(/\/$/, "") || "/",
    relativePathBetweenAbsolute(base, target) {
      return String(target || "").replace(`${String(base || "").replace(/\/$/, "")}/`, "");
    },
    sessionWorkspacePath: (s) => String(s?.display_path || s?.path || ""),
    archiveWorkspacePath: (a) => String(a?.cwd || ""),
    archiveIdentity: (a) => String(a?.resume_id || a?.id || "").trim(),
    archiveResumeId: (a) => String(a?.resume_id || a?.id || "").trim(),
    archiveWorkingPath: (a) => String(a?.cwd || ""),
    archiveCommand: (a) => String(a?.command || ""),
    shortResumeId: (id) => String(id || "").slice(0, 8),
    createActionButton: (label, fn, cls) => {
      const btn = createNode("button");
      btn.textContent = label;
      btn.className = cls || "";
      btn.addEventListener("click", fn);
      return btn;
    },
    createActionLink: (label, href, cls) => {
      const a = createNode("a");
      a.textContent = label;
      a.href = href;
      a.className = cls || "";
      return a;
    },
    createPresetActionMenu: () => createNode("button"),
    attachWorkspaceHistoryTooltip() {},
    updateTableCardStatus() {},
    updateStatus() {},
    sessionRenameSavedName: (v) => String(v || "").trim(),
    formatSize: (n) => `${n || 0} B`,
    buildTerminalUrl: (path, sid, opts) => `/terminal?path=${path}&session=${sid || ""}&fresh=${opts?.fresh ? 1 : 0}`,
    openFreshTerminalSession: () => {},
  });
  context.globalThis = context;

  vm.runInContext(pathUtilsSrc, context);
  vm.runInContext(datetimeSrc, context);
  vm.runInContext(lifecycleSrc, context);
  vm.runInContext(historySrc, context);

  return { context, state, historyListEl };
}

test("workspace-history-table markup defines 8 columns with Agent 类型 at index 3", () => {
  const tableMatch = indexHtml.match(/<table class="entry-table workspace-history-table">([\s\S]*?)<\/table>/);
  assert.ok(tableMatch, "workspace-history-table markup should exist in index.html");
  const tableHtml = tableMatch[1];

  const cols = [...tableHtml.matchAll(/<col\s+data-workspace-history-column="([^"]+)"\s*\/>/g)].map((m) => m[1]);
  assert.deepEqual(cols, [
    "actions",
    "terminal",
    "active-terminal",
    "agent",
    "session",
    "size",
    "title",
    "updated",
  ]);

  const headers = [...tableHtml.matchAll(/<th>([^<]+)<\/th>/g)].map((m) => m[1]);
  assert.deepEqual(headers, [
    "操作",
    "终端",
    "终端名字",
    "Agent 类型",
    "session ID",
    "大小",
    "对话历史",
    "最近更新",
  ]);
});

test("WORKSPACE_HISTORY_COLUMN_MIN_WIDTHS has 8 column widths", () => {
  const h = createHarness();
  assert.equal(vm.runInContext("WORKSPACE_HISTORY_COLUMN_MIN_WIDTHS.length", h.context), 8);
});

test("renderWorkspaceHistory renders Agent 类型 cell across active terminals, conversations, archives, standalone lifecycle, and plain shell", () => {
  const h = createHarness();
  const now = Date.now();
  const cwd = "/home/codes/tools/webClx";

  h.state.sessions = [
    {
      id: "term-activity-1",
      name: "webClx_1_active",
      display_path: cwd,
      activity_agent: "Codex/Cline",
      created_at: now - 1000,
      last_opened_at: now - 1000,
    },
    {
      id: "term-shell-1",
      name: "webClx_2_shell",
      display_path: cwd,
      created_at: now - 2000,
      last_opened_at: now - 2000,
    },
  ];

  h.state.terminalArchives = [
    {
      resume_id: "claude-arch-1",
      cwd,
      terminal_name: "webClx_3_claude",
      command: "claude --resume claude-arch-1",
      note: "Claude archive task",
      updated_at: now - 3000,
    },
  ];

  h.state.codexConversations = [
    {
      session_id: "agy-conv-1",
      cwd,
      title: "AGY conversation",
      agent_program: "agy",
      updated_at: now - 4000,
      created_at: now - 4500,
    },
    {
      session_id: "devin-conv-1",
      cwd,
      title: "Devin conversation",
      agent_program: "devin",
      updated_at: now - 5000,
      created_at: now - 5500,
    },
    {
      session_id: "zcode-conv-1",
      cwd,
      title: "ZCode conversation",
      file_path: "/home/root/.zcode/sessions/zcode-conv-1.json",
      updated_at: now - 6000,
      created_at: now - 6500,
    },
  ];

  h.context.recordOpenedTerminalLifecycle({
    id: "closed-cb-1",
    name: "webClx_6_cb",
    display_path: cwd,
    command: "codebuddy",
    openedAt: now - 7000,
  });
  h.context.rememberRecentlyClosedTerminal({
    id: "closed-cb-1",
    name: "webClx_6_cb",
    displayPath: cwd,
    command: "codebuddy",
    openedAt: now - 7000,
    closedAt: now - 6800,
    state: "closed",
  });

  h.context.setWorkspaceHistoryMode("opened");

  const rows = h.historyListEl.children;
  assert.equal(rows.length, 7);
  for (const row of rows) {
    assert.equal(row.children.length, 8, "each rendered row must have 8 cells");
    assert.equal(row.children[3].className, "workspace-history-agent-cell");
  }

  const labelByNameOrTitle = new Map(
    rows.map((row) => [
      `${row.children[2].textContent}|${row.children[6].textContent}`,
      { label: row.children[3].textContent, agent: row.children[3].dataset.agent || "" },
    ]),
  );

  assert.deepEqual(labelByNameOrTitle.get("webClx_1_active|active"), { label: "Codex", agent: "codex" });
  assert.deepEqual(labelByNameOrTitle.get("webClx_2_shell|shell"), { label: "—", agent: "" });
  assert.deepEqual(labelByNameOrTitle.get("webClx_3_claude|Claude archive task"), { label: "Claude", agent: "claude" });
  assert.deepEqual(labelByNameOrTitle.get("—|AGY conversation"), { label: "AGY", agent: "agy" });
  assert.deepEqual(labelByNameOrTitle.get("—|Devin conversation"), { label: "Devin", agent: "devin" });
  assert.deepEqual(labelByNameOrTitle.get("—|ZCode conversation"), { label: "ZCode", agent: "zcode" });
  assert.deepEqual(labelByNameOrTitle.get("webClx_6_cb|cb"), { label: "CodeBuddy", agent: "codebuddy" });

  // Search filtering by Agent 类型
  const allRows = h.context.workspaceHistoryOpenedRows(h.context.workspaceHistoryGroups());
  assert.equal(h.context.filterWorkspaceHistoryRows(allRows, "agy").rows.length, 1);
  assert.equal(h.context.filterWorkspaceHistoryRows(allRows, "CodeBuddy").rows.length, 1);
  assert.equal(h.context.filterWorkspaceHistoryRows(allRows, "devin").rows.length, 1);
});

test("empty, loading, and error states render colSpan = 8", () => {
  const h = createHarness();

  // 1. Loading
  h.state.workspaceHistoryLoadState = "loading";
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children[0].children[0].colSpan, 8);

  // 2. Error
  h.state.workspaceHistoryLoadState = "error";
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children[0].children[0].colSpan, 8);

  // 3. No workspace groups
  h.state.workspaceHistoryLoadState = "loaded";
  h.state.workspaceHistory = [];
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children[0].children[0].colSpan, 8);

  // 4. Empty rows in workspace
  h.state.workspaceHistory = [{ path: "/home/codes/tools/webClx", last_opened_at: Date.now() }];
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children[0].children[0].colSpan, 8);

  // 5. Search no match
  h.state.codexConversations = [
    {
      session_id: "codex-1",
      cwd: "/home/codes/tools/webClx",
      title: "Some task",
      agent_program: "codex",
      updated_at: Date.now(),
    },
  ];
  h.state.workspaceHistorySearchQuery = "nonexistent-needle-xyz";
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children[0].children[0].colSpan, 8);
});

test("setupWorkspaceHistoryColumnResizing preserves CSS widths when hidden and restores valid 8-column saved widths", () => {
  const makeResizeHarness = (initialStorageValue = null) => {
    const storage = createStorage();
    if (initialStorageValue !== null) {
      storage.setItem("webclx:workspace-history-column-widths", initialStorageValue);
    }
    const cols = Array.from({ length: 8 }, () => ({ style: {}, getBoundingClientRect: () => ({ width: 0 }) }));
    const headers = [
      "操作",
      "终端",
      "终端名字",
      "Agent 类型",
      "session ID",
      "大小",
      "对话历史",
      "最近更新",
    ].map((text) => {
      const th = createNode("th");
      th.textContent = text;
      th.getBoundingClientRect = () => ({ width: 0 });
      return th;
    });
    const table = {
      dataset: {},
      querySelectorAll(selector) {
        if (selector === "col[data-workspace-history-column]") return cols;
        if (selector === "thead th") return headers;
        return [];
      },
    };
    const context = vm.createContext({
      console,
      Date,
      Math,
      Set,
      Map,
      Array,
      Number,
      String,
      Boolean,
      JSON,
      URLSearchParams,
      globalThis: null,
      window: { localStorage: storage, setTimeout, clearTimeout },
      document: {
        createElement: (tag) => createNode(tag),
        querySelector: (selector) => (selector === ".workspace-history-table" ? table : null),
        body: { classList: createNode("body").classList },
        addEventListener() {},
        removeEventListener() {},
      },
      state: {},
    });
    context.globalThis = context;
    vm.runInContext(pathUtilsSrc, context);
    vm.runInContext(datetimeSrc, context);
    vm.runInContext(lifecycleSrc, context);
    vm.runInContext(historySrc, context);
    return { cols, table };
  };

  // Empty localStorage + 0-width hidden headers must not stamp inline col widths
  const fresh = makeResizeHarness(null);
  assert.equal(fresh.table.dataset.columnResizeReady, "true");
  assert.equal(fresh.cols.every((col) => col.style.width === undefined), true);

  // Stale 7-column saved widths must also be ignored without stamping inline col widths
  const stale = makeResizeHarness(JSON.stringify([124, 64, 132, 360, 76, 400, 112]));
  assert.equal(stale.cols.every((col) => col.style.width === undefined), true);

  // Valid 8-column saved widths are applied
  const saved = makeResizeHarness(JSON.stringify([124, 64, 132, 88, 360, 76, 400, 112]));
  assert.deepEqual(
    saved.cols.map((col) => col.style.width),
    ["124px", "64px", "132px", "88px", "360px", "76px", "400px", "112px"],
  );
});
