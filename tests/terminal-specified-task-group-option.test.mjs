import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const specifiedTaskSource = readFileSync(
  new URL("../static/terminal-specified-task.js", import.meta.url),
  "utf8",
);

function loadSpecifiedTask(overrides = {}) {
  const elements = new Map(Object.entries(overrides.elements || {}));
  const context = {
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: () => null,
    },
    state: { activeSessionId: "s1", currentPath: "project", sessions: [] },
    terminalMessageGroups: (sessions) => [{
      token: "group-1",
      name: "提审组",
      color: "#ff5500",
      members: sessions.filter((session) => session.group_token === "group-1"),
    }],
    terminalMessageGroupLabel: (group) => group.name || "GROUP",
    terminalMessageGroupMemberIds: (group) => group.members.map((member) => member.id),
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(specifiedTaskSource, context);
  return context;
}

test("new terminal dialog exposes an optional current-group selector", () => {
  assert.match(terminalHtml, /id="terminal-specified-task-group-field"/);
  assert.match(terminalHtml, /id="terminal-specified-task-join-group"[^>]*type="checkbox"/);
  assert.match(terminalHtml, /<span>加入当前群组<\/span>/);
  assert.match(terminalHtml, /id="terminal-specified-task-group"/);
  assert.match(terminalHtml, /terminal-specified-task\.js\?v=/);
});

test("launch joins the selected group without replacing existing members", async () => {
  const calls = [];
  const existing = [
    { id: "s1", name: "lead", group_token: "group-1", group_fixed_order: true },
    { id: "s2", name: "worker", group_token: "group-1" },
  ];
  const created = { id: "created", name: "created", path: "project" };
  const context = loadSpecifiedTask({
    state: { activeSessionId: "s1", currentPath: "project", sessions: existing },
    async createSession(options) {
      calls.push(["create", options.autoSelect]);
      return created;
    },
    async renameTerminalForTool(sessionId, name) {
      calls.push(["rename", sessionId, name]);
      return { ...created, name };
    },
    async requestJson(url, options) {
      calls.push(["group", url, JSON.parse(options.body)]);
      return { ok: true };
    },
    async loadSessions(options) {
      calls.push(["reload", options]);
    },
    selectSession(sessionId, options) {
      calls.push(["select", sessionId, options]);
    },
    async waitForTerminalToolSessionReady(sessionId) {
      calls.push(["ready", sessionId]);
    },
    async sendTerminalAutoTypedInput(command, options) {
      calls.push(["send", command, options.sessionId]);
      return true;
    },
    runCommand: undefined,
  });
  await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex",
    groupId: "group-1",
    groupRole: "executor",
  });
  assert.deepEqual(
    calls.filter((item) => item[0] === "create").map((item) => item[1]),
    [false],
    "joining a group must also defer the socket until membership is saved",
  );
  assert.deepEqual(calls.find((item) => item[0] === "group")[2], {
    member_ids: ["s1", "s2", "created"],
    fixed_order: true,
    group_color: "#ff5500",
    group_name: "提审组",
    group_roles: [{ session_id: "created", role: "executor" }],
  });
  assert.equal(
    calls.findIndex((item) => item[0] === "group") < calls.findIndex((item) => item[0] === "send"),
    true,
    "membership must be saved before the first member command is sent",
  );
  assert.equal(
    calls.some((item) => item[0] === "ready"),
    false,
    "joining a group must not wait for a browser WebSocket readiness barrier",
  );
  assert.equal(
    calls.some((item) => item[0] === "select" && item[1] === "created" && item[2]?.connect === true),
    true,
  );
});

test("legacy generated hsl group colors are not submitted to the hex-only API", async () => {
  const calls = [];
  const existing = [
    { id: "s1", name: "lead", group_token: "group-1" },
    { id: "s2", name: "worker", group_token: "group-1" },
  ];
  const context = loadSpecifiedTask({
    terminalMessageGroups: () => [{
      token: "group-1",
      name: "",
      color: "hsl(120 76% 52%)",
      members: existing,
    }],
    state: { activeSessionId: "s1", currentPath: "project", sessions: existing },
    async createSession() {
      return { id: "created", name: "created", path: "project" };
    },
    async renameTerminalForTool(sessionId, name) {
      return { id: sessionId, name };
    },
    async requestJson(url, options) {
      calls.push(JSON.parse(options.body));
      return { ok: true };
    },
    async loadSessions() {},
    async waitForTerminalToolSessionReady() {},
    async sendTerminalAutoTypedInput() {
      return true;
    },
  });
  await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex",
    groupId: "group-1",
  });
  assert.equal(calls[0].group_color, undefined);
});

