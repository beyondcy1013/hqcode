import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const terminalStyles = readFileSync(
  new URL("../static/styles-terminal.css", import.meta.url),
  "utf8",
);
const specifiedTaskSource = readFileSync(
  new URL("../static/terminal-specified-task.js", import.meta.url),
  "utf8",
);
const sharedSpecifiedPresetSource = readFileSync(
  new URL("../static/specified-preset-actions.js", import.meta.url),
  "utf8",
);
const toolActionsSource = readFileSync(
  new URL("../static/terminal-tool-actions.js", import.meta.url),
  "utf8",
);
const taskBackendSource = readFileSync(new URL("../src/codex_task.rs", import.meta.url), "utf8");
const taskRoutesSource = readFileSync(
  new URL("../src/routes/codex_task.rs", import.meta.url),
  "utf8",
);

test("terminal page exposes the unified temporary specified preset dialog with fixed mode by default", () => {
  assert.match(
    terminalHtml,
    /id="terminal-project-command-select"[\s\S]*?<option value="open_specified_task">临时<\/option>/,
  );
  assert.match(terminalHtml, /id="terminal-specified-task-dialog"/);
  assert.match(terminalHtml, /id="terminal-specified-task-agent-list"/);
  assert.match(terminalHtml, /name="terminal-specified-task-mode" value="fixed" checked/);
  assert.match(terminalHtml, /name="terminal-specified-task-mode" value="terminal"/);
  assert.match(terminalHtml, /name="terminal-specified-task-mode" value="exec"/);
  assert.match(
    terminalHtml,
    /name="terminal-specified-task-preset-scope"[\s\S]*?value="terminal"[\s\S]*?checked/,
  );
  assert.match(terminalHtml, /name="terminal-specified-task-preset-scope"[\s\S]*?value="global"/);
  assert.match(terminalHtml, /name="terminal-specified-task-session-action" value="resume"/);
  assert.match(terminalHtml, /name="terminal-specified-task-session-action" value="fork"/);
  assert.match(terminalHtml, /id="terminal-specified-task-session-id"/);
  assert.match(terminalHtml, /id="terminal-specified-task-terminal-name"/);
  assert.match(terminalHtml, /id="terminal-specified-task-terminal-name-preview"/);
  assert.match(terminalHtml, /id="terminal-specified-task-preset"/);
  assert.match(terminalHtml, /id="terminal-specified-task-text"/);
  assert.match(terminalHtml, /id="terminal-specified-task-result"/);
  assert.match(terminalHtml, /terminal-specified-task\.js\?v=/);
  assert.match(terminalHtml, /specified-preset-actions\.js\?v=/);
});

test("new terminal dialog nests the enabled import-title option under the prompt label", () => {
  for (const html of [terminalHtml, indexHtml]) {
    assert.match(
      html,
      /class="terminal-specified-task-field terminal-specified-task-prompt-field">\s*<div class="terminal-specified-task-prompt-labels">\s*<label id="terminal-specified-task-text-label" for="terminal-specified-task-text">初始提示词<\/label>\s*<label class="terminal-specified-task-import-title-option">[\s\S]*?id="terminal-specified-task-import-title"[\s\S]*?<span>导入标题<\/span>[\s\S]*?<\/label>\s*<\/div>\s*<textarea[\s\S]*?id="terminal-specified-task-text"/,
    );
    assert.match(
      html,
      /id="terminal-specified-task-import-title"[^>]*\bchecked\b/,
    );
    const suffixField = html.match(
      /<div[^>]*class="terminal-specified-task-suffix-field"[\s\S]*?<\/div>/,
    )?.[0] ?? "";
    assert.doesNotMatch(suffixField, /terminal-specified-task-import-title/);
  }
  assert.match(
    specifiedTaskSource,
    /dom\.importTitle\.checked = true/,
  );
  assert.match(
    terminalStyles,
    /\.terminal-specified-task-prompt-labels \{[^}]*align-self: start;[^}]*gap: 2px;/,
  );
});

test("suffix controls keep label, input, and extract action on one row", () => {
  for (const html of [terminalHtml, indexHtml]) {
    assert.match(
      html,
      /class="terminal-specified-task-suffix-label" for="terminal-specified-task-terminal-name-suffix">快速后缀<\/label>[\s\S]*?<input[^>]*id="terminal-specified-task-terminal-name-suffix"[^>]*placeholder="输入后自动添加到编号后"[^>]*>[\s\S]*?id="terminal-specified-task-use-original-suffix"[\s\S]*?>提取原后缀<\/button>/,
    );
  }
  assert.match(
    terminalStyles,
    /\.terminal-specified-task-suffix-field \{[^}]*grid-template-columns: auto minmax\(0, 1fr\) auto;[^}]*align-items: start;/,
  );
  assert.match(
    terminalStyles,
    /\.terminal-specified-task-suffix-field > \.text-input \{[^}]*border-radius: 0;[^}]*background: transparent;/,
  );
  assert.match(
    terminalStyles,
    /@media \(max-width: 640px\)[\s\S]*?\.terminal-specified-task-suffix-field \{[^}]*grid-column: 1 \/ -1;/,
  );
});

test("terminal name row shows the complete original terminal name without ellipsis", () => {
  for (const html of [terminalHtml, indexHtml]) {
    assert.match(
      html,
      /id="terminal-specified-task-terminal-name-row"[\s\S]*?terminal-specified-task-row-title">原终端名<\/span>[\s\S]*?<output[\s\S]*?id="terminal-specified-task-terminal-name"[\s\S]*?class="terminal-specified-task-original-name"[\s\S]*?aria-label="原终端名"/,
    );
    assert.doesNotMatch(html, /<input[^>]*id="terminal-specified-task-terminal-name"/);
    assert.doesNotMatch(
      html,
      /terminal-specified-task-compact-field"[^>]*>[\s\S]*?<span>原终端名<\/span>[\s\S]*?id="terminal-specified-task-terminal-name"/,
    );
  }
  assert.match(
    terminalStyles,
    /\.terminal-specified-task-original-name \{[^}]*overflow-x: auto;[^}]*overflow-y: hidden;[^}]*white-space: nowrap;[^}]*\}/,
  );
  assert.doesNotMatch(
    terminalStyles,
    /\.terminal-specified-task-original-name \{[^}]*text-overflow: ellipsis;/,
  );
  assert.match(
    specifiedTaskSource,
    /dom\.terminalName\.title = terminalSpecifiedTaskSourceName/,
  );
});

test("new terminal dialog calls the task field initial prompt without optional text", () => {
  for (const html of [terminalHtml, indexHtml]) {
    assert.match(html, /id="terminal-specified-task-text-label"[^>]*>初始提示词<\/label>/);
    assert.doesNotMatch(html, /初始提示词（可选）/);
  }
  assert.match(
    specifiedTaskSource,
    /dom\.taskLabel\.textContent = terminalSpecifiedTaskFutureMode\s*\?\s*"提示词"\s*:\s*fixed\s*\?\s*"初始提示词"\s*:\s*"任务"/,
  );
});

