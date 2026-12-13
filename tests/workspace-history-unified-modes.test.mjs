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
  const headingEl = createNode("h2");
  const timeHeaderEl = createNode("th");
  const timeRangeEl = createNode("select");
  const customDateRangeEl = createNode("span");
  const dateStartEl = createNode("input");
  const dateEndEl = createNode("input");
  const tabWorkspaceBtn = createNode("button");
  tabWorkspaceBtn.dataset.historyMode = "workspace";
  const tabOpenedBtn = createNode("button");
  tabOpenedBtn.dataset.historyMode = "opened";
  const tabClosedBtn = createNode("button");
  tabClosedBtn.dataset.historyMode = "closed";
  const dirOnlyBtn = createNode("button");
  const subtabsEl = {
    querySelectorAll(selector) {
      if (selector === "[data-history-mode]") {
        return [tabWorkspaceBtn, tabOpenedBtn, tabClosedBtn];
      }
      return [];
    },
  };
  const viewEl = {
    querySelectorAll(selector) {
      if (selector === '[data-history-dir-only="true"]') {
        return [dirOnlyBtn];
      }
      return [];
    },
  };

  const state = {
    sessions: [],
    terminalArchives: [],
    codexConversations: [],
    workspaceDir: "/home/codes",
    workspaceHistory: [],
    workspaceHistorySelectedPath: "/home/codes/tools/webClx",
    workspaceHistorySearchAllWorkspaces: false,
    workspaceHistorySearchQuery: "",
    workspaceHistoryMode: "workspace",
    workspaceHistoryTimeRange: "7d",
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
    workspaceHistoryViewEl: viewEl,
    workspaceHistoryHeadingEl: headingEl,
    workspaceHistorySubtabsEl: subtabsEl,
    workspaceHistoryTimeHeaderEl: timeHeaderEl,
    workspaceHistoryTimeRangeEl: timeRangeEl,
    workspaceHistoryCustomDateRangeEl: customDateRangeEl,
    workspaceHistoryDateStartEl: dateStartEl,
    workspaceHistoryDateEndEl: dateEndEl,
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

  return {
    context,
    state,
    historyListEl,
    headingEl,
    timeHeaderEl,
    dirOnlyBtn,
    customDateRangeEl,
    localStorage,
  };
}

test("normalized history subtabs exist inside single unified view in index.html", () => {
  assert.match(indexHtml, /id="tab-workspace-history"[\s\S]*?>\s*历史对话\s*<\/button>/);
  assert.match(indexHtml, /id="workspace-history-subtabs"[\s\S]*data-history-mode="workspace"[\s\S]*data-history-mode="opened"[\s\S]*data-history-mode="closed"/);
  assert.match(indexHtml, /id="workspace-history-time-range"[\s\S]*value="today"[\s\S]*value="3d"[\s\S]*value="7d"[\s\S]*value="30d"[\s\S]*value="all"[\s\S]*value="custom"/);
  assert.match(indexHtml, /id="workspace-history-date-start"[\s\S]*id="workspace-history-date-end"/);
});

test("terminal lifecycle ledger records opens, preserves openedAt across close, and clears closedAt on reopen", () => {
  const h = createHarness();
  const openedAt1 = Date.UTC(2026, 10, 20, 10, 0, 0);
  const openedAt2 = Date.UTC(2026, 10, 22, 11, 30, 0);
  const closedAt1 = Date.UTC(2026, 10, 23, 9, 15, 0);

  h.context.recordOpenedTerminalLifecycle({
    id: "term-1",
    name: "webClx_1_初始任务",
    path: "tools/webClx",
    display_path: "/home/codes/tools/webClx",
    created_at: openedAt1,
  });
  h.context.updateTerminalLifecycleMetadata({
    id: "term-1",
    name: "webClx_1_重命名任务",
    agent_session_id: "11111111-1111-1111-1111-111111111111",
    agent_session_command: "codex resume 11111111-1111-1111-1111-111111111111",
  });
  h.context.rememberRecentlyClosedTerminal({
    id: "term-1",
    name: "webClx_1_重命名任务",
    path: "tools/webClx",
    displayPath: "/home/codes/tools/webClx",
    resumeId: "11111111-1111-1111-1111-111111111111",
    openedAt: openedAt1,
    closedAt: closedAt1,
    state: "closed",
  });
  h.context.recordOpenedTerminalLifecycle({
    id: "term-2",
    name: "other_2_新开终端",
    path: "other",
    display_path: "/home/codes/other",
    created_at: openedAt2,
  });

  const ledger = h.context.readTerminalLifecycleHistory();
  assert.equal(ledger.length, 2);
  const closedEntry = ledger.find((e) => e.id === "term-1");
  assert.equal(closedEntry.openedAt, openedAt1, "closing must keep original openedAt");
  assert.equal(closedEntry.closedAt, closedAt1, "closing must record closedAt");
  assert.equal(closedEntry.name, "webClx_1_重命名任务");

  h.context.reopenTerminalLifecycleEntry("term-1", { name: "webClx_1_重命名任务" });
  const reopened = h.context.readTerminalLifecycleHistory().find((e) => e.id === "term-1");
  assert.equal(reopened.openedAt, openedAt1, "reopening preserves original openedAt");
  assert.equal(reopened.closedAt, 0, "reopening clears closedAt");
});