test("selected group is ignored unless the optional checkbox is enabled", () => {
  const joinGroup = { checked: false };
  const group = { value: "group-1" };
  const context = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-join-group": joinGroup,
      "terminal-specified-task-group": group,
    },
  });
  assert.equal(context.terminalSpecifiedTaskSelectedGroup(), "");
  joinGroup.checked = true;
  assert.equal(context.terminalSpecifiedTaskSelectedGroup(), "group-1");
});

test("new dialog accepts super admin and the three existing group roles", () => {
  assert.match(terminalHtml, /id="terminal-specified-task-group-role"/);
  assert.match(terminalHtml, /<option value="manager">普通管理员<\/option>/);
  assert.match(terminalHtml, /<option value="executor">执行者<\/option>/);
  assert.match(terminalHtml, /<option value="reviewer">复核者<\/option>/);
  const context = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-join-group": { checked: true },
      "terminal-specified-task-group-role": { value: "manager" },
    },
  });
  assert.equal(context.terminalSpecifiedTaskSelectedGroupRole(), "manager");
  assert.match(terminalHtml, /<option value="super_admin">👑 超级管理员<\/option>/);
  const superContext = loadSpecifiedTask({ elements: {
    "terminal-specified-task-join-group": { checked: true },
    "terminal-specified-task-group-role": { value: "super_admin" },
  } });
  assert.equal(superContext.terminalSpecifiedTaskSelectedGroupRole(), "super_admin");
});

test("new dialog exposes a self-assembled group with a terminal count", () => {
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-field"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group"[^>]*type="checkbox"/);
  assert.match(terminalHtml, /<span>自组群<\/span>/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-count"[^>]*type="number"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-summary"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-config"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-name"[\s\S]*?maxlength="32"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-pair-hint"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-template"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-save"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-rename"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-delete"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-name-editor"/);
  assert.match(terminalHtml, /id="terminal-specified-task-new-group-template-name"/);
  assert.match(terminalHtml, /id="terminal-specified-task-role-super-admin"/);
  assert.match(terminalHtml, /<span>👑 超级管理员<\/span>/);
  assert.match(terminalHtml, /id="terminal-specified-task-role-manager"/);
  assert.match(terminalHtml, /id="terminal-specified-task-role-executor"/);
  assert.match(terminalHtml, /id="terminal-specified-task-role-reviewer"/);
  assert.match(terminalHtml, /terminal-specified-task\.js\?v=20261213-self-group-member-name/);
  assert.match(terminalHtml, /specified-preset-actions\.js\?v=20261208-self-group-name-pair/);
  assert.match(terminalHtml, /styles-terminal\.css\?v=20261213-delivery-6state/);
  assert.match(terminalHtml, /min="2"[\s\S]*?max="8"/);
  assert.match(terminalHtml, /value="2"/);

  const context = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-join-group": { checked: false },
      "terminal-specified-task-new-group": { checked: true },
      "terminal-specified-task-new-group-count": { value: "9" },
    },
  });
  assert.equal(context.terminalSpecifiedTaskCreateGroup(), true);
  assert.equal(context.terminalSpecifiedTaskCreateGroupCount(), 8);
});

