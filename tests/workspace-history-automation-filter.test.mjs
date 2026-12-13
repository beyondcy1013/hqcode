import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../static/app-workspace-history.js", import.meta.url), "utf8");

function createHarness() {
  const createNode = () => ({
    children: [],
    value: "",
    disabled: false,
    _textContent: "",
    set textContent(value) {
      this._textContent = String(value);
      if (value === "") {
        this.children = [];
      }
    },
    get textContent() {
      return this._textContent;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...children) {
      this.children.push(...children);
    },
  });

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
    workspaceHistoryRecentOnly: true,
    workspaceHistoryUserOnly: true,
  };

  const context = vm.createContext({
    console,
    state,
    workspaceHistoryRefreshButton: { disabled: false },
    workspaceHistoryStatusEl: {},
    workspaceHistoryListEl: createNode(),
    workspaceHistoryPathCopyButton: null,
    workspaceHistoryPathSelectEl: createNode(),
    workspaceHistoryOpenButton: null,
    workspaceHistoryTerminalButton: null,
    workspaceHistoryDeleteButton: null,
    document: { createElement: createNode },
    requestJson: async () => ({}),
    updateTableCardStatus: () => {},
    updateStatus: () => {},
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
  });

  vm.runInContext(source, context);
  return { context, state };
}

test("isWorkspaceHistoryAutomationText correctly identifies compile callbacks and automated messages", () => {
  const { context } = createHarness();
  const fn = context.isWorkspaceHistoryAutomationText;

  // Compile callback notifications
  assert.equal(fn("[from webClx-compile-api] webClx 编译完成；请求 095417 [webclx-callback:complete:095417]"), true);
  assert.equal(fn("> [from webClx-compile-api] loongMsg 部署失败(status=1)"), true);
  assert.equal(fn("› [webclx-callback:failed:12345]"), true);
  assert.equal(fn("[webclx-build-163451] 构建中"), true);

  // Inter-agent collaborative and scheduled messages
  assert.equal(fn("[from stockScreener_80] 已就绪：保持只读待命 [kind=ack] [delivery:msg-1]"), true);
  assert.equal(fn("[scheduled:paste-1794502127635] [from stockScreener_62_超级管理] 正式委派任务..."), true);
  assert.equal(fn("[from stockScreener_99_超级管理/复核] 接P85关键执行 [authority=manager:/path]"), true);

  // System announcements and tags
  assert.equal(fn("[系统消息] 终端连接已断开"), true);
  assert.equal(fn("<turn_aborted>"), true);
  assert.equal(fn("<system-reminder> Context refreshed"), true);
  assert.equal(fn("# AGENTS.md instructions"), true);
  assert.equal(fn("继续"), true);
  assert.equal(fn("continue"), true);
  assert.equal(fn("[from terminal-auto-continue]"), true);

  // Real user messages should NOT be filtered
  assert.equal(fn("历史工作区TAB，对话历史列， 全部无对话摘要"), false);
  assert.equal(fn("鼠标悬停应该显示历史对话，但默认过滤掉包括编译回调消息在内的所有自动的终端消息，只保留用户输入消息"), false);
  assert.equal(fn("本项目能够接收编译请求并适当合并，但是刚刚2个终端需要编译：› [from webClx-compile-api] stockScreener 编译完成"), false);
});

test("workspaceHistoryRowsForPath filters automated messages and formats multi-turn tooltip", () => {
  const { context, state } = createHarness();

  state.sessions = [
    {
      id: "s19703",
      name: "webClx_33",
      path: "/home/codes/tools/webClx",
      input_history_entries: [
        {
          text: "历史工作区\n按工作目录查看对话",
          created_at: 1000,
        },
        {
          text: "[from webClx-compile-api] webClx 编译完成；请求 095417 [webclx-callback:complete:095417]",
          created_at: 2000,
        },
        {
          text: "鼠标悬停应该显示历史对话，但默认过滤掉包括编译回调消息在内的所有自动的终端消息，只保留用户输入消息",
          created_at: 3000,
        },
      ],
    },
  ];

  const rows = context.workspaceHistoryRowsForPath("/home/codes/tools/webClx");
  const row = rows.find((r) => r.terminal?.id === "s19703");
  assert.ok(row, "session row must exist");

  // Single-line summary in table cell: first turn's first line
  assert.equal(row.title, "历史工作区");

  // Multi-turn formatted tooltip: compile callback must be excluded, only the 2 user turns remain!
  assert.ok(!row.tooltipTitle.includes("webClx-compile-api"), "must not contain compile callback");
  assert.ok(row.tooltipTitle.includes("1. 历史工作区"), "must contain turn 1");
  assert.ok(row.tooltipTitle.includes("2. 鼠标悬停应该显示历史对话"), "must contain turn 2");
});

test("workspaceHistoryRowsForPath handles session with only automated messages", () => {
  const { context, state } = createHarness();

  state.sessions = [
    {
      id: "s9999",
      name: "worker_build",
      path: "/home/codes/tools/webClx",
      input_history_entries: [
        {
          text: "[from webClx-compile-api] 部署完成",
          created_at: 1000,
        },
        {
          text: "[from worker_99] 任务完成 [kind=ack]",
          created_at: 2000,
        },
      ],
    },
  ];

  const rows = context.workspaceHistoryRowsForPath("/home/codes/tools/webClx");
  const row = rows.find((r) => r.terminal?.id === "s9999");
  assert.ok(row, "session row must exist");

  // Title displays placeholder, tooltip indicates only automated messages
  assert.equal(row.title, "无用户输入消息");
  assert.equal(row.tooltipTitle, "（仅包含自动终端消息/编译通知）");
});