test("opened and closed normalized modes sort properly, display openedAt alongside closedAt, and support time filtering", () => {
  const h = createHarness();
  const now = Date.now();
  const twoDaysAgo = now - 2 * 86400000;
  const fiveDaysAgo = now - 5 * 86400000;
  const twelveDaysAgo = now - 12 * 86400000;

  h.state.workspaceHistory = [
    { path: "/home/codes/tools/webClx", last_opened_at: now },
    { path: "/home/codes/other", last_opened_at: twoDaysAgo },
  ];
  h.state.sessions = [
    {
      id: "active-newer",
      name: "webClx_20_最新活动",
      display_path: "/home/codes/tools/webClx",
      created_at: now - 3600 * 1000,
      last_opened_at: now - 1800 * 1000,
    },
  ];

  // Record a closed session that opened 12 days ago and closed 2 days ago (has no codex sessionId)
  h.context.recordOpenedTerminalLifecycle({
    id: "closed-shell",
    name: "other_5_老Shell任务",
    display_path: "/home/codes/other",
    openedAt: twelveDaysAgo,
  });
  h.context.rememberRecentlyClosedTerminal({
    id: "closed-shell",
    name: "other_5_老Shell任务",
    displayPath: "/home/codes/other",
    openedAt: twelveDaysAgo,
    closedAt: twoDaysAgo,
    state: "closed",
  });

  // Record a second closed archived session that closed 5 days ago, opened 10 days ago
  h.context.recordOpenedTerminalLifecycle({
    id: "closed-codex",
    name: "webClx_11_历史归档",
    display_path: "/home/codes/tools/webClx",
    resumeId: "22222222-2222-2222-2222-222222222222",
    openedAt: fiveDaysAgo - 3 * 86400000,
  });
  h.context.rememberRecentlyClosedTerminal({
    id: "closed-codex",
    name: "webClx_11_历史归档",
    displayPath: "/home/codes/tools/webClx",
    resumeId: "22222222-2222-2222-2222-222222222222",
    closedAt: fiveDaysAgo,
    state: "closed",
  });

  // Switch to 按新开顺序
  h.context.setWorkspaceHistoryMode("opened");
  assert.equal(h.headingEl.textContent, "按新开顺序查看对话");
  assert.equal(h.timeHeaderEl.textContent, "新开时间");
  assert.equal(h.dirOnlyBtn.hidden, true, "directory-only controls hidden in opened mode");
  // Under 7d default: closed-codex (8d ago) & closed-shell (12d ago) are filtered out; active-newer remains
  assert.equal(h.historyListEl.children.length, 1);
  assert.equal(h.historyListEl.children[0].children[2].textContent, "webClx_20_最新活动");

  // Switch time range to 全部
  h.state.workspaceHistoryTimeRange = "all";
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children.length, 3);
  assert.deepEqual(
    h.historyListEl.children.map((row) => row.children[2].textContent),
    ["webClx_20_最新活动", "webClx_11_历史归档", "other_5_老Shell任务"],
    "opened mode orders across workspaces by openedAt descending",
  );

  // Switch to 按关闭顺序
  h.context.setWorkspaceHistoryMode("closed");
  assert.equal(h.headingEl.textContent, "按关闭顺序查看对话");
  assert.equal(h.timeHeaderEl.textContent, "关闭 / 新开时间");
  assert.equal(h.historyListEl.children.length, 2, "closed mode excludes still-open terminal active-newer");
  assert.deepEqual(
    h.historyListEl.children.map((row) => row.children[2].textContent),
    ["other_5_老Shell任务", "webClx_11_历史归档"],
    "closed mode orders by closedAt descending",
  );
  // Check dual time column shows both 关 and 开
  const firstClosedTimeCell = h.historyListEl.children[0].children[7];
  assert.ok(firstClosedTimeCell.classList.contains("is-dual-time"));
  assert.match(firstClosedTimeCell.children[0].textContent, /^关 /);
  assert.match(firstClosedTimeCell.children[1].textContent, /^开 /);

  // Filter closed mode with 3d -> only closed-shell (2d ago) remains; closed-codex (5d ago) filtered out
  h.state.workspaceHistoryTimeRange = "3d";
  h.context.renderWorkspaceHistory();
  assert.equal(h.historyListEl.children.length, 1);
  assert.equal(h.historyListEl.children[0].children[2].textContent, "other_5_老Shell任务");

  // Custom date filter matching a specific local day
  const targetDate = new Date(fiveDaysAgo);
  const pad = (n) => String(n).padStart(2, "0");
  const dayStr = `${targetDate.getFullYear()}-${pad(targetDate.getMonth() + 1)}-${pad(targetDate.getDate())}`;
  h.state.workspaceHistoryTimeRange = "custom";
  h.state.workspaceHistoryDateStart = dayStr;
  h.state.workspaceHistoryDateEnd = dayStr;
  h.context.renderWorkspaceHistory();
  assert.equal(h.customDateRangeEl.hidden, false);
  assert.equal(h.historyListEl.children.length, 1);
  assert.equal(h.historyListEl.children[0].children[2].textContent, "webClx_11_历史归档");
});