test("self-assembled launch creates, renames, groups, and starts every member terminal without hijacking active session", async () => {
  const calls = [];
  const disabledAutoCompact = [];
  const sessions = [
    { id: "created-1", name: "backend_1", path: "project" },
    { id: "created-2", name: "backend_2", path: "project" },
    { id: "created-3", name: "backend_3", path: "project" },
  ];
  let next = 0;
  const context = loadSpecifiedTask({
    setTimeout,
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    disableAutoCompactForSession(sessionId) {
      disabledAutoCompact.push(sessionId);
    },
    async createSession(options) {
      calls.push(["create", options.autoSelect]);
      const session = sessions[next];
      next += 1;
      return session;
    },
    async renameTerminalForTool(sessionId, name) {
      calls.push(["rename", sessionId, name]);
      const session = sessions.find((item) => item.id === sessionId);
      return { ...session, name };
    },
    async requestJson(url, options) {
      calls.push(["group", url, JSON.parse(options.body)]);
      return { ok: true };
    },
    async loadSessions(options) {
      calls.push(["reload", options]);
    },
    selectSession(sessionId, options) {
      calls.push(["select", sessionId, options]);
    },
    async waitForTerminalToolSessionReady(sessionId) {
      calls.push(["ready", sessionId]);
    },
    async sendTerminalAutoTypedInput(command, options) {
      calls.push(["send", command, options.sessionId]);
      return true;
    },
  });
  const managerSession = await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex '主任务'",
    memberRunCommand: "codex",
    terminalName: "stockTask_需求",
    terminalNameSuffix: "需求",
    autoCompact: false,
    createGroup: true,
    createGroupCount: 3,
  });
  assert.deepEqual(disabledAutoCompact, ["created-1", "created-2", "created-3"]);
  assert.deepEqual(
    calls.filter((item) => item[0] === "rename"),
    [
      ["rename", "created-1", "stockTask_需求_管理者_1"],
      ["rename", "created-2", "stockTask_需求_执行者_2"],
      ["rename", "created-3", "stockTask_需求_执行者_3"],
    ],
  );
  assert.deepEqual(calls.find((item) => item[0] === "group")[2], {
    member_ids: ["created-1", "created-2", "created-3"],
    group_name: "stockTask_自组群",
    group_roles: [
      { session_id: "created-1", role: "manager" },
      { session_id: "created-2", role: "executor" },
      { session_id: "created-3", role: "executor" },
    ],
  });
  assert.deepEqual(
    calls.filter((item) => item[0] === "create").map((item) => item[1]),
    [false, false, false],
    "grouped sessions must not open a websocket before membership is saved",
  );
  assert.equal(
    calls.some((item) => item[0] === "select"),
    false,
    "self-assembled group must not hijack the currently active workspace session",
  );
  assert.equal(
    calls.some((item) => item[0] === "ready"),
    false,
    "self-assembled group starts members directly via backend PTY without waiting for browser WS",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(calls.find((item) => item[0] === "reload")[1])),
    {
      preferredSessionId: "source",
      preserveCurrentList: true,
      forcePreferredSession: false,
    },
  );
  assert.deepEqual(calls.filter((item) => item[0] === "send"), [
    ["send", "codex '主任务'", "created-1"],
    ["send", "codex", "created-2"],
    ["send", "codex", "created-3"],
  ]);
  assert.equal(managerSession.id, "created-1");
  assert.equal(managerSession.groupSessions.length, 3);
});

test("self-assembled launch selects manager when no session was active", async () => {
  const calls = [];
  let next = 0;
  const sessions = [
    { id: "created-1", name: "backend_1", path: "project" },
    { id: "created-2", name: "backend_2", path: "project" },
  ];
  const context = loadSpecifiedTask({
    state: {
      activeSessionId: "",
      currentPath: "project",
      sessions: [],
      loadingSessions: true,
    },
    async createSession() {
      const session = sessions[next];
      next += 1;
      return session;
    },
    async renameTerminalForTool(sessionId, name) {
      const session = sessions.find((item) => item.id === sessionId);
      return { ...session, name };
    },
    async requestJson(url, options) {
      calls.push(["group", url, JSON.parse(options.body)]);
      return { ok: true };
    },
    async loadSessions(options) {
      calls.push(["reload", options]);
      return undefined;
    },
    selectSession(sessionId, options) {
      calls.push(["select", sessionId, options]);
    },
    async sendTerminalAutoTypedInput(command, options) {
      calls.push(["send", command, options.sessionId]);
      return true;
    },
  });

  await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex",
    terminalName: "stockTask",
    createGroup: true,
    createGroupCount: 2,
  });

  const targetSelections = calls.filter(
    (item) => item[0] === "select" && item[1] === "created-1" && item[2]?.connect === true,
  );
  assert.equal(targetSelections.length, 1, "manager should be selected once without waiting for the background refresh");
  assert.equal(
    calls.findIndex((item) => item[0] === "group") < calls.findIndex(
      (item) => item[0] === "select" && item[1] === "created-1" && item[2]?.connect === true,
    ),
    true,
  );
  assert.equal(
    calls.findIndex((item) => item[0] === "select" && item[1] === "created-1" && item[2]?.connect === true)
      < calls.findIndex((item) => item[0] === "reload"),
    true,
    "background refresh must start after the target socket is selected",
  );
  assert.deepEqual(calls.filter((item) => item[0] === "send"), [
    ["send", "codex", "created-1"],
    ["send", "codex", "created-2"],
  ]);
});

