import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const stylesTerminalCss = readFileSync(new URL("../static/styles-terminal.css", import.meta.url), "utf8");
const mobileKeysSource = readFileSync(
  new URL("../static/terminal-mobile-keys.js", import.meta.url),
  "utf8",
);
const designatePresetSource = readFileSync(
  new URL("../static/terminal-designate-preset.js", import.meta.url),
  "utf8",
);
const specifiedTaskSource = readFileSync(
  new URL("../static/terminal-specified-task.js", import.meta.url),
  "utf8",
);

function makeElement(initial = {}) {
  const listeners = new Map();
  const children = [];
  const el = {
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    textContent: "",
    title: "",
    dataset: {},
    options: children,
    classList: {
      toggle() {},
      add() {},
      remove() {},
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    replaceChildren(...nodes) {
      children.length = 0;
      children.push(...nodes);
    },
    append(...nodes) {
      children.push(...nodes);
    },
    showModal() {
      this.open = true;
    },
    close() {
      this.open = false;
    },
    focus() {},
    ...initial,
  };
  return el;
}

function loadDesignatePreset(overrides = {}) {
  const context = {
    state: {
      activeSessionId: "s1",
      currentPath: "/repo/demo",
      sessions: [],
    },
    sessionPath: (session) => session?.path || "",
    updateStatus: () => {},
    openTerminalSpecifiedTaskDialog: async () => {},
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(designatePresetSource, context);
  return context;
}

function loadSpecifiedTask(overrides = {}) {
  const elements = new Map(Object.entries(overrides.elements || {}));
  const form = elements.get("terminal-specified-task-form");
  const context = {
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: (selector) => {
        if (selector.includes('input[name="terminal-specified-task-session-action"]')) {
          return ["group_review", "review", "new", "resume", "fork", "ask"]
            .map((value) => form?.querySelector?.(
              `input[name="terminal-specified-task-session-action"][value="${value}"]`,
            ))
            .find((radio) => radio?.checked) || null;
        }
        if (selector.includes('input[name="terminal-specified-task-mode"]')) {
          return ["fixed", "terminal", "exec", "consult"]
            .map((value) => form?.querySelector?.(
              `input[name="terminal-specified-task-mode"][value="${value}"]`,
            ))
            .find((radio) => radio?.checked) || null;
        }
        return null;
      },
      querySelectorAll: () => [],
      createElement: () => makeElement(),
    },
    state: { activeSessionId: "s1", currentPath: "project", sessions: [] },
    sessionPath: (session) => session?.path || "",
    sessionDisplayPath: (session) => session?.display_path || session?.path || "",
    terminalMessageGroups: (sessions) => {
      const grouped = sessions.filter((session) => session.group_token === "group-1");
      return grouped.length
        ? [{ token: "group-1", name: "提审组", color: "#ff5500", members: grouped }]
        : [];
    },
    terminalMessageGroupLabel: (group) => group.name || "GROUP",
    terminalMessageGroupMemberIds: (group) => group.members.map((member) => member.id),
    refreshTerminalSpecifiedTaskWorkspaceHistory: async () => {},
    renderTerminalSpecifiedTaskWorkspaceChoices: () => {},
    renderTerminalSpecifiedTaskFavoriteChoices: () => {},
    loadTerminalAccounts: async () => [],
    refreshTerminalSpecifiedTaskNamingPreview: async () => {},
    setTimeout,
    ...overrides,
  };
  vm.createContext(context);
  vm.runInContext(specifiedTaskSource, context);
  return context;
}

test("terminal menu exposes 新开复核 in both select and menu and bumps script cache keys", () => {
  assert.match(
    terminalHtml,
    /id="terminal-project-command-select"[\s\S]*?<option value="open_review_session">新开复核<\/option>/,
  );
  assert.match(
    terminalHtml,
    /id="terminal-project-command-menu"[\s\S]*?data-project-action="open_review_session"[^>]*>新开复核<\/button>/,
  );
  assert.match(terminalHtml, /styles-terminal\.css\?v=20261208-self-group-name-pair/);
  assert.match(terminalHtml, /i18n-en\.js\?v=20261208-self-group-name-pair/);
  assert.match(terminalHtml, /specified-preset-actions\.js\?v=20261208-self-group-name-pair/);
  assert.match(terminalHtml, /terminal-specified-task\.js\?v=20261208-self-group-name-pair/);
  assert.match(terminalHtml, /terminal-mobile-keys\.js\?v=20261206-review-session/);
  assert.match(terminalHtml, /terminal-designate-preset\.js\?v=20261207-group-review-layout/);
  assert.match(
    mobileKeysSource,
    /action === "open_review_session"[\s\S]*?openTerminalNewReviewDialog\(\)/,
  );
  assert.match(
    terminalHtml,
    /name="terminal-specified-task-session-action" value="review"[\s\S]*?<span>复核<\/span>/,
  );
  assert.match(
    terminalHtml,
    /name="terminal-specified-task-session-action" value="group_review"[\s\S]*?<span>组群复核<\/span>/,
  );
  assert.match(
    indexHtml,
    /name="terminal-specified-task-session-action" value="group_review"[\s\S]*?<span>组群复核<\/span>/,
  );
  assert.match(
    stylesTerminalCss,
    /\.terminal-specified-task-session-actions\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*nowrap;/,
  );
  assert.match(
    stylesTerminalCss,
    /\.terminal-specified-task-session-actions label > span\s*\{[^}]*white-space:\s*nowrap;/,
  );
});

test("buildTerminalReviewPrompt includes source terminal name, id, and send-back instruction", () => {
  const context = loadDesignatePreset();
  const prompt = context.buildTerminalReviewPrompt("webClx_33__demo", "s21738");
  assert.match(prompt, /终端「webClx_33__demo」/);
  assert.match(prompt, /s21738/);
  assert.match(prompt, /复核完成后/);
  assert.match(prompt, /webclx-terminal-message/);
  assert.match(prompt, /发回终端「webClx_33__demo」（s21738）/);
});

test("openTerminalNewReviewDialog extracts terminal name and reuses new dialog with optional group defaults", async () => {
  const captured = [];
  const groupedContext = loadDesignatePreset({
    state: {
      activeSessionId: "s1",
      currentPath: "/repo/a",
      sessions: [
        { id: "s1", name: "webClx_33__开发端", path: "/repo/a", group_token: "group-1" },
      ],
    },
    async openTerminalSpecifiedTaskDialog(trigger, options) {
      captured.push({ trigger, options });
    },
  });
  await groupedContext.openTerminalNewReviewDialog({ id: "menu-btn" });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].options.sessionAction, "review");
  assert.equal(captured[0].options.mode, "fixed");
  assert.equal(captured[0].options.temporary, false);
  assert.equal(captured[0].options.title, "新开复核");
  assert.equal(captured[0].options.sourceTerminalName, "webClx_33__开发端");
  assert.equal(captured[0].options.terminalNameSuffix, "");
  assert.equal(captured[0].options.defaultGroupToken, "group-1");
  assert.equal(captured[0].options.defaultGroupRole, "reviewer");
  assert.match(captured[0].options.initialTask, /webClx_33__开发端/);
  assert.match(captured[0].options.initialTask, /复核完成后/);

  const ungroupedContext = loadDesignatePreset({
    state: {
      activeSessionId: "s2",
      currentPath: "/repo/b",
      sessions: [
        { id: "s2", name: "webClx_34__独立端", path: "/repo/b", group_token: "" },
      ],
    },
    async openTerminalSpecifiedTaskDialog(trigger, options) {
      captured.push({ trigger, options });
    },
  });
  await ungroupedContext.openTerminalNewReviewDialog(null);
  assert.equal(captured.length, 2);
  assert.equal(captured[1].options.defaultGroupToken, "pair:s2");
  assert.equal(captured[1].options.defaultGroupRole, "reviewer");
  assert.match(captured[1].options.initialTask, /webClx_34__独立端/);
});