test("new terminal synchronizes the editable title into the initial prompt without duplicates", () => {
  const sandbox = {
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
    },
    state: { sessions: [] },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  const imported = sandbox.terminalSpecifiedTaskSyncImportedTitleValue(
    "处理登录流程",
    "",
    "_修复登录",
    true,
  );
  assert.deepEqual(
    { task: imported.task, importedTitle: imported.importedTitle },
    { task: "处理登录流程\n修复登录", importedTitle: "修复登录" },
  );
  const updated = sandbox.terminalSpecifiedTaskSyncImportedTitleValue(
    imported.task,
    imported.importedTitle,
    "_修复登录表单",
    true,
  );
  assert.deepEqual(
    { task: updated.task, importedTitle: updated.importedTitle },
    { task: "处理登录流程\n修复登录表单", importedTitle: "修复登录表单" },
  );
  const manuallyEdited = sandbox.terminalSpecifiedTaskSyncImportedTitleValue(
    "处理登录流程\n自定义标题",
    updated.importedTitle,
    "",
    false,
  );
  assert.equal(manuallyEdited.task, "处理登录流程\n自定义标题");
  assert.match(
    specifiedTaskSource,
    /dom\.terminalNameSuffix\?\.addEventListener\("input",[\s\S]*?syncTerminalSpecifiedTaskImportedTitle\(\)/,
  );
  assert.match(
    specifiedTaskSource,
    /dom\.importTitle\?\.addEventListener\("change", syncTerminalSpecifiedTaskImportedTitle\)/,
  );
  assert.match(
    specifiedTaskSource,
    /sourceTerminalName:[\s\S]*?task,[\s\S]*?origin:/,
  );
  assert.doesNotMatch(
    specifiedTaskSource,
    /const launchTask = terminalSpecifiedTaskTaskWithNameSuffix/,
  );
});

test("fixed terminal flow creates, renames, waits, and starts the selected native agent", () => {
  assert.match(specifiedTaskSource, /async function launchTerminalSpecifiedPreset/);
  assert.match(
    specifiedTaskSource,
    /createSession\(\{[\s\S]*?path: cwd,[\s\S]*?codexApiPresetId: options\.codexApiPresetId[\s\S]*?renameTerminalForTool\(created\.id, terminalName, cwd\)[\s\S]*?waitForTerminalToolSessionReady\(created\.id\)[\s\S]*?sendTerminalAutoTypedInput\(runCommand/,
  );
  assert.match(specifiedTaskSource, /action: "launch"[\s\S]*?agent,[\s\S]*?sessionAction,[\s\S]*?sessionId:/);
  assert.match(specifiedTaskSource, /sourceTerminalName:/);
  assert.match(specifiedTaskSource, /terminalName: terminalSpecifiedTaskFinalTerminalName\(\)/);
  assert.match(specifiedTaskSource, /namingAction === "new"[\s\S]*?return ""/);
  assert.doesNotMatch(specifiedTaskSource, /`\$\{namingBase\}_new`/);
  assert.match(
    specifiedTaskSource,
    /terminalNameSuffix\?\.addEventListener\("input",[\s\S]*?renderTerminalSpecifiedTaskTerminalNamePreview\(\)/,
  );
  assert.match(
    specifiedTaskSource,
    /setTerminalSpecifiedTaskStatus\([\s\S]*?已启动交互终端[\s\S]*?reportTerminalSpecifiedTaskPageStatus\([\s\S]*?全局预设未改变[\s\S]*?closeTerminalSpecifiedTaskDialog\(\)[\s\S]*?return/,
  );
  assert.match(specifiedTaskSource, /agent === "claude" && mode !== "fixed"/);
});

test("new terminal dialog supports configurable Devin direct launch and resume", () => {
  assert.match(specifiedTaskSource, /function renderTerminalSpecifiedTaskAgents/);
  assert.match(specifiedTaskSource, /function terminalSpecifiedTaskAgentLaunchCommand/);
  assert.match(
    specifiedTaskSource,
    /template\.split\("\{session_id\}"\)\.join\(shellQuoteSpecifiedPresetArgument\(normalized\)\)/,
  );
  assert.match(
    specifiedTaskSource,
    /恢复 \$\{command_\.label \|\| command_\.key\} 会话需要有效的 session ID/,
  );
});

test("new terminal suffix uses the backend-assigned automatic name", async () => {
  const calls = [];
  const created = { id: "created-session", name: "webClx_2", path: "webClx" };
  const sandbox = {
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
    },
    state: {
      activeSessionId: "source-session",
      currentPath: "webClx",
      sessions: [
        { id: "source-session", name: "webClx_1_工作中终端下拉列表的顺序", path: "webClx" },
      ],
      pendingCreatedSessionIds: new Set(),
    },
    async createSession() {
      return created;
    },
    async renameTerminalForTool(sessionId, name, path) {
      calls.push(["rename", sessionId, name, path]);
      return { ...created, name };
    },
    async waitForTerminalToolSessionReady(sessionId) {
      calls.push(["ready", sessionId]);
    },
    async sendTerminalAutoTypedInput(command, options) {
      calls.push(["send", command, options.sessionId]);
      return true;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  const launched = await sandbox.launchTerminalSpecifiedPreset("webClx", {
    terminalName: "webClx_1_终端如何与deepseek agent通讯",
    terminalNameSuffix: "终端如何与deepseek agent通讯",
    runCommand: "codex",
  });

  assert.equal(launched.name, "webClx_2_终端如何与deepseek agent通讯");
  assert.deepEqual(calls[0], [
    "rename",
    "created-session",
    "webClx_2_终端如何与deepseek agent通讯",
    "webClx",
  ]);
});

test("other terminal accepts an empty command and only creates the terminal", async () => {
  const calls = [];
  const created = { id: "created-session", name: "webClx_2", path: "webClx" };
  const sandbox = {
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
    },
    state: {
      activeSessionId: "source-session",
      currentPath: "webClx",
      sessions: [],
      pendingCreatedSessionIds: new Set(),
    },
    async createSession(options) {
      calls.push(["create", options.path]);
      return created;
    },
    async waitForTerminalToolSessionReady(sessionId) {
      calls.push(["ready", sessionId]);
    },
    async sendTerminalAutoTypedInput() {
      calls.push(["send"]);
      throw new Error("empty terminal launch must not send input");
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  const launched = await sandbox.launchTerminalSpecifiedPreset("webClx", {
    runCommand: "",
    allowEmptyCommand: true,
    origin: "agent",
    ownerKey: "manual-other-terminal",
  });

  assert.equal(launched.id, created.id);
  assert.deepEqual(calls, [
    ["create", "webClx"],
    ["ready", created.id],
  ]);
  assert.match(
    specifiedTaskSource,
    /dom\.otherCommand\.required = isOther && sessionAction !== "new"/,
  );
  assert.match(
    specifiedTaskSource,
    /allowEmptyCommand: agent === "other" && sessionAction === "new"/,
  );
});

test("new terminal preview loads the current path numbering from the backend", async () => {
  const preview = { textContent: "" };
  const requestedUrls = [];
  const sandbox = {
    document: {
      getElementById(id) {
        return id === "terminal-specified-task-terminal-name-preview" ? preview : null;
      },
      querySelector(selector) {
        if (selector.includes("terminal-specified-task-session-action")) {
          return { value: "new" };
        }
        return null;
      },
    },
    state: {
      activeSessionId: "",
      currentPath: "tools/webClx",
      workspaceDir: "/home/codes",
      workspaceHistory: [],
      favoritePaths: [],
      sessions: [],
    },
    async requestJson(url) {
      requestedUrls.push(url);
      return {
        sessions: [
          { name: "webClx_1_工作中终端下拉列表的顺序", path: "tools/webClx" },
          { name: "webClx_14", path: "tools/webClx" },
          { name: "webClx_15_终端如何与deepseek agent通讯", path: "tools/webClx" },
        ],
      };
    },
    specifiedPresetSessionAction: (action) => action || "new",
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  await sandbox.setTerminalSpecifiedTaskSourcePath("/home/codes/tools/webClx");

  assert.deepEqual(requestedUrls, ["/api/terminal/sessions?path=tools%2FwebClx"]);
  assert.equal(preview.textContent, "webClx_16");
});

test("failed fixed terminal launches delete only the newly created session", async (t) => {
  for (const failureStage of ["rename", "ready", "send"]) {
    await t.test(failureStage, async () => {
      const calls = [];
      const created = { id: "created-session", name: "webClx_19", path: "webClx" };
      const source = { id: "source-session", name: "webClx_18", path: "webClx" };
      const other = { id: "other-session", name: "webClx_20", path: "webClx" };
      const sandbox = {
        document: {
          getElementById() { return null; },
          querySelector() { return null; },
        },
        state: {
          activeSessionId: source.id,
          currentPath: "webClx",
          sessions: [source, other],
          pendingCreatedSessionIds: new Set(),
        },
        async createSession() {
          sandbox.state.sessions.push(created);
          sandbox.state.pendingCreatedSessionIds.add(created.id);
          sandbox.state.activeSessionId = created.id;
          return created;
        },
        async renameTerminalForTool() {
          if (failureStage === "rename") {
            throw new Error("rename failed");
          }
          return { ...created, name: "webClx_new" };
        },
        async waitForTerminalToolSessionReady() {
          if (failureStage === "ready") {
            sandbox.state.activeSessionId = other.id;
            throw new Error("ready failed");
          }
        },
        async sendTerminalAutoTypedInput() {
          return failureStage !== "send";
        },
        async requestJson(path, options) {
          calls.push(["delete", path, options]);
          return created;
        },
        announceSessionMutation(type, session) {
          calls.push(["announce", type, session.id]);
        },
        closeSocket(options) {
          calls.push(["closeSocket", options]);
        },
        clearActiveSession() {
          calls.push(["clearActiveSession"]);
          sandbox.state.activeSessionId = "";
        },
        updateStatus(message, tone) {
          calls.push(["status", message, tone]);
        },
        disposeTerminalSessionContext(sessionId) {
          calls.push(["dispose", sessionId]);
        },
        forgetSessionPreference(path, sessionId) {
          calls.push(["forget", path, sessionId]);
        },
        async loadSessions(options) {
          calls.push(["loadSessions", options]);
        },
      };
      vm.createContext(sandbox);
      vm.runInContext(specifiedTaskSource, sandbox);

      const launch = sandbox.launchTerminalSpecifiedPreset("webClx", {
        terminalName: "webClx_new",
        runCommand: "codex",
      });
      await assert.rejects(
        launch,
        failureStage === "send"
          ? /Agent 启动命令为空/
          : new RegExp(`${failureStage} failed`),
      );

      const deleteCall = calls.find(([type]) => type === "delete");
      deleteCall[2] = JSON.parse(JSON.stringify(deleteCall[2]));
      assert.deepEqual(
        deleteCall,
        [
          "delete",
          "/api/terminal/sessions/created-session",
          {
            method: "DELETE",
            headers: {
              "X-WebClx-Confirm-Session": created.id,
              "X-WebClx-Delete-Source": "specified-preset-launch",
            },
          },
        ],
      );
      assert.equal(sandbox.state.pendingCreatedSessionIds.has(created.id), false);
      assert.deepEqual(calls.find(([type]) => type === "dispose"), ["dispose", created.id]);
      assert.deepEqual(calls.find(([type]) => type === "forget"), ["forget", "webClx", created.id]);
      const loadSessionsCall = calls.find(([type]) => type === "loadSessions");
      loadSessionsCall[1] = JSON.parse(JSON.stringify(loadSessionsCall[1]));
      assert.deepEqual(
        loadSessionsCall,
        ["loadSessions", { preferredSessionId: source.id, forcePreferredSession: true }],
      );
      const switchedAway = failureStage === "ready";
      assert.equal(calls.some(([type]) => type === "closeSocket"), !switchedAway);
      assert.equal(calls.some(([type]) => type === "clearActiveSession"), !switchedAway);
      assert.equal(
        calls.some(([, path]) => path === "/api/terminal/sessions/other-session"),
        false,
      );
    });
  }
});

test("new terminals keep backend auto naming while derived actions use the source prefix", () => {
  const terminalName = { value: "webClx_18_整合预设" };
  let sessionAction = "new";
  const sandbox = {
    document: {
      getElementById(id) {
        return id === "terminal-specified-task-terminal-name" ? terminalName : null;
      },
      querySelector(selector) {
        if (selector.includes("terminal-specified-task-session-action")) {
          return { value: sessionAction };
        }
        return null;
      },
    },
    state: {
      activeSessionId: "source",
      currentPath: "webClx",
      sessions: [
        { id: "source", name: "webClx_18_整合预设", path: "webClx" },
        { id: "existing", name: "webClx_整合预设_new", path: "webClx" },
      ],
    },
    sessionPath: (session) => session.path,
    specifiedPresetSessionAction: (action) => action || "new",
    specifiedPresetTerminalName({ sourceTerminalName, sessionAction }) {
      return sessionAction === "new"
        ? sourceTerminalName
        : `${sourceTerminalName}_${sessionAction}`;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  assert.equal(sandbox.terminalSpecifiedTaskFinalTerminalName(), "");

  sessionAction = "fork";
  assert.equal(sandbox.terminalSpecifiedTaskFinalTerminalName(), "webClx_整合预设_fork");
});

test("specified dialog creates, polls, and can cancel persistent Codex tasks", () => {
  assert.match(specifiedTaskSource, /executeSpecifiedPreset\(\{[\s\S]*?action: "task"/);
  assert.match(sharedSpecifiedPresetSource, /requestJson\("\/api\/codex\/tasks",\s*\{/);
  assert.match(
    sharedSpecifiedPresetSource,
    /requestJson\(`\/api\/codex\/tasks\/\$\{encodeURIComponent\(id\)\}`\)/,
  );
  assert.match(
    specifiedTaskSource,
    /`\/api\/codex\/tasks\/\$\{encodeURIComponent\(terminalSpecifiedTaskId\)\}`[\s\S]*?method: "DELETE"/,
  );
  assert.match(specifiedTaskSource, /terminal_closed \? "已关闭" : "关闭失败"/);
});

test("weapon Codex actions use the same task API helper and frozen source path", () => {
  assert.match(toolActionsSource, /case "codex_exec":[\s\S]*?case "codex_terminal"/);
  assert.match(toolActionsSource, /executeSpecifiedPreset\(\{[\s\S]*?action: "task"[\s\S]*?presetId,[\s\S]*?cwd: executionContext\.sourcePath/);
  assert.match(toolActionsSource, /showTerminalCodexTaskResult\(record, \{ source: "tool" \}\)/);
});

test("native task backend uses normal preset apply without a runtime gate", () => {
  assert.match(taskRoutesSource, /"\/api\/codex\/tasks"/);
  assert.match(taskBackendSource, /auth::current_api_preset_id/);
  assert.match(taskBackendSource, /auth::apply_api_preset_for_run/);
  assert.doesNotMatch(taskBackendSource, /preset_run_lease|heartbeat|全局预设门禁/);
  assert.match(
    taskBackendSource,
    /await_verified_launch\([\s\S]*?\.await\?;[\s\S]*?restore_original_api_preset\([\s\S]*?monitor_task\(/,
    "temporary task configuration must be restored after verified launch, before task monitoring",
  );
  assert.doesNotMatch(taskBackendSource, /runner_file|render_runner_script/);
  assert.match(taskBackendSource, /assert!\(!command\.contains\("run\.sh"\)\)/);
  assert.match(taskBackendSource, /spawn_direct_codex/);
  assert.match(taskBackendSource, /api_preset_model\(&applied_preset\)/);
  assert.match(taskBackendSource, /actual_model/);
  assert.match(taskBackendSource, /close_owned_terminal\(&state, terminal_id\.as_deref\(\)\)/);
});

test("opening browse falls back from a missing path to the default workspace once", async () => {
  for (const failure of ["路径不存在: deleted", "目录不存在: deleted", "网络错误"]) {
    const calls = [];
    const element = () => ({ dataset: {}, value: "", textContent: "", append() {}, replaceChildren() {}, showModal() {} });
    const dom = { pathBody: element(), pathInput: element(), pathSelected: element(), pathDialog: element() };
    const sandbox = {
      state: { workspaceDir: "/workspace" },
      document: { createElement: element },
      requestJson: async (url) => {
        calls.push(url);
        if (calls.length === 1) throw new Error(failure);
        return { path: "", display_path: "/workspace", parent_path: null, entries: [] };
      },
    };
    vm.createContext(sandbox);
    vm.runInContext(specifiedTaskSource, sandbox);
    sandbox.terminalSpecifiedTaskDom = () => dom;
    vm.runInContext('terminalSpecifiedTaskSourcePath = "/workspace/deleted"', sandbox);
    await sandbox.openTerminalSpecifiedTaskPathDialog();
    if (failure === "网络错误") {
      assert.deepEqual(calls, ["/api/entries?path=deleted"]);
      assert.match(dom.pathBody.textContent, /网络错误/);
      assert.equal(vm.runInContext('terminalSpecifiedTaskBrowseDisplayPath', sandbox), "");
    } else {
      assert.deepEqual(calls, ["/api/entries?path=deleted", "/api/entries"]);
      assert.equal(dom.pathInput.value, "/workspace");
      assert.equal(dom.pathSelected.textContent, "/workspace");
      calls.length = 0;
      sandbox.requestJson = async (url) => { calls.push(url); throw new Error(failure); };
      await sandbox.openTerminalSpecifiedTaskPathDialog();
      assert.equal(calls.length, 2);
      assert.match(dom.pathBody.textContent, /读取目录失败/);
      assert.equal(vm.runInContext('terminalSpecifiedTaskBrowseDisplayPath', sandbox), "");
    }
  }
});

test("new dialog keeps every Codex account while Claude filters sub2api", async () => {
  const options = [];
  const preset = {
    dataset: { agent: "codex" }, value: "imported-oauth", disabled: false,
    replaceChildren() { options.length = 0; this.value = ""; },
    append(option) { options.push(option); },
  };
  const requested = [];
  const sandbox = {
    document: { createElement: () => ({ dataset: {} }) },
    requestJson: async (endpoint) => {
      requested.push(endpoint);
      return {
        accounts: [
          { id: "imported-oauth", kind: "oauth", name: "Imported account", active: true },
          { id: "sub2api-api", kind: "api", name: "sub2api API", model: "model-a", active: false },
          { id: "api-account", kind: "api", name: "Regular account", favorite: true },
        ],
        presets: [
          { id: "api-preset", name: "Regular API", favorite: true },
          { id: "sub2api-name", name: "Sub2API API", favorite: true },
          { id: "sub2api-provider", name: "Renamed", provider_name: "sub2api" },
          { id: "sub2api-url", name: "Renamed", base_url: "https://sub2api.example/v1" },
          { id: "sub2api-admin", name: "Renamed", management_url: "https://example/sub2api" },
        ],
      };
    },
    specifiedPresetListEndpoint: (agent) => `/api/auth/${agent === "claude" ? "claude" : "api"}-presets`,
    specifiedPresetModel: () => "",
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);
  sandbox.terminalSpecifiedTaskDom = () => ({ preset });
  sandbox.terminalSpecifiedTaskAgent = () => "codex";
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.deepEqual(requested, ["/api/auth/codex-accounts"]);
  // 当前使用的账号置顶，其余账号按设置排序。
  assert.deepEqual(options.map((option) => option.value), [
    "imported-oauth",
    "api-account",
    "sub2api-api",
  ]);
  assert.equal(options[0].dataset.kind, "oauth");
  assert.equal(options[1].dataset.kind, "api");
  assert.equal(preset.value, "imported-oauth");
  sandbox.terminalSpecifiedTaskAgent = () => "claude";
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.equal(requested[1], "/api/auth/claude-presets");
  assert.deepEqual(options.map((option) => option.value), ["api-preset"]);
});

test("new terminal dialog includes session-only checkbox beside preset selector", () => {
  for (const html of [terminalHtml, indexHtml]) {
    assert.match(
      html,
      /id="terminal-specified-task-preset-field"[\s\S]*?id="terminal-specified-task-session-only"[\s\S]*?仅对此会话/,
    );
  }
  assert.match(
    terminalStyles,
    /\.terminal-specified-task-preset-field\s*\{[\s\S]*?grid-template-columns:\s*auto minmax\(0, 1fr\) auto/,
  );
  assert.match(terminalStyles, /\.terminal-specified-task-session-only-label/);
  assert.match(
    specifiedTaskSource,
    /sessionOnly:\s*document\.getElementById\("terminal-specified-task-session-only"\)/,
  );
  assert.match(
    specifiedTaskSource,
    /if \(dom\.sessionOnly\) \{\s*return dom\.sessionOnly\.checked === true;\s*\}/,
  );
});

test("new terminal dialog displays matching LLM_API accounts and label for each agent platform", async () => {
  const options = [];
  const requested = [];
  const preset = {
    value: "",
    dataset: {},
    replaceChildren() {
      options.length = 0;
    },
    append(child) {
      options.push(child);
      if (!this.value || child.selected) {
        this.value = child.value;
      }
    },
  };
  const sandbox = {
    document: {
      createElement() {
        return { dataset: {} };
      },
    },
    terminalSpecifiedTaskId: "",
    terminalSpecifiedTaskDom: () => ({ preset }),
    specifiedPresetModel: () => "",
    requestJson: async (url) => {
      requested.push(url);
      if (url === "/api/auth/codebuddy-accounts") {
        return [
          { id: "cb-1", nickname: "Buddy User", active: true },
          { id: "cb-2", email: "work@company.com", active: false },
        ];
      }
      if (url === "/api/auth/devin-accounts") {
        return [
          { id: "dev-1", name: "Devin Personal", active: false },
          { id: "dev-2", name: "Devin Org", active: true },
        ];
      }
      if (url === "/api/agy/presets") {
        return [
          { id: "agy-1", name: "AGY Main", current: true },
          { id: "agy-2", email: "backup@gmail.com", current: false },
        ];
      }
      return [];
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);
  sandbox.terminalSpecifiedTaskDom = () => ({ preset });

  assert.equal(sandbox.terminalSpecifiedTaskAccountLabel("codex"), "Codex 账号");
  assert.equal(sandbox.terminalSpecifiedTaskAccountLabel("claude"), "Claude 账号");
  assert.equal(sandbox.terminalSpecifiedTaskAccountLabel("codebuddy"), "CodeBuddy 账号");
  assert.equal(sandbox.terminalSpecifiedTaskAccountLabel("devin"), "Devin 账号");
  assert.equal(sandbox.terminalSpecifiedTaskAccountLabel("agy"), "AGY 账号");

  // 带 Agent 名的文案只用于状态提示；下拉字段标题必须保持中性，方便各 Agent 复用。
  assert.match(
    specifiedTaskSource,
    /if \(presetLabel\) presetLabel\.textContent = "账号";/,
    "新开对话框账号下拉标题必须保持中性",
  );
  assert.doesNotMatch(
    specifiedTaskSource,
    /presetLabel\.textContent = terminalSpecifiedTaskAccountLabel\(agent\)/,
    "新开对话框账号下拉标题不得按 Agent 拼接名称",
  );
  for (const html of [indexHtml, terminalHtml]) {
    assert.match(
      html,
      /id="terminal-specified-task-preset-field"[\s\S]*?<span>账号<\/span>/,
      "新开对话框 HTML 的账号下拉初始标题必须为中性",
    );
    assert.doesNotMatch(
      html,
      /id="terminal-specified-task-preset-field"[\s\S]*?<span>Codex 账号<\/span>/,
      "新开对话框 HTML 不得残留带 Agent 名的账号下拉标题",
    );
  }

  assert.equal(sandbox.terminalSpecifiedTaskHasAccounts("codex"), true);
  assert.equal(sandbox.terminalSpecifiedTaskHasAccounts("claude"), true);
  assert.equal(sandbox.terminalSpecifiedTaskHasAccounts("codebuddy"), true);
  assert.equal(sandbox.terminalSpecifiedTaskHasAccounts("devin"), true);
  assert.equal(sandbox.terminalSpecifiedTaskHasAccounts("agy"), true);
  assert.equal(sandbox.terminalSpecifiedTaskHasAccounts("other"), false);

  // Test CodeBuddy accounts
  sandbox.terminalSpecifiedTaskAgent = () => "codebuddy";
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.equal(requested.includes("/api/auth/codebuddy-accounts"), true);
  assert.deepEqual(options.map((o) => o.value), ["cb-1", "cb-2"]);
  assert.equal(preset.value, "cb-1");
  assert.equal(preset.dataset.activeId, "cb-1");

  // Test Devin accounts
  sandbox.terminalSpecifiedTaskAgent = () => "devin";
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.equal(requested.includes("/api/auth/devin-accounts"), true);
  assert.deepEqual(options.map((o) => o.value), ["dev-2", "dev-1"]);
  assert.equal(preset.value, "dev-2");
  assert.equal(preset.dataset.activeId, "dev-2");

  // Test AGY presets
  sandbox.terminalSpecifiedTaskAgent = () => "agy";
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.equal(requested.includes("/api/agy/presets"), true);
  assert.deepEqual(options.map((o) => o.value), ["agy-1", "agy-2"]);
  assert.equal(preset.value, "agy-1");
  assert.equal(preset.dataset.activeId, "agy-1");

  // Test apply endpoints
  const appliedEndpoints = [];
  sandbox.requestJson = async (url, opts) => {
    appliedEndpoints.push({ url, method: opts?.method });
    return { ok: true };
  };
  await sandbox.applyTerminalSpecifiedAgentAccount("codebuddy", "cb-2");
  assert.deepEqual(appliedEndpoints[0], { url: "/api/auth/codebuddy-accounts/cb-2/switch", method: "PUT" });

  await sandbox.applyTerminalSpecifiedAgentAccount("devin", "dev-1");
  assert.deepEqual(appliedEndpoints[1], { url: "/api/auth/devin-accounts/dev-1/switch", method: "PUT" });

  await sandbox.applyTerminalSpecifiedAgentAccount("agy", "agy-2");
  assert.deepEqual(appliedEndpoints[2], { url: "/api/agy/presets/agy-2/apply", method: "PUT" });

  // 验证未更改账号时跳过切换：源码必须包含根据 selectedAccountId !== previousActiveId 判定是否切换的保护
  assert.match(
    specifiedTaskSource,
    /const needsSwitch = Boolean\(selectedAccountId && selectedAccountId !== previousActiveId\);/,
    "启动终端前必须判断账号是否真正发生更改，未更改不得触发切换",
  );
  assert.match(
    specifiedTaskSource,
    /已使用当前 \$\{label\} 启动终端。/,
    "未更改账号启动时状态提示必须明确为使用当前账号，不得伪装成已切换",
  );
});

test("new terminal initial prompt waits for agent readiness and delivers multiline prompt safely", async () => {
  assert.match(
    specifiedTaskSource,
    /async function waitForTerminalAgentReady/,
    "必须声明等待智能体完全就绪函数",
  );
  assert.match(
    specifiedTaskSource,
    /async function sendTerminalPromptInput/,
    "必须声明提示词安全投递函数",
  );
  assert.match(
    specifiedTaskSource,
    /startupBaselineTail[\s\S]*?startupRunCommand/,
    "终端启动时必须记录 baseline tail 与启动命令",
  );
  assert.match(
    specifiedTaskSource,
    /await waitForTerminalAgentReady\(launchResult\.id,[\s\S]*?await sendTerminalPromptInput\(task,/,
    "新开终端发送初始提示词前必须等待 Agent 就绪",
  );

  const calls = [];
  const sandbox = {
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
    },
    state: {
      activeSessionId: "session-1",
      currentPath: "webClx",
      sessions: [],
    },
    async waitForTerminalToolSessionReady(id) {
      calls.push(["ready", id]);
    },
    async requestJson(url, opts) {
      calls.push(["request", url, JSON.parse(opts.body)]);
      return { ok: true, session_id: "session-1" };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  // 单行提示词降级测试
  sandbox.sendTerminalAutoTypedInput = async (cmd, opts) => {
    calls.push(["auto_typed", cmd, opts?.sessionId]);
    return true;
  };
  const sentSingle = await sandbox.sendTerminalPromptInput("单行提示词", { sessionId: "session-1" });
  assert.equal(sentSingle, true);
  assert.deepEqual(calls.at(-1), ["auto_typed", "单行提示词", "session-1"]);

  // 多行提示词 bracketed paste 测试
  const multilinePrompt = "第一行提示词\n第二行提示词";
  const sentMulti = await sandbox.sendTerminalPromptInput(multilinePrompt, { sessionId: "session-1" });
  assert.equal(sentMulti, true);
  const lastRequest = calls.find((c) => c[0] === "request" && c[1] === "/api/terminal/sessions/message");
  assert.ok(lastRequest, "多行提示词必须通过 /api/terminal/sessions/message 投递");
  assert.equal(lastRequest[2].bracketed_paste, true, "多行提示词必须使用 bracketed_paste 防止被提前回车打碎");
  assert.equal(lastRequest[2].data, multilinePrompt);

  // 验证未识别 Agent 与空命令的就绪支持
  assert.match(
    specifiedTaskSource,
    /if \(!rawCommand\) \{[\s\S]*?return true;/,
    "空命令终端必须直接就绪，无需等待",
  );
  assert.match(
    specifiedTaskSource,
    /未知 Agent 输出已产生并稳定就绪/,
    "未识别 Agent 只要输出产生且稳定即可就绪放行",
  );

  // 空命令直接返回就绪
  const emptyReady = await sandbox.waitForTerminalAgentReady("session-1", { runCommand: "" });
  assert.equal(emptyReady, true, "空命令应立即就绪");

  // 验证提示词投递与初始提示词会主动写入对话历史
  const historyCalls = calls.filter(
    (c) => c[0] === "request" && c[1] === "/api/terminal/sessions/session-1/input-history"
  );
  assert.ok(historyCalls.length >= 2, "单行与多行提示词投递时均必须记录到对话历史中");
  assert.equal(historyCalls[0][2].text, "单行提示词");
  assert.equal(historyCalls[1][2].text, multilinePrompt);
});

test("new terminal records initial prompt into session input history across all agents", () => {
  assert.match(
    specifiedTaskSource,
    /async function recordTerminalInputHistory/,
    "必须声明对话历史异步记录函数",
  );
  assert.match(
    specifiedTaskSource,
    /recordTerminalInputHistory\(launchResult\.id, task\)/,
    "外部 Agent 启动新终端且含初始提示词时必须向后端记录对话历史",
  );
  assert.match(
    specifiedTaskSource,
    /if \(task && sessionAction === "new"\) \{[\s\S]*?recordTerminalInputHistory\(launched\.id, task\)/,
    "Codex/Claude 启动新终端且含初始提示词时必须向后端记录对话历史",
  );
});

test("new terminal with agy injects prompt via -i and skips redundant prompt typing", () => {
  assert.match(
    specifiedTaskSource,
    /function terminalSpecifiedTaskAgentLaunchCommand\(sessionAction, sessionId, prompt = ""(?:, inlinePrompt = true)?\)/,
    "terminalSpecifiedTaskAgentLaunchCommand 必须接收 prompt 参数",
  );
  assert.match(
    specifiedTaskSource,
    /if \(agent === "agy"\) \{\s*return normalizedPrompt\s*\?\s*`agy -i \$\{shellQuoteSpecifiedPresetArgument\(normalizedPrompt\)\}`\s*:\s*configured\.new_command;\s*\}/,
    "AGY 新会话必须将 prompt 作为 -i 参数注入命令",
  );
  assert.match(
    specifiedTaskSource,
    /const alreadyInjectedInCommand = command\.includes\("-i "\)\s*\|\|\s*command\.includes\("--prompt-interactive"\);/,
    "启动命令已携带 -i 或 --prompt-interactive 时避免重复调用 sendTerminalPromptInput",
  );
  assert.match(
    specifiedTaskSource,
    /useTerminalMessage: agent === "agy" \|\| useMessageDelivery/,
    "未内嵌提示词时启动后必须优先通过终端消息接口投递提示词",
  );
});

test("new terminal supports running bare agy and sending prompt via terminal message", async () => {
  for (const html of [indexHtml, terminalHtml]) {
    assert.match(
      html,
      /id="terminal-specified-task-message-delivery-option"/,
      "新开对话框必须包含终端消息投递选项容器",
    );
    assert.match(
      html,
      /id="terminal-specified-task-use-message-delivery"/,
      "新开对话框必须包含终端消息投递复选框",
    );
  }

  assert.match(
    specifiedTaskSource,
    /useMessageDelivery:\s*document\.getElementById\("terminal-specified-task-use-message-delivery"\)/,
    "terminalSpecifiedTaskDom 必须绑定 useMessageDelivery",
  );
  assert.match(
    specifiedTaskSource,
    /useMessageDeliveryLabel:\s*document\.getElementById\("terminal-specified-task-message-delivery-option"\)/,
    "terminalSpecifiedTaskDom 必须绑定 useMessageDeliveryLabel",
  );

  const calls = [];
  const sandbox = {
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
    },
    state: {
      activeSessionId: "session-1",
      currentPath: "webClx",
      sessions: [],
    },
    WEBCLX_AGENT_SESSION_ID_PATTERN: /^[0-9a-f-]{36}$/i,
    shellQuoteSpecifiedPresetArgument: (s) => `'${s}'`,
    cloneDefaultTerminalAgentCommands: () => [
      { key: "agy", label: "agy", new_command: "agy", resume_command: "agy --conversation {session_id}" },
    ],
    async waitForTerminalToolSessionReady(id) {
      calls.push(["ready", id]);
    },
    async requestJson(url, opts) {
      calls.push(["request", url, JSON.parse(opts.body)]);
      return { ok: true, session_id: "session-1" };
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  sandbox.terminalSpecifiedTaskAgent = () => "agy";

  // inlinePrompt = true (默认): 生成 agy -i '<prompt>'
  const inlineCmd = sandbox.terminalSpecifiedTaskAgentLaunchCommand("new", "", "测试提示词", true);
  assert.equal(inlineCmd, "agy -i '测试提示词'");

  // inlinePrompt = false (勾选终端消息投递): 生成裸 agy
  const bareCmd = sandbox.terminalSpecifiedTaskAgentLaunchCommand("new", "", "测试提示词", false);
  assert.equal(bareCmd, "agy");

  // continue 模式测试
  const mockAgyContinue = { checked: true };
  const originalDom = sandbox.terminalSpecifiedTaskDom;
  sandbox.terminalSpecifiedTaskDom = () => ({ ...originalDom(), agyContinue: mockAgyContinue });
  const continueInline = sandbox.terminalSpecifiedTaskAgentLaunchCommand("resume", "", "继续提示词", true);
  assert.equal(continueInline, "agy -c -i '继续提示词'");
  const continueBare = sandbox.terminalSpecifiedTaskAgentLaunchCommand("resume", "", "继续提示词", false);
  assert.equal(continueBare, "agy -c");

  // resume 指定 session 模式测试
  mockAgyContinue.checked = false;
  const resumeInline = sandbox.terminalSpecifiedTaskAgentLaunchCommand("resume", "12345678-1234-1234-1234-123456789abc", "恢复提示词", true);
  assert.equal(resumeInline, "agy --conversation '12345678-1234-1234-1234-123456789abc' -i '恢复提示词'");
  const resumeBare = sandbox.terminalSpecifiedTaskAgentLaunchCommand("resume", "12345678-1234-1234-1234-123456789abc", "恢复提示词", false);
  assert.equal(resumeBare, "agy --conversation '12345678-1234-1234-1234-123456789abc'");

  // 测试单行提示词在 options.useTerminalMessage: true 时调用 /api/terminal/sessions/message
  const singleLineMessage = "这是一条单行终端消息提示词";
  const sentMsg = await sandbox.sendTerminalPromptInput(singleLineMessage, {
    sessionId: "session-1",
    useTerminalMessage: true,
  });
  assert.equal(sentMsg, true);
  const msgCall = calls.find(
    (c) => c[0] === "request" && c[1] === "/api/terminal/sessions/message" && c[2].data === singleLineMessage,
  );
  assert.ok(msgCall, "使用终端消息投递时，单行提示词也必须直接调用 /api/terminal/sessions/message");
  assert.equal(msgCall[2].bracketed_paste, true, "终端消息必须携带 bracketed_paste: true");
});

test("new terminal dialog exposes refresh-all-quotas button after session-only checkbox and custom picker CSS", () => {
  for (const html of [terminalHtml, indexHtml]) {
    assert.match(
      html,
      /id="terminal-specified-task-session-only"[\s\S]*?仅对此会话[\s\S]*?<\/label>\s*<button[^>]*id="terminal-specified-task-refresh-quotas"[^>]*>刷新所有账号额度<\/button>/,
    );
  }
  assert.match(terminalStyles, /\.terminal-specified-task-refresh-quotas\s*\{/);
  assert.match(terminalStyles, /\.terminal-preset-picker-menu\s*\{/);
  assert.match(terminalStyles, /\.terminal-preset-picker-option\s*\{/);
});

function createDialogPresetHarness({ requestJsonImpl } = {}) {
  const listeners = new Map();
  const makeEl = (tagName = "div", id = "") => {
    const elListeners = new Map();
    const attrs = new Map();
    const el = {
      tagName: tagName.toUpperCase(),
      id,
      value: "",
      textContent: "",
      title: "",
      checked: false,
      disabled: false,
      hidden: false,
      required: false,
      open: true,
      dataset: {},
      className: "",
      children: [],
      options: [],
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() { return false; },
      },
      get selectedOptions() {
        if (this.tagName === "SELECT") {
          const found = this.options.find((o) => o.value === this.value);
          return found ? [found] : (this.options[0] ? [this.options[0]] : []);
        }
        return [];
      },
      append(...nodes) {
        for (const n of nodes) {
          this.children.push(n);
          if (this.tagName === "SELECT" && n.tagName === "OPTION") {
            this.options.push(n);
            if (!this.value && n.selected) this.value = n.value;
          }
        }
      },
      replaceChildren(...nodes) {
        this.children = [];
        if (this.tagName === "SELECT") {
          this.options = [];
          this.value = "";
        }
        this.append(...nodes);
      },
      addEventListener(type, fn) {
        if (!elListeners.has(type)) elListeners.set(type, []);
        elListeners.get(type).push(fn);
      },
      async dispatchEvent(event) {
        for (const fn of elListeners.get(event.type) || []) {
          await fn(event);
        }
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      focus() {},
      close() { this.open = false; },
      showModal() { this.open = true; },
    };
    return el;
  };

  const preset = makeEl("select", "terminal-specified-task-preset");
  const presetNote = makeEl("span", "terminal-specified-task-preset-note");
  const refreshQuotas = makeEl("button", "terminal-specified-task-refresh-quotas");
  refreshQuotas.textContent = "刷新所有账号额度";
  const dialog = makeEl("dialog", "terminal-specified-task-dialog");
  const status = makeEl("div", "terminal-specified-task-status");
  const agentList = makeEl("div", "terminal-specified-task-agent-list");
  const form = makeEl("form", "terminal-specified-task-form");

  let activeAgent = "codex";
  let activeMode = "fixed";
  const byId = new Map([
    ["terminal-specified-task-preset", preset],
    ["terminal-specified-task-preset-note", presetNote],
    ["terminal-specified-task-refresh-quotas", refreshQuotas],
    ["terminal-specified-task-dialog", dialog],
    ["terminal-specified-task-status", status],
    ["terminal-specified-task-agent-list", agentList],
    ["terminal-specified-task-form", form],
  ]);

  const sandbox = {
    setTimeout,
    clearTimeout,
    Event: class { constructor(type, opts = {}) { this.type = type; this.bubbles = Boolean(opts.bubbles); } },
    document: {
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(tag),
      createDocumentFragment: () => ({ children: [], append(...n) { this.children.push(...n); } }),
      querySelector(sel) {
        if (sel === 'input[name="terminal-specified-task-agent"]:checked') {
          return { value: activeAgent };
        }
        if (sel === 'input[name="terminal-specified-task-mode"]:checked') {
          return { value: activeMode };
        }
        return null;
      },
      querySelectorAll: () => [],
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
    },
    window: { addEventListener() {} },
    specifiedPresetModel: () => "",
    cloneDefaultTerminalAgentCommands: () => [
      { key: "codex", label: "Codex", new_command: "codex", resume_command: "codex --resume {session_id}" },
      { key: "codebuddy", label: "CodeBuddy", new_command: "codebuddy", resume_command: "codebuddy --resume {session_id}" },
      { key: "devin", label: "Devin", new_command: "devin", resume_command: "devin --resume {session_id}" },
      { key: "agy", label: "agy", new_command: "agy", resume_command: "agy --conversation {session_id}" },
    ],
    requestJson: requestJsonImpl,
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);
  sandbox.terminalSpecifiedTaskAgent = () => activeAgent;
  sandbox.terminalSpecifiedTaskMode = () => activeMode;

  return {
    sandbox,
    preset,
    presetNote,
    refreshQuotas,
    dialog,
    status,
    form,
    setAgent(a) { activeAgent = a; },
    setMode(m) { activeMode = m; },
  };
}

test("preset loading discards stale AGY/consult responses, clears old options on failure, and avoids duplicate agent-change requests", async () => {
  let resolveAgy;
  let resolveConsult;
  const requests = [];
  const harness = createDialogPresetHarness({
    requestJsonImpl: (url) => {
      requests.push(url);
      if (url === "/api/agy/presets") {
        return new Promise((resolve) => { resolveAgy = resolve; });
      }
      if (url === "/api/auth/codebuddy-accounts") {
        return Promise.resolve([
          { id: "cb-1", nickname: "Buddy Alpha", active: true },
          { id: "cb-2", nickname: "Buddy Beta", active: false },
        ]);
      }
      if (url === "/api/agent/api-presets") {
        return new Promise((resolve) => { resolveConsult = resolve; });
      }
      return Promise.resolve([]);
    },
  });
  const { sandbox, preset, form } = harness;

  // 1. AGY 慢请求尚未返回时切换到 CodeBuddy，不能被晚到的 AGY 覆盖
  harness.setAgent("agy");
  const agyLoad = sandbox.loadTerminalSpecifiedTaskPresets();
  harness.setAgent("codebuddy");
  const cbLoad = sandbox.loadTerminalSpecifiedTaskPresets();
  await cbLoad;
  assert.equal(preset.dataset.agent, "codebuddy");
  assert.deepEqual(preset.options.map((o) => o.value), ["cb-1", "cb-2"]);

  resolveAgy([{ id: "agy-late", name: "AGY Late", current: true }]);
  await agyLoad;
  assert.equal(preset.dataset.agent, "codebuddy");
  assert.deepEqual(preset.options.map((o) => o.value), ["cb-1", "cb-2"]);

  // 2. consult 慢请求在切回 fixed 后才返回，也必须被丢弃
  harness.setMode("consult");
  const consultLoad = sandbox.loadTerminalSpecifiedTaskPresets();
  harness.setMode("fixed");
  harness.setAgent("codebuddy");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  resolveConsult({ presets: [{ id: "api-late", name: "Late API" }] });
  await consultLoad;
  assert.equal(preset.dataset.agent, "codebuddy");
  assert.deepEqual(preset.options.map((o) => o.value), ["cb-1", "cb-2"]);

  // 3. 切换到一个请求失败的 Agent 时，不能残留上一个 Agent（codebuddy）的账号
  sandbox.requestJson = async (url) => {
    requests.push(url);
    if (url === "/api/agy/presets") throw new Error("network down");
    return [];
  };
  harness.setAgent("agy");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.notEqual(preset.dataset.agent, "codebuddy");
  assert.deepEqual(preset.options.map((o) => o.value), [""]);
  assert.equal(preset.options[0].textContent, "读取账号失败");

  // 4. bindTerminalSpecifiedTaskDialog 只通过表单委托触发一次加载（无重复 radio change 监听）
  const beforeCount = requests.length;
  sandbox.requestJson = async (url) => {
    requests.push(url);
    return [{ id: "cb-once", nickname: "Buddy Once", active: true }];
  };
  sandbox.bindTerminalSpecifiedTaskDialog();
  harness.setAgent("codebuddy");
  await form.dispatchEvent({ type: "change", target: { name: "terminal-specified-task-agent" } });
  const added = requests.slice(beforeCount);
  assert.deepEqual(added, ["/api/auth/codebuddy-accounts"]);
});

test("refreshAllTerminalSpecifiedTaskQuotas updates accounts for codebuddy, agy, codex, and devin", async () => {
  const calls = [];
  let agyPolls = 0;
  let codebuddyCredits = 12;
  let agyPct = 0.4;
  const harness = createDialogPresetHarness({
    requestJsonImpl: async (url, opts = {}) => {
      const method = opts.method || "GET";
      calls.push([method, url]);
      if (url === "/api/auth/codebuddy-accounts") {
        return [
          { id: "cb-1", nickname: "CB1", active: true, credits: { totalRemaining: codebuddyCredits, updatedAt: 1000 } },
          { id: "cb-2", nickname: "CB2", active: false, credits: { totalRemaining: 50, updatedAt: 1000 } },
        ];
      }
      if (url === "/api/auth/codebuddy-accounts/cb-1/credits") {
        codebuddyCredits = 99;
        return { ok: true, totalRemaining: 99, updatedAt: Date.now() };
      }
      if (url === "/api/auth/codebuddy-accounts/cb-2/credits") {
        return { ok: true, totalRemaining: 88, updatedAt: Date.now() };
      }
      if (url === "/api/agy/presets") {
        return [
          {
            id: "agy-1",
            name: "AGY1",
            current: true,
            quota_cached_at: 100,
            quota_cache: { ok: true, quotaSummary: { groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: agyPct }] }] } },
          },
        ];
      }
      if (url === "/api/agy/presets/quota-all" && method === "POST") {
        return { ok: true, task: { running: true, completed: 0, total: 1 } };
      }
      if (url === "/api/agy/tasks/status") {
        agyPolls++;
        agyPct = 0.85;
        return { ok: true, quota_all: { running: false, completed: 1, total: 1, succeeded: 1, failed: 0, errors: [] } };
      }
      if (url === "/api/auth/codex-accounts") {
        return {
          accounts: [
            { id: "oauth-1", kind: "oauth", name: "OAuth1", active: true },
            { id: "api-1", kind: "api", name: "API1", active: false },
          ],
        };
      }
      if (url === "/api/auth/presets/refresh-all-quotas" && method === "PUT") {
        return { ok: true, failure_count: 0, failures: [] };
      }
      if (url === "/api/auth/presets") {
        return {
          presets: [
            {
              id: "oauth-1",
              details: { hourly_percentage: 20, weekly_percentage: 35, last_refresh: new Date().toISOString() },
            },
          ],
        };
      }
      if (url === "/api/auth/devin-accounts") {
        return [
          { id: "dev-cli", name: "Devin CLI", client_type: "cli", active: true },
          { id: "dev-desk", name: "Devin Desktop", client_type: "desktop", active: false },
        ];
      }
      if (url === "/api/auth/devin-accounts/dev-cli/quota") {
        return { overage_balance: 42.5, daily_percentage: 15, weekly_percentage: 30, queried_at: Date.now() };
      }
      return {};
    },
  });

  const { sandbox, preset } = harness;

  // CodeBuddy
  harness.setAgent("codebuddy");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  await sandbox.refreshAllTerminalSpecifiedTaskQuotas();
  assert.ok(calls.some(([m, u]) => m === "GET" && u === "/api/auth/codebuddy-accounts/cb-1/credits"));
  assert.ok(calls.some(([m, u]) => m === "GET" && u === "/api/auth/codebuddy-accounts/cb-2/credits"));
  assert.match(preset.options[0].textContent, /积分 99/);

  // AGY
  harness.setAgent("agy");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  await sandbox.refreshAllTerminalSpecifiedTaskQuotas();
  assert.ok(calls.some(([m, u]) => m === "POST" && u === "/api/agy/presets/quota-all"));
  assert.ok(agyPolls >= 1);
  assert.match(preset.options[0].textContent, /5h85%/);

  // Codex OAuth
  harness.setAgent("codex");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  await sandbox.refreshAllTerminalSpecifiedTaskQuotas();
  assert.ok(calls.some(([m, u]) => m === "PUT" && u === "/api/auth/presets/refresh-all-quotas"));
  assert.ok(calls.some(([m, u]) => m === "GET" && u === "/api/auth/presets"));
  assert.match(preset.options.find((o) => o.value === "oauth-1").textContent, /5h剩80% 7d剩65%/);

  // Devin (CLI only, Desktop skipped)
  harness.setAgent("devin");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  await sandbox.refreshAllTerminalSpecifiedTaskQuotas();
  assert.ok(calls.some(([m, u]) => m === "GET" && u === "/api/auth/devin-accounts/dev-cli/quota"));
  assert.equal(calls.some(([, u]) => u.includes("dev-desk")), false);
  assert.match(preset.options.find((o) => o.value === "dev-cli").textContent, /余额 42\.50 日15% 周30%/);
});

test("refreshSingleTerminalSpecifiedTaskAccountQuota updates option in place without re-sorting, deduplicates, and enforces hover cooldown", async () => {
  let resolveHover;
  const singleCalls = [];
  const harness = createDialogPresetHarness({
    requestJsonImpl: (url, opts = {}) => {
      singleCalls.push([opts.method || "GET", url]);
      if (url === "/api/auth/codebuddy-accounts") {
        return Promise.resolve([
          { id: "cb-top", nickname: "Top", active: true, credits: { totalRemaining: 5, updatedAt: 1000 } },
          { id: "cb-second", nickname: "Second", active: false, credits: { totalRemaining: 10, updatedAt: 1000 } },
        ]);
      }
      if (url === "/api/auth/codebuddy-accounts/cb-second/credits") {
        return new Promise((resolve) => { resolveHover = resolve; });
      }
      if (url === "/api/auth/presets/oauth-1/refresh-quota") {
        return Promise.resolve({ ok: true, preset: { details: { hourly_percentage: 10, weekly_percentage: 25 } } });
      }
      if (url === "/api/auth/codex-accounts") {
        return Promise.resolve({ accounts: [{ id: "oauth-1", kind: "oauth", name: "OAuth1", active: true }] });
      }
      return Promise.resolve({});
    },
  });
  const { sandbox, preset } = harness;

  harness.setAgent("codebuddy");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  assert.deepEqual(preset.options.map((o) => o.value), ["cb-top", "cb-second"]);

  // 并发悬停同一账号只发一次请求
  const p1 = sandbox.refreshSingleTerminalSpecifiedTaskAccountQuota("codebuddy", "cb-second", { source: "hover" });
  const p2 = sandbox.refreshSingleTerminalSpecifiedTaskAccountQuota("codebuddy", "cb-second", { source: "hover" });
  resolveHover({ ok: true, totalRemaining: 500, updatedAt: Date.now() });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true);
  assert.equal(r2.skipped, true);
  assert.equal(
    singleCalls.filter(([, u]) => u === "/api/auth/codebuddy-accounts/cb-second/credits").length,
    1,
  );
  // 原地更新文案内含新积分且顺序不跳变
  assert.deepEqual(preset.options.map((o) => o.value), ["cb-top", "cb-second"]);
  assert.match(preset.options[1].textContent, /积分 500/);

  // 冷却期内再次悬停直接跳过
  const r3 = await sandbox.refreshSingleTerminalSpecifiedTaskAccountQuota("codebuddy", "cb-second", { source: "hover" });
  assert.equal(r3.skipped, true);
  assert.equal(r3.cached, true);
  assert.equal(
    singleCalls.filter(([, u]) => u === "/api/auth/codebuddy-accounts/cb-second/credits").length,
    1,
  );

  // Codex OAuth 单账号原地更新
  harness.setAgent("codex");
  await sandbox.loadTerminalSpecifiedTaskPresets();
  const r4 = await sandbox.refreshSingleTerminalSpecifiedTaskAccountQuota("codex", "oauth-1", { source: "hover" });
  assert.equal(r4.ok, true);
  assert.match(preset.options[0].textContent, /5h剩90% 7d剩75%/);
});






test("新开对话框 AGY 账号下拉用付费PRO/免费PRO标记区分套餐", () => {
  const sandbox = {
    document: {
      getElementById() { return null; },
      querySelector() { return null; },
    },
    state: { sessions: [] },
  };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);

  const paidCache = {
    ok: true,
    models: { "gemini-4-neon": { quotaInfo: { remainingFraction: 0.5 } } },
  };
  const freeCache = {
    ok: true,
    models: { "gemini-2.5-flash": { quotaInfo: { remainingFraction: 0.5 } } },
  };
  const unknownCache = { ok: false };

  assert.equal(sandbox.terminalSpecifiedTaskAgyPlanKind(paidCache), "paid");
  assert.equal(sandbox.terminalSpecifiedTaskAgyPlanKind(freeCache), "free");
  assert.equal(sandbox.terminalSpecifiedTaskAgyPlanKind(unknownCache), "");

  const now = Date.now();
  const paidText = sandbox.terminalSpecifiedTaskAccountOptionText(
    { id: "a1", name: "paid-account", planKind: "paid" }, "agy", now,
  );
  const freeText = sandbox.terminalSpecifiedTaskAccountOptionText(
    { id: "a2", name: "free-account", planKind: "free" }, "agy", now,
  );
  const unknownText = sandbox.terminalSpecifiedTaskAccountOptionText(
    { id: "a3", name: "unknown-account" }, "agy", now,
  );
  assert.match(paidText, /付费PRO/);
  assert.match(freeText, /免费PRO/);
  assert.doesNotMatch(unknownText, /(付费|免费)PRO/);
  // 标记放在账号名之后，不挤占“当前/账号名”作为首个分段。
  assert.equal(paidText.split(" · ")[0], "paid-account");

  // 非 AGY 智能体不受影响。
  const codexText = sandbox.terminalSpecifiedTaskAccountOptionText(
    { id: "c1", name: "codex-account", planKind: "paid" }, "codex", now,
  );
  assert.doesNotMatch(codexText, /(付费|免费)PRO/);
});

test("AGY 套餐标记在自定义下拉里显示为暖色付费徽标", () => {
  const sandbox = {
    document: {
      getElementById(id) {
        return id === "terminal-specified-task-preset" ? preset : null;
      },
      querySelector() { return null; },
      createElement() { return { className: "", textContent: "", title: "" }; },
    },
    state: { sessions: [] },
  };
  const option = {
    value: "agy-paid",
    textContent: "paid-account · 付费PRO · 额度 90%",
    title: "paid-account · 付费PRO · 额度 90%",
    dataset: { planKind: "paid" },
  };
  const preset = {
    options: [option],
    value: "agy-paid",
    selectedOptions: [option],
    disabled: false,
    dataset: { agent: "agy" },
  };
  const triggerLabel = {
    textContent: "",
    children: [],
    append(...nodes) { this.children.push(...nodes); },
  };
  const trigger = { title: "", disabled: false };
  vm.createContext(sandbox);
  vm.runInContext(specifiedTaskSource, sandbox);
  // 顶层 let 绑定在 vm 的词法环境里，不能用 sandbox 属性覆盖。
  sandbox.__fakePicker = { trigger, triggerLabel, menu: {}, pendingSync: false };
  vm.runInContext("terminalSpecifiedTaskPresetPickerState = __fakePicker", sandbox);
  sandbox.syncTerminalSpecifiedTaskPresetPickerTrigger();

  // 触发器正文不再重复纯文本标记，改用带样式的徽标。
  assert.equal(triggerLabel.textContent, "paid-account · 额度 90%");
  assert.equal(triggerLabel.children.length, 1);
  assert.equal(triggerLabel.children[0].className, "terminal-preset-picker-plan-badge is-paid");
  assert.equal(triggerLabel.children[0].textContent, "付费PRO");

  // 原生 option 保留 dataset，自定义 picker 行据此上色；付费走暖色变量。
  assert.match(specifiedTaskSource, /option\.dataset\.planKind = item\.planKind \|\| ""/);
  assert.match(specifiedTaskSource, /terminal-preset-picker-plan-badge is-\$\{planKind\}/);
  assert.match(
    readFileSync(new URL("../static/styles-terminal.css", import.meta.url), "utf8"),
    /\.terminal-preset-picker-plan-badge\.is-paid\s*\{[^}]*color:\s*var\(--warm/,
  );
});