test("temporary webclx run self-group launches sequentially with stagger", async () => {
  const sendOrder = [];
  let next = 0;
  const sessions = [
    { id: "created-1", name: "backend_1", path: "project" },
    { id: "created-2", name: "backend_2", path: "project" },
  ];
  const context = loadSpecifiedTask({
    setTimeout,
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    async createSession() {
      const session = sessions[next++];
      return session;
    },
    async renameTerminalForTool(sessionId, name) {
      const session = sessions.find((item) => item.id === sessionId);
      return { ...session, name };
    },
    async requestJson() {
      return { ok: true };
    },
    async loadSessions() {},
    async sendTerminalAutoTypedInput(command, options) {
      sendOrder.push([options.sessionId, command, Date.now()]);
      return true;
    },
  });

  await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "webclx run api 'preset-1' -- codex",
    memberRunCommand: "webclx run api 'preset-1' -- codex",
    createGroup: true,
    createGroupCount: 2,
    temporaryGroupLaunchStaggerMs: 20,
  });

  assert.equal(sendOrder.length, 2);
  assert.equal(sendOrder[0][0], "created-1");
  assert.equal(sendOrder[1][0], "created-2");
  assert.ok(sendOrder[1][2] - sendOrder[0][2] >= 15);
});

test("submitTerminalSpecifiedTask closes dialog synchronously for Codex and external self-group and reports progress", async () => {
  const events = [];
  let dialogOpen = true;
  let releaseLaunch;
  const launchGate = new Promise((resolve) => {
    releaseLaunch = resolve;
  });
  const presetEl = {
    value: "preset-codex-1",
    dataset: { activeId: "preset-codex-1" },
    selectedOptions: [{ textContent: "Codex主号 · gpt-5.4", dataset: { kind: "api" } }],
  };
  const taskEl = { value: "拆分任务并执行" };
  const newGroupEl = { checked: true };
  const newGroupCountEl = { value: "3" };
  const joinGroupEl = { checked: false };
  const autoCompactEl = { checked: true };
  const dialogEl = {
    get open() { return dialogOpen; },
    close() {
      dialogOpen = false;
      events.push(["dialog.close"]);
    },
  };
  const codexContext = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-dialog": dialogEl,
      "terminal-specified-task-preset": presetEl,
      "terminal-specified-task-text": taskEl,
      "terminal-specified-task-new-group": newGroupEl,
      "terminal-specified-task-new-group-count": newGroupCountEl,
      "terminal-specified-task-join-group": joinGroupEl,
      "terminal-specified-task-auto-compact": autoCompactEl,
    },
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    executeSpecifiedPreset: async (opts) => {
      events.push(["executeSpecifiedPreset:start", opts.agent, opts.presetId, opts.createGroup, opts.createGroupCount]);
      await launchGate;
      return {
        applied: { deferred: false },
        launchResult: {
          id: "created-1",
          name: "proj_管理者_1",
          path: "project",
          groupName: "proj_自组群",
          groupSessions: [{ id: "created-1" }, { id: "created-2" }, { id: "created-3" }],
        },
      };
    },
    updateStatus(msg, tone) {
      events.push(["status", tone, msg]);
    },
    recordTerminalInputHistory: async () => true,
    recordTerminalWorkspaceHistory: async () => true,
  });
  codexContext.terminalSpecifiedTaskAgent = () => "codex";
  codexContext.terminalSpecifiedTaskMode = () => "fixed";
  codexContext.terminalSpecifiedTaskSessionAction = () => "new";
  codexContext.terminalSpecifiedTaskTemporary = () => false;
  codexContext.terminalSpecifiedTaskRememberPreset = () => {};

  const submitPromise = codexContext.submitTerminalSpecifiedTask();
  // Dialog must be closed synchronously before the async launch finishes.
  assert.equal(dialogOpen, false);
  assert.equal(events.some((e) => e[0] === "dialog.close"), true);
  assert.equal(events.some((e) => e[0] === "status" && e[1] === "info" && e[2].includes("正在后台创建 3 个 Codex 自组群终端")), true);
  releaseLaunch();
  await submitPromise;
  assert.equal(events.some((e) => e[0] === "status" && e[1] === "ok" && e[2].includes("proj_自组群")), true);

  // External agent (codebuddy) self-group: synchronous close, single account switch, all members launched.
  const extEvents = [];
  let extDialogOpen = true;
  let releaseExtLaunch;
  const extLaunchGate = new Promise((resolve) => {
    releaseExtLaunch = resolve;
  });
  const extDialogEl = {
    get open() { return extDialogOpen; },
    close() {
      extDialogOpen = false;
      extEvents.push(["dialog.close"]);
    },
  };
  const extPresetEl = {
    value: "cb-acc-2",
    dataset: { activeId: "cb-acc-1" },
    selectedOptions: [{ textContent: "小号2", dataset: { kind: "codebuddy" } }],
  };
  const extContext = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-dialog": extDialogEl,
      "terminal-specified-task-preset": extPresetEl,
      "terminal-specified-task-text": { value: "" },
      "terminal-specified-task-new-group": { checked: true },
      "terminal-specified-task-new-group-count": { value: "2" },
      "terminal-specified-task-join-group": { checked: false },
      "terminal-specified-task-auto-compact": { checked: true },
    },
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    async requestJson(url, opts) {
      extEvents.push(["request", opts?.method || "GET", url]);
      return { ok: true };
    },
    setTimeout,
    updateStatus(msg, tone) {
      extEvents.push(["status", tone, msg]);
    },
    recordTerminalInputHistory: async () => true,
    recordTerminalWorkspaceHistory: async () => true,
  });
  extContext.launchTerminalSpecifiedPreset = async (cwd, opts) => {
    extEvents.push(["launch", cwd, opts.runCommand, opts.memberRunCommand, opts.createGroupCount]);
    await extLaunchGate;
    return {
      id: "cb-1",
      name: "proj_管理者_1",
      path: cwd,
      groupName: "proj_自组群",
      groupSessions: [{ id: "cb-1" }, { id: "cb-2" }],
    };
  };
  extContext.terminalSpecifiedTaskAgent = () => "codebuddy";
  extContext.terminalSpecifiedTaskMode = () => "fixed";
  extContext.terminalSpecifiedTaskSessionAction = () => "new";
  extContext.terminalSpecifiedTaskTemporary = () => false;
  extContext.terminalSpecifiedTaskRememberPreset = () => {};

  const extPromise = extContext.submitTerminalSpecifiedTask();
  assert.equal(extDialogOpen, false);
  assert.equal(extEvents.some((e) => e[0] === "dialog.close"), true);
  releaseExtLaunch();
  await extPromise;
  assert.deepEqual(
    extEvents.filter((e) => e[0] === "request" && e[2].includes("/codebuddy-accounts/")),
    [["request", "PUT", "/api/auth/codebuddy-accounts/cb-acc-2/switch"]],
  );
  assert.equal(extEvents.some((e) => e[0] === "status" && e[1] === "ok" && e[2].includes("已创建自组群「proj_自组群」")), true);

  // Failure after early close must notify via page status.
  const errEvents = [];
  let errDialogOpen = true;
  const errContext = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-dialog": {
        get open() { return errDialogOpen; },
        close() { errDialogOpen = false; },
      },
      "terminal-specified-task-preset": presetEl,
      "terminal-specified-task-text": { value: "" },
      "terminal-specified-task-new-group": { checked: true },
      "terminal-specified-task-new-group-count": { value: "2" },
      "terminal-specified-task-join-group": { checked: false },
      "terminal-specified-task-auto-compact": { checked: true },
    },
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    executeSpecifiedPreset: async () => {
      throw new Error("boom");
    },
    updateStatus(msg, tone) {
      errEvents.push(["status", tone, msg]);
    },
  });
  errContext.terminalSpecifiedTaskAgent = () => "codex";
  errContext.terminalSpecifiedTaskMode = () => "fixed";
  errContext.terminalSpecifiedTaskSessionAction = () => "new";
  errContext.terminalSpecifiedTaskTemporary = () => false;
  await errContext.submitTerminalSpecifiedTask();
  assert.equal(errDialogOpen, false);
  assert.equal(errEvents.some((e) => e[0] === "status" && e[1] === "warn" && e[2].includes("boom")), true);
});