test("openTerminalSpecifiedTaskDialog prefills review prompt and optional group defaults without forcing join", async () => {
  const radios = {
    'input[name="terminal-specified-task-mode"][value="fixed"]': makeElement({ checked: false }),
    'input[name="terminal-specified-task-preset-scope"][value="global"]': makeElement({ checked: false }),
    'input[name="terminal-specified-task-session-action"][value="new"]': makeElement({ checked: false, value: "new" }),
    'input[name="terminal-specified-task-session-action"][value="review"]': makeElement({ checked: true, value: "review" }),
  };
  const form = makeElement({
    querySelector: (selector) => radios[selector] || null,
  });
  const elements = {
    "terminal-specified-task-dialog": makeElement(),
    "terminal-specified-task-form": form,
    "terminal-specified-task-title": makeElement(),
    "terminal-specified-task-text": makeElement(),
    "terminal-specified-task-terminal-name": makeElement(),
    "terminal-specified-task-terminal-name-suffix": makeElement(),
    "terminal-specified-task-join-group": makeElement({ checked: true }),
    "terminal-specified-task-group": makeElement(),
    "terminal-specified-task-group-role": makeElement({
      options: [
        { value: "executor" },
        { value: "super_admin" },
        { value: "manager" },
        { value: "reviewer" },
      ],
      value: "executor",
    }),
    "terminal-specified-task-new-group": makeElement({ checked: true }),
    "terminal-specified-task-new-group-count": makeElement(),
    "terminal-specified-task-import-title": makeElement(),
    "terminal-specified-task-auto-compact": makeElement(),
  };
  const context = loadSpecifiedTask({
    elements,
    state: {
      activeSessionId: "s2",
      currentPath: "/repo/b",
      sessions: [{ id: "s2", name: "webClx_34__独立端", path: "/repo/b", group_token: "" }],
    },
  });
  await context.openTerminalSpecifiedTaskDialog(null, {
    agent: "codex",
    mode: "fixed",
    resetPreset: true,
    resetTask: true,
    sessionAction: "review",
    temporary: false,
    title: "新开复核",
    sourceTerminalName: "webClx_34__独立端",
    terminalNameSuffix: "",
    initialTask: "复核提示词：完成后发回终端「webClx_34__独立端」",
    defaultGroupToken: "pair:s2",
    defaultGroupRole: "reviewer",
  });

  assert.equal(elements["terminal-specified-task-title"].textContent, "新开复核");
  assert.equal(
    elements["terminal-specified-task-text"].value,
    "复核提示词：完成后发回终端「webClx_34__独立端」",
  );
  assert.equal(elements["terminal-specified-task-terminal-name"].value, "webClx_34__独立端");
  assert.equal(
    elements["terminal-specified-task-terminal-name-suffix"].value,
    "针对「webClx_34__独立端」的复核",
  );
  assert.equal(context.terminalSpecifiedTaskSessionAction(), "new");
  assert.equal(context.terminalSpecifiedTaskReviewSelected(), true);
  assert.equal(
    context.terminalSpecifiedTaskReviewNameSuffix("webClx_34__独立端", ""),
    "针对「webClx_34__独立端」的复核",
  );
  assert.equal(elements["terminal-specified-task-join-group"].checked, false);
  assert.equal(elements["terminal-specified-task-new-group"].checked, false);
  assert.equal(elements["terminal-specified-task-group"].disabled, true);
  assert.equal(elements["terminal-specified-task-group"].value, "pair:s2");
  assert.equal(elements["terminal-specified-task-group-role"].value, "reviewer");
  assert.equal(
    elements["terminal-specified-task-group"].options.some(
      (opt) => opt.value === "pair:s2" && opt.textContent.includes("与当前终端组群"),
    ),
    true,
  );
});