test("self-assembled launch failure cleans up every newly created terminal", async () => {
  const calls = [];
  let next = 0;
  const context = loadSpecifiedTask({
    setTimeout,
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    async createSession() {
      const session = { id: `created-${next + 1}`, name: `backend_${next + 1}` };
      next += 1;
      return session;
    },
    async renameTerminalForTool(sessionId, name) {
      return { id: sessionId, name };
    },
    async requestJson(url, options) {
      calls.push([url, options.method]);
      if (url.endsWith("/group")) {
        throw new Error("group failed");
      }
      return { ok: true };
    },
    async loadSessions(options) {
      calls.push(["reload", options.preferredSessionId]);
    },
    async waitForTerminalToolSessionReady() {
      throw new Error("should not start");
    },
  });
  await assert.rejects(
    context.launchTerminalSpecifiedPreset("project", {
      createGroup: true,
      createGroupCount: 2,
    }),
    /自组群启动失败（group failed），已清理 2 个新终端。/,
  );
  assert.deepEqual(calls.filter((item) => item[1] === "DELETE").length, 2);
});

test("renameTerminalForTool falls back to API update when session is pending in state", async () => {
  const terminalToolSource = readFileSync(
    new URL("../static/terminal-tool-actions.js", import.meta.url),
    "utf8",
  );
  assert.match(
    terminalToolSource,
    /const targetPath = session\?\.path \|\| path;[\s\S]*\/api\/terminal\/sessions\/\$\{encodeURIComponent\(targetSessionId\)\}/,
  );
  assert.match(
    terminalToolSource,
    /insertOrReplaceSession\(renamed\)/,
  );
});