test("launchTerminalSpecifiedPreset supports optional pair:<sessionId> grouping with reviewer role", async () => {
  const calls = [];
  const existing = [{ id: "s2", name: "webClx_34__独立端", path: "project", group_token: "" }];
  const created = { id: "created", name: "created", path: "project" };
  const context = loadSpecifiedTask({
    state: { activeSessionId: "s2", currentPath: "project", sessions: existing },
    async createSession() {
      return created;
    },
    async renameTerminalForTool(sessionId, name) {
      return { ...created, id: sessionId, name };
    },
    async requestJson(url, options) {
      calls.push([url, JSON.parse(options.body)]);
      return { ok: true };
    },
    async loadSessions() {},
    selectSession() {},
    async waitForTerminalToolSessionReady() {},
    async sendTerminalAutoTypedInput() {
      return true;
    },
  });

  await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex",
    groupId: "pair:s2",
    groupRole: "reviewer",
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "/api/terminal/sessions/created/group");
  assert.deepEqual(calls[0][1], {
    member_ids: ["s2", "created"],
    group_roles: [
      { session_id: "s2", role: "executor" },
      { session_id: "created", role: "reviewer" },
    ],
  });
});

test("group_review selects self-group instead of join-group when neither terminal is in a group", () => {
  const radios = {
    'input[name="terminal-specified-task-mode"][value="fixed"]': makeElement({ checked: true, value: "fixed" }),
    'input[name="terminal-specified-task-session-action"][value="new"]': makeElement({ checked: false, value: "new" }),
    'input[name="terminal-specified-task-session-action"][value="review"]': makeElement({ checked: false, value: "review" }),
    'input[name="terminal-specified-task-session-action"][value="group_review"]': makeElement({ checked: true, value: "group_review" }),
  };
  const form = makeElement({
    querySelector: (selector) => radios[selector] || null,
    querySelectorAll: () => [],
  });
  const elements = {
    "terminal-specified-task-form": form,
    "terminal-specified-task-text": makeElement(),
    "terminal-specified-task-terminal-name": makeElement({ value: "webClx_34__独立端" }),
    "terminal-specified-task-terminal-name-suffix": makeElement(),
    "terminal-specified-task-terminal-name-preview": makeElement(),
    "terminal-specified-task-join-group": makeElement({ checked: true }),
    "terminal-specified-task-group": makeElement(),
    "terminal-specified-task-group-role": makeElement({
      options: [{ value: "executor" }, { value: "reviewer" }],
      value: "executor",
    }),
    "terminal-specified-task-new-group-field": makeElement({ hidden: false }),
    "terminal-specified-task-new-group": makeElement({ checked: false }),
    "terminal-specified-task-new-group-count": makeElement({ value: "4" }),
    "terminal-specified-task-new-group-summary": makeElement({ hidden: true }),
    "terminal-specified-task-new-group-config": makeElement({ hidden: true }),
    "terminal-specified-task-new-group-name": makeElement({ value: "", disabled: true }),
    "terminal-specified-task-new-group-pair-hint": makeElement({ hidden: true }),
    "terminal-specified-task-new-group-template-row": makeElement({ hidden: false }),
    "terminal-specified-task-new-group-roles-row": makeElement({ hidden: false }),
    "terminal-specified-task-role-manager": makeElement({ value: "1" }),
    "terminal-specified-task-role-executor": makeElement({ value: "1" }),
    "terminal-specified-task-import-title": makeElement(),
  };
  const context = loadSpecifiedTask({
    elements,
    state: {
      activeSessionId: "s2",
      currentPath: "/repo/b",
      sessions: [{ id: "s2", name: "webClx_34__独立端", path: "/repo/b", group_token: "" }],
    },
  });

  context.terminalSpecifiedTaskSyncReviewSelection();
  context.syncTerminalSpecifiedTaskForm();

  assert.equal(context.terminalSpecifiedTaskSessionAction(), "new");
  assert.equal(context.terminalSpecifiedTaskReviewSelected(), true);
  assert.equal(context.terminalSpecifiedTaskGroupReviewSelected(), true);
  assert.equal(context.terminalSpecifiedTaskIsPairedGroupReviewSelfGroup(), true);
  assert.equal(elements["terminal-specified-task-join-group"].checked, false);
  assert.equal(elements["terminal-specified-task-group"].disabled, true);
  assert.equal(elements["terminal-specified-task-new-group"].checked, true);
  assert.equal(elements["terminal-specified-task-new-group"].disabled, false);
  assert.equal(elements["terminal-specified-task-new-group-count"].value, "2");
  assert.equal(elements["terminal-specified-task-new-group-count"].disabled, false);
  assert.equal(elements["terminal-specified-task-new-group-config"].hidden, false);
  assert.equal(elements["terminal-specified-task-new-group-name"].disabled, false);
  assert.equal(elements["terminal-specified-task-new-group-pair-hint"].hidden, false);
  assert.match(elements["terminal-specified-task-new-group-pair-hint"].textContent, /webClx_34__独立端/);
  assert.equal(elements["terminal-specified-task-new-group-template-row"].hidden, true);
  assert.equal(elements["terminal-specified-task-new-group-roles-row"].hidden, true);
  assert.equal(elements["terminal-specified-task-group-role"].value, "reviewer");
  assert.equal(context.terminalSpecifiedTaskCreateGroupCount(), 2);
  assert.equal(
    elements["terminal-specified-task-terminal-name-suffix"].value,
    "针对「webClx_34__独立端」的复核",
  );
  assert.match(elements["terminal-specified-task-text"].value, /webClx_34__独立端/);

  // 调整数量与自定义群组名
  elements["terminal-specified-task-new-group-count"].value = "3";
  elements["terminal-specified-task-new-group-name"].value = "  支付复核组  ";
  context.renderTerminalSpecifiedTaskNewGroupPairHint();
  context.renderTerminalSpecifiedTaskNewGroupSummary();
  assert.equal(context.terminalSpecifiedTaskCreateGroupCount(), 3);
  assert.equal(context.terminalSpecifiedTaskCreateGroupName(), "支付复核组");
  assert.match(elements["terminal-specified-task-new-group-summary"].textContent, /群组「支付复核组」/);
  assert.match(elements["terminal-specified-task-new-group-pair-hint"].textContent, /新开 2 个复核者/);

  // 切回普通复核时取消自动勾选的自组群并收起配置，但保留复核提示词与后缀
  radios['input[name="terminal-specified-task-session-action"][value="group_review"]'].checked = false;
  radios['input[name="terminal-specified-task-session-action"][value="review"]'].checked = true;
  context.terminalSpecifiedTaskSyncReviewSelection();
  context.syncTerminalSpecifiedTaskForm();

  assert.equal(elements["terminal-specified-task-join-group"].checked, false);
  assert.equal(elements["terminal-specified-task-new-group"].checked, false);
  assert.equal(elements["terminal-specified-task-new-group-config"].hidden, true);
  assert.equal(elements["terminal-specified-task-group"].disabled, true);
  assert.match(elements["terminal-specified-task-text"].value, /webClx_34__独立端/);

  // 切回新会话时清除未改动的自动复核提示词
  radios['input[name="terminal-specified-task-session-action"][value="review"]'].checked = false;
  radios['input[name="terminal-specified-task-session-action"][value="new"]'].checked = true;
  context.terminalSpecifiedTaskSyncReviewSelection();
  assert.equal(elements["terminal-specified-task-text"].value, "");
});

test("group_review joins the reviewed terminal's own group even when other groups exist", () => {
  const radios = {
    'input[name="terminal-specified-task-mode"][value="fixed"]': makeElement({ checked: true, value: "fixed" }),
    'input[name="terminal-specified-task-session-action"][value="group_review"]': makeElement({ checked: true, value: "group_review" }),
  };
  const form = makeElement({
    querySelector: (selector) => radios[selector] || null,
    querySelectorAll: () => [],
  });
  const elements = {
    "terminal-specified-task-form": form,
    "terminal-specified-task-text": makeElement(),
    "terminal-specified-task-terminal-name": makeElement({ value: "webClx_40__二组执行" }),
    "terminal-specified-task-terminal-name-suffix": makeElement(),
    "terminal-specified-task-join-group": makeElement({ checked: false }),
    "terminal-specified-task-group": makeElement({ value: "group-1" }),
    "terminal-specified-task-group-role": makeElement({
      options: [{ value: "executor" }, { value: "reviewer" }],
      value: "executor",
    }),
    "terminal-specified-task-new-group": makeElement({ checked: true }),
    "terminal-specified-task-new-group-config": makeElement({ hidden: false }),
    "terminal-specified-task-import-title": makeElement(),
  };
  const sessions = [
    { id: "s1", name: "webClx_1__一组", group_token: "group-1" },
    { id: "s4", name: "webClx_40__二组执行", group_token: "group-2" },
  ];
  const context = loadSpecifiedTask({
    elements,
    state: {
      activeSessionId: "s4",
      currentPath: "/repo/a",
      sessions,
    },
    terminalMessageGroups: (list) => [
      { token: "group-1", name: "一组", color: "#111111", members: list.filter((s) => s.group_token === "group-1") },
      { token: "group-2", name: "二组", color: "#222222", members: list.filter((s) => s.group_token === "group-2") },
    ],
  });

  context.terminalSpecifiedTaskSyncReviewSelection();
  context.syncTerminalSpecifiedTaskForm();

  assert.equal(elements["terminal-specified-task-join-group"].checked, true);
  assert.equal(elements["terminal-specified-task-new-group"].checked, false);
  assert.equal(elements["terminal-specified-task-new-group-config"].hidden, true);
  assert.equal(elements["terminal-specified-task-group"].value, "group-2");
  assert.equal(elements["terminal-specified-task-group"].disabled, false);
  assert.equal(elements["terminal-specified-task-group-role"].value, "reviewer");
});