test("self-group built-in templates, role counts, saving, renaming, and deleting persist across reloads", () => {
  const storage = new Map();
  const makeLocalStorage = () => ({
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
  });
  const elements = {
    "terminal-specified-task-join-group": { checked: false },
    "terminal-specified-task-new-group": { checked: true },
    "terminal-specified-task-new-group-count": { value: "2" },
    "terminal-specified-task-role-super-admin": { value: "0" },
    "terminal-specified-task-role-manager": { value: "1" },
    "terminal-specified-task-role-executor": { value: "1" },
    "terminal-specified-task-role-reviewer": { value: "0" },
    "terminal-specified-task-new-group-template": {
      value: "",
      options: [],
      replaceChildren() { this.options = []; },
      append(opt) { this.options.push(opt); },
    },
    "terminal-specified-task-new-group-save": { disabled: false },
    "terminal-specified-task-new-group-rename": { disabled: false },
    "terminal-specified-task-new-group-delete": { hidden: true, disabled: true },
  };
  const context = loadSpecifiedTask({
    elements,
    localStorage: makeLocalStorage(),
  });
  context.document.createElement = () => ({ dataset: {} });

  const builtins = context.listTerminalSelfGroupTemplates();
  assert.deepEqual(
    Array.from(builtins, (t) => t.name),
    ["一管理一执行", "一管理一复核", "一管理二复核", "一管理三执行", "一管理三执行一复核", "一超级管理员+一管理二执行一复核"],
  );
  assert.equal(
    context.terminalSelfGroupRoleCountsSummary(builtins.find((t) => t.name === "一管理一执行").counts),
    "1管理 + 1执行",
  );
  assert.equal(
    context.terminalSelfGroupRoleCountsSummary(builtins.find((t) => t.name === "一管理二复核").counts),
    "1管理 + 2复核",
  );
  assert.equal(
    context.terminalSelfGroupRoleCountsSummary(builtins.find((t) => t.name === "一超级管理员+一管理二执行一复核").counts),
    "1超级管理员 + 1管理 + 2执行 + 1复核",
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.terminalSelfGroupRoleListFromCounts(builtins.find((t) => t.name === "一管理二复核").counts))),
    ["manager", "reviewer", "reviewer"],
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.terminalSelfGroupRoleListFromCounts(builtins.find((t) => t.name === "一管理三执行一复核").counts))),
    ["manager", "executor", "executor", "executor", "reviewer"],
  );

  // Rename a built-in template
  context.renameTerminalSelfGroupTemplate("default:double-review", "严格双复核");
  // Save a custom template
  const saved = context.saveTerminalSelfGroupTemplate("前端双执单复", {
    super_admin: 0,
    manager: 1,
    executor: 2,
    reviewer: 1,
  });
  // Rename the custom template
  context.renameTerminalSelfGroupTemplate(saved.id, "攻坚4人组");
  assert.equal(context.deleteTerminalSelfGroupTemplate("default:double-review"), false);

  // Reload in a fresh VM context with same storage
  const reloaded = loadSpecifiedTask({
    elements,
    localStorage: makeLocalStorage(),
  });
  const listAfterReload = reloaded.listTerminalSelfGroupTemplates();
  assert.equal(listAfterReload.find((t) => t.id === "default:double-review")?.name, "严格双复核");
  const customReloaded = listAfterReload.find((t) => t.id === saved.id);
  assert.equal(customReloaded?.name, "攻坚4人组");
  assert.deepEqual(
    JSON.parse(JSON.stringify(customReloaded?.counts)),
    { super_admin: 0, manager: 1, executor: 2, reviewer: 1 },
  );

  // Delete custom template
  assert.equal(reloaded.deleteTerminalSelfGroupTemplate(saved.id), true);
  assert.equal(reloaded.listTerminalSelfGroupTemplates().some((t) => t.id === saved.id), false);

  // Total count distribution & role-count linkage
  const distributed = context.terminalSpecifiedTaskDistributeTotalToRoleCounts(5, {
    super_admin: 0,
    manager: 1,
    executor: 1,
    reviewer: 1,
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(distributed)),
    { super_admin: 0, manager: 1, executor: 3, reviewer: 1 },
  );
  context.terminalSpecifiedTaskApplyRoleCountsToDom(
    { super_admin: 1, manager: 1, executor: 2, reviewer: 1 },
    { syncCount: true, matchTemplate: true },
  );
  assert.equal(elements["terminal-specified-task-new-group-count"].value, "5");
  assert.deepEqual(
    JSON.parse(JSON.stringify(context.terminalSpecifiedTaskCreateGroupRoles())),
    ["super_admin", "manager", "executor", "executor", "reviewer"],
  );
});

test("self-assembled launch uses explicit role counts for naming, group_roles, and group_name", async () => {
  const calls = [];
  const sessions = [
    { id: "s-1", name: "app_1", path: "project" },
    { id: "s-2", name: "app_2", path: "project" },
    { id: "s-3", name: "app_3", path: "project" },
    { id: "s-4", name: "app_4", path: "project" },
    { id: "s-5", name: "app_5", path: "project" },
  ];
  let next = 0;
  const context = loadSpecifiedTask({
    setTimeout,
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    async createSession() {
      return sessions[next++];
    },
    async renameTerminalForTool(sessionId, name) {
      calls.push(["rename", sessionId, name]);
      const session = sessions.find((item) => item.id === sessionId);
      return { ...session, name };
    },
    async requestJson(url, options) {
      calls.push(["group", url, JSON.parse(options.body)]);
      return { ok: true };
    },
    async loadSessions() {},
    async sendTerminalAutoTypedInput(command, options) {
      calls.push(["send", command, options.sessionId]);
      return true;
    },
  });

  const result = await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex '主任务'",
    memberRunCommand: "codex",
    terminalName: "webClx",
    createGroup: true,
    createGroupCount: 5,
    createGroupRoles: ["super_admin", "manager", "executor", "executor", "reviewer"],
    createGroupTemplateName: "超管+一管二执+复核",
  });

  assert.deepEqual(
    calls.filter((c) => c[0] === "rename"),
    [
      ["rename", "s-1", "webClx_超管_1"],
      ["rename", "s-2", "webClx_管理者_2"],
      ["rename", "s-3", "webClx_执行者_3"],
      ["rename", "s-4", "webClx_执行者_4"],
      ["rename", "s-5", "webClx_复核者_5"],
    ],
  );
  assert.deepEqual(calls.find((c) => c[0] === "group")[2], {
    member_ids: ["s-1", "s-2", "s-3", "s-4", "s-5"],
    group_name: "webClx_超管+一管二执+复核",
    group_roles: [
      { session_id: "s-1", role: "super_admin" },
      { session_id: "s-2", role: "manager" },
      { session_id: "s-3", role: "executor" },
      { session_id: "s-4", role: "executor" },
      { session_id: "s-5", role: "reviewer" },
    ],
  });
  assert.deepEqual(calls.filter((c) => c[0] === "send"), [
    ["send", "codex '主任务'", "s-1"],
    ["send", "codex", "s-2"],
    ["send", "codex", "s-3"],
    ["send", "codex", "s-4"],
    ["send", "codex", "s-5"],
  ]);
  assert.equal(result.id, "s-1");
  assert.equal(result.groupName, "webClx_超管+一管二执+复核");
});

test("submitTerminalSpecifiedTask blocks self-group submission when total role count is below 2", async () => {
  const statusCalls = [];
  let dialogOpen = true;
  let launchCalled = false;
  const context = loadSpecifiedTask({
    elements: {
      "terminal-specified-task-dialog": {
        get open() { return dialogOpen; },
        close() { dialogOpen = false; },
      },
      "terminal-specified-task-preset": {
        value: "preset-1",
        dataset: { activeId: "preset-1" },
        selectedOptions: [{ textContent: "Codex主号", dataset: { kind: "api" } }],
      },
      "terminal-specified-task-text": { value: "" },
      "terminal-specified-task-new-group": { checked: true },
      "terminal-specified-task-new-group-count": { value: "1" },
      "terminal-specified-task-role-super-admin": { value: "0" },
      "terminal-specified-task-role-manager": { value: "1" },
      "terminal-specified-task-role-executor": { value: "0" },
      "terminal-specified-task-role-reviewer": { value: "0" },
      "terminal-specified-task-join-group": { checked: false },
      "terminal-specified-task-status": {
        hidden: true,
        textContent: "",
        dataset: {},
      },
    },
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    executeSpecifiedPreset: async () => {
      launchCalled = true;
      return {};
    },
  });
  context.terminalSpecifiedTaskAgent = () => "codex";
  context.terminalSpecifiedTaskMode = () => "fixed";
  context.terminalSpecifiedTaskSessionAction = () => "new";
  context.setTerminalSpecifiedTaskStatus = (msg, tone) => statusCalls.push([tone, msg]);

  await context.submitTerminalSpecifiedTask();
  assert.equal(dialogOpen, true);
  assert.equal(launchCalled, false);
  assert.equal(statusCalls.some(([tone, msg]) => tone === "warn" && msg.includes("至少需要 2 个终端")), true);
});