test("group_review treats stale singleton group_token as ungrouped and selects self-group", () => {
  const radios = {
    'input[name="terminal-specified-task-mode"][value="fixed"]': makeElement({ checked: true, value: "fixed" }),
    'input[name="terminal-specified-task-session-action"][value="group_review"]': makeElement({ checked: true, value: "group_review" }),
  };
  const form = makeElement({
    querySelector: (selector) => radios[selector] || null,
    querySelectorAll: () => [],
  });
  const elements = {
    "terminal-specified-task-form": form,
    "terminal-specified-task-text": makeElement(),
    "terminal-specified-task-terminal-name": makeElement({ value: "webClx_41__孤立端" }),
    "terminal-specified-task-terminal-name-suffix": makeElement(),
    "terminal-specified-task-join-group": makeElement({ checked: false }),
    "terminal-specified-task-group": makeElement(),
    "terminal-specified-task-group-role": makeElement({
      options: [{ value: "executor" }, { value: "reviewer" }],
      value: "executor",
    }),
    "terminal-specified-task-new-group": makeElement({ checked: false }),
    "terminal-specified-task-new-group-count": makeElement({ value: "2" }),
    "terminal-specified-task-new-group-config": makeElement({ hidden: true }),
    "terminal-specified-task-import-title": makeElement(),
  };
  const context = loadSpecifiedTask({
    elements,
    state: {
      activeSessionId: "s-stale",
      currentPath: "/repo/a",
      sessions: [{ id: "s-stale", name: "webClx_41__孤立端", group_token: "stale-group" }],
    },
    terminalMessageGroups: () => [],
  });

  context.terminalSpecifiedTaskSyncReviewSelection();
  context.syncTerminalSpecifiedTaskForm();

  assert.equal(elements["terminal-specified-task-join-group"].checked, false);
  assert.equal(elements["terminal-specified-task-new-group"].checked, true);
  assert.equal(elements["terminal-specified-task-new-group-config"].hidden, false);
});