test("self-assembled launch honors custom createGroupName and enforces 32-char limit", async () => {
  const calls = [];
  const sessions = [
    { id: "c-1", name: "app_1", path: "project" },
    { id: "c-2", name: "app_2", path: "project" },
  ];
  let next = 0;
  const context = loadSpecifiedTask({
    setTimeout,
    state: { activeSessionId: "source", currentPath: "project", sessions: [] },
    elements: {
      "terminal-specified-task-join-group": { checked: false },
      "terminal-specified-task-new-group": { checked: true },
      "terminal-specified-task-new-group-name": { value: "  " + "群".repeat(40) + "  " },
    },
    async createSession() {
      return sessions[next++];
    },
    async renameTerminalForTool(sessionId, name) {
      return { id: sessionId, name, path: "project" };
    },
    async requestJson(url, options) {
      calls.push(JSON.parse(options.body));
      return { ok: true };
    },
    async loadSessions() {},
    async sendTerminalAutoTypedInput() {
      return true;
    },
  });

  assert.equal(context.terminalSpecifiedTaskCreateGroupName(), "群".repeat(32));

  const result = await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex '主任务'",
    memberRunCommand: "codex",
    terminalName: "webClx",
    createGroup: true,
    createGroupCount: 2,
    createGroupName: "  重构突击队  ",
    createGroupTemplateName: "一管理一执行",
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].group_name, "重构突击队");
  assert.equal(result.groupName, "重构突击队");
});

test("self-assembled launch keeps each member auto index instead of reusing the first terminal name", async () => {
  const renameCalls = [];
  const sessions = [
    { id: "s-11", name: "tdxRs_11", path: "tdxRs" },
    { id: "s-12", name: "tdxRs_12", path: "tdxRs" },
  ];
  const activeSessions = new Map(sessions.map((session) => [session.id, { ...session }]));
  const firstAutoIndex = (name) => {
    const match = /[_#](\d+)(?=$|[\s_])/.exec(String(name || ""));
    return match ? Number(match[1]) : null;
  };
  let next = 0;
  const context = loadSpecifiedTask({
    setTimeout,
    state: { activeSessionId: "source", currentPath: "tdxRs", sessions: [] },
    async createSession() {
      return sessions[next++];
    },
    async renameTerminalForTool(sessionId, name) {
      const candidateIndex = firstAutoIndex(name);
      const target = activeSessions.get(sessionId);
      for (const [otherId, other] of activeSessions.entries()) {
        if (otherId === sessionId || other.path !== target.path) {
          continue;
        }
        if (candidateIndex !== null && firstAutoIndex(other.name) === candidateIndex) {
          throw new Error(`修改会话名称失败：名称 \`${name}\` 的自动编号已被 \`${other.name}\` 占用，请使用其他编号。`);
        }
      }
      const updated = { ...target, name };
      activeSessions.set(sessionId, updated);
      renameCalls.push(["rename", sessionId, name]);
      return updated;
    },
    async requestJson() {
      return { ok: true };
    },
    async loadSessions() {},
    async sendTerminalAutoTypedInput() {
      return true;
    },
  });

  await context.launchTerminalSpecifiedPreset("tdxRs", {
    runCommand: "codex '主任务'",
    memberRunCommand: "codex",
    terminalName: "tdxRs_11_针对「tdxRs_19_慷慨度」的复核",
    terminalNameSuffix: "针对「tdxRs_19_慷慨度」的复核",
    createGroup: true,
    createGroupCount: 2,
  });

  assert.deepEqual(renameCalls, [
    ["rename", "s-11", "tdxRs_11_针对「tdxRs_19_慷慨度」的复核_管理者_1"],
    ["rename", "s-12", "tdxRs_12_针对「tdxRs_19_慷慨度」的复核_执行者_2"],
  ]);

  next = 0;
  renameCalls.length = 0;
  activeSessions.set("s-11", { ...sessions[0] });
  activeSessions.set("s-12", { ...sessions[1] });

  await context.launchTerminalSpecifiedPreset("tdxRs", {
    runCommand: "codex '主任务'",
    memberRunCommand: "codex",
    createGroup: true,
    createGroupCount: 2,
  });

  assert.deepEqual(renameCalls, [
    ["rename", "s-11", "tdxRs_11_管理者_1"],
    ["rename", "s-12", "tdxRs_12_执行者_2"],
  ]);
});