test("launchTerminalSpecifiedPreset paired self-group creates reviewer(s), honors custom group_name, and protects partner on failure", async () => {
  const calls = [];
  const existing = [{ id: "s2", name: "webClx_34__独立端", path: "project", group_token: "" }];
  let next = 0;
  const createdPool = [
    { id: "rev-1", name: "webClx_35", path: "project" },
    { id: "rev-2", name: "webClx_36", path: "project" },
  ];
  const context = loadSpecifiedTask({
    state: { activeSessionId: "s2", currentPath: "project", sessions: [...existing] },
    async createSession() {
      const created = createdPool[next++];
      calls.push(["create", created.id]);
      return created;
    },
    async renameTerminalForTool(sessionId, name) {
      calls.push(["rename", sessionId, name]);
      return { id: sessionId, name, path: "project" };
    },
    async requestJson(url, options) {
      calls.push(["request", options.method, url, options.body ? JSON.parse(options.body) : null]);
      return { ok: true };
    },
    async loadSessions(options) {
      calls.push(["reload", options]);
    },
    selectSession(sessionId, options) {
      calls.push(["select", sessionId, options]);
    },
    async sendTerminalAutoTypedInput(command, options) {
      calls.push(["send", options.sessionId, command]);
      return true;
    },
  });

  const singleResult = await context.launchTerminalSpecifiedPreset("project", {
    runCommand: "codex '复核提示词'",
    memberRunCommand: "codex '复核提示词'",
    terminalNameSuffix: "针对「webClx_34__独立端」的复核",
    createGroup: true,
    createGroupCount: 2,
    createGroupPairSessionId: "s2",
    createGroupName: "  支付复核组  ",
    groupRole: "reviewer",
  });

  assert.deepEqual(
    calls.filter((c) => c[0] === "create"),
    [["create", "rev-1"]],
    "total group size 2 with existing partner should create only 1 new reviewer",
  );
  assert.deepEqual(
    calls.filter((c) => c[0] === "rename"),
    [["rename", "rev-1", "webClx_35_针对「webClx_34__独立端」的复核"]],
  );
  assert.deepEqual(calls.find((c) => c[0] === "request"), [
    "request",
    "PUT",
    "/api/terminal/sessions/rev-1/group",
    {
      member_ids: ["s2", "rev-1"],
      group_name: "支付复核组",
      group_roles: [
        { session_id: "s2", role: "executor" },
        { session_id: "rev-1", role: "reviewer" },
      ],
    },
  ]);
  assert.deepEqual(calls.filter((c) => c[0] === "send"), [
    ["send", "rev-1", "codex '复核提示词'"],
  ]);
  assert.equal(singleResult.id, "rev-1");
  assert.equal(singleResult.groupName, "支付复核组");
  assert.equal(singleResult.groupSessions.length, 2);

  // 3-member paired self-group creates 2 reviewers and sends review command to both; failure never deletes partner s2
  const failCalls = [];
  let failNext = 0;
  const failContext = loadSpecifiedTask({
    state: { activeSessionId: "s2", currentPath: "project", sessions: [...existing] },
    async createSession() {
      const created = { id: `rev-fail-${++failNext}`, name: `webClx_4${failNext}`, path: "project" };
      failCalls.push(["create", created.id]);
      return created;
    },
    async renameTerminalForTool(sessionId, name) {
      failCalls.push(["rename", sessionId, name]);
      return { id: sessionId, name, path: "project" };
    },
    async requestJson(url, options) {
      failCalls.push(["request", options.method, url]);
      if (url.endsWith("/group")) {
        throw new Error("group failed");
      }
      return { ok: true };
    },
    async loadSessions() {},
  });

  await assert.rejects(
    failContext.launchTerminalSpecifiedPreset("project", {
      runCommand: "codex '复核提示词'",
      terminalNameSuffix: "针对「webClx_34__独立端」的复核",
      createGroup: true,
      createGroupCount: 3,
      createGroupPairSessionId: "s2",
    }),
    /已清理 2 个新终端/,
  );
  assert.deepEqual(
    failCalls.filter((c) => c[0] === "request" && c[1] === "DELETE").map((c) => c[2]),
    ["/api/terminal/sessions/rev-fail-2", "/api/terminal/sessions/rev-fail-1"],
    "cleanup must delete only newly created reviewers and never partner s2",
  );
});

test("submitTerminalSpecifiedTask forwards paired group_review self-group and custom group name", async () => {
  const captured = [];
  const radios = {
    'input[name="terminal-specified-task-mode"][value="fixed"]': makeElement({ checked: true, value: "fixed" }),
    'input[name="terminal-specified-task-session-action"][value="group_review"]': makeElement({ checked: true, value: "group_review" }),
  };
  const form = makeElement({
    querySelector: (selector) => radios[selector] || null,
    querySelectorAll: () => [],
  });
  const elements = {
    "terminal-specified-task-dialog": makeElement({ open: true }),
    "terminal-specified-task-form": form,
    "terminal-specified-task-preset": makeElement({
      value: "preset-1",
      dataset: { activeId: "preset-1" },
      selectedOptions: [{ textContent: "Codex主号", dataset: { kind: "api" } }],
    }),
    "terminal-specified-task-text": makeElement({ value: "复核实现" }),
    "terminal-specified-task-terminal-name": makeElement({ value: "webClx_34__独立端" }),
    "terminal-specified-task-terminal-name-suffix": makeElement({ value: "针对「webClx_34__独立端」的复核" }),
    "terminal-specified-task-join-group": makeElement({ checked: false }),
    "terminal-specified-task-new-group": makeElement({ checked: true }),
    "terminal-specified-task-new-group-count": makeElement({ value: "2" }),
    "terminal-specified-task-new-group-name": makeElement({ value: "支付复核组" }),
    "terminal-specified-task-role-manager": makeElement({ value: "1" }),
    "terminal-specified-task-role-executor": makeElement({ value: "3" }),
    "terminal-specified-task-auto-compact": makeElement({ checked: true }),
  };
  const context = loadSpecifiedTask({
    elements,
    state: {
      activeSessionId: "s2",
      currentPath: "project",
      sessions: [{ id: "s2", name: "webClx_34__独立端", path: "project", group_token: "" }],
    },
    terminalMessageGroups: () => [],
    executeSpecifiedPreset: async (opts) => {
      captured.push(opts);
      return {
        applied: { deferred: false },
        launchResult: {
          id: "rev-1",
          name: "webClx_35_针对「webClx_34__独立端」的复核",
          path: "project",
          groupName: "支付复核组",
          groupSessions: [{ id: "s2" }, { id: "rev-1" }],
        },
      };
    },
    updateStatus() {},
    recordTerminalInputHistory: async () => true,
    recordTerminalWorkspaceHistory: async () => true,
  });
  context.terminalSpecifiedTaskAgent = () => "codex";
  context.terminalSpecifiedTaskTemporary = () => false;

  await context.submitTerminalSpecifiedTask();

  assert.equal(captured.length, 1);
  assert.equal(captured[0].createGroup, true);
  assert.equal(captured[0].createGroupCount, 2);
  assert.equal(captured[0].createGroupName, "支付复核组");
  assert.equal(captured[0].createGroupPairSessionId, "s2");
  assert.deepEqual(JSON.parse(JSON.stringify(captured[0].createGroupRoles)), []);
  assert.equal(captured[0].groupId, "");
  assert.equal(captured[0].groupRole, "reviewer");
});
