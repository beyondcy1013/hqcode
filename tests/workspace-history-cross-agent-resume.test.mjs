import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const workspaceHistorySource = readFileSync(new URL("../static/app-workspace-history.js", import.meta.url), "utf8");
const experienceSaveSource = readFileSync(new URL("../static/terminal-experience-save.js", import.meta.url), "utf8");
const designatePresetSource = readFileSync(new URL("../static/terminal-designate-preset.js", import.meta.url), "utf8");
const specifiedTaskSource = readFileSync(new URL("../static/terminal-specified-task.js", import.meta.url), "utf8");
const stylesCss = readFileSync(new URL("../static/styles-terminal.css", import.meta.url), "utf8");

function makeClassList(initial = []) {
  const classes = new Set(initial);
  return {
    add: (...names) => names.forEach((name) => classes.add(name)),
    remove: (...names) => names.forEach((name) => classes.delete(name)),
    toggle: (name, force) => {
      if (force === undefined) {
        if (classes.has(name)) {
          classes.delete(name);
          return false;
        }
        classes.add(name);
        return true;
      }
      if (force) {
        classes.add(name);
        return true;
      }
      classes.delete(name);
      return false;
    },
    has: (name) => classes.has(name),
    contains: (name) => classes.has(name),
    toArray: () => [...classes],
  };
}

function makeElement(tag = "div", attrs = {}) {
  const { checked: initialChecked, className: initialClassName, ...restAttrs } = attrs;
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    parentNode: null,
    dataset: {},
    style: {},
    hidden: false,
    disabled: false,
    _checked: Boolean(initialChecked),
    get checked() {
      return this._checked;
    },
    set checked(val) {
      const next = Boolean(val);
      this._checked = next;
      if (next && this.type === "radio" && this.name) {
        let root = this;
        while (root.parentNode) root = root.parentNode;
        const siblings = root.querySelectorAll?.(`input[name="${this.name}"]`) || [];
        siblings.forEach((sib) => {
          if (sib !== this) sib._checked = false;
        });
      }
    },
    required: false,
    value: "",
    title: "",
    _textContent: "",
    classList: makeClassList(String(initialClassName || "").split(/\s+/).filter(Boolean)),
    listeners: new Map(),
    set className(val) {
      this._className = String(val || "");
      this.classList = makeClassList(this._className.split(/\s+/).filter(Boolean));
    },
    get className() {
      return this.classList.toArray().join(" ");
    },
    set textContent(val) {
      this._textContent = String(val ?? "");
      if (this._textContent === "") {
        this.children = [];
      }
    },
    get textContent() {
      return this._textContent;
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      nodes.forEach((node) => this.appendChild(node));
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    focus() {},
    insertBefore(newNode, referenceNode) {
      newNode.parentNode = this;
      const idx = referenceNode ? this.children.indexOf(referenceNode) : -1;
      if (idx >= 0) {
        this.children.splice(idx, 0, newNode);
      } else {
        this.children.push(newNode);
      }
      return newNode;
    },
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.children.indexOf(this);
      return idx >= 0 ? this.parentNode.children[idx + 1] || null : null;
    },
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    },
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    },
    querySelectorAll(selector) {
      const results = [];
      const matches = (node) => {
        if (selector === "label") return node.tagName === "LABEL";
        if (selector === ".terminal-specified-task-agent-badge.is-original") {
          return node.classList?.contains("terminal-specified-task-agent-badge")
            && node.classList?.contains("is-original");
        }
        if (selector === ".terminal-specified-task-agent-modes") {
          return node.classList?.contains("terminal-specified-task-agent-modes");
        }
        if (selector === 'input[name="terminal-specified-task-agent"]') {
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-agent";
        }
        if (selector === 'input[name="terminal-specified-task-agent"]:checked') {
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-agent" && node.checked;
        }
        if (selector === 'input[name="terminal-specified-task-mode"]') {
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-mode";
        }
        if (selector === 'input[name="terminal-specified-task-mode"]:checked') {
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-mode" && node.checked;
        }
        if (selector.startsWith('input[name="terminal-specified-task-session-action"][value="')) {
          const val = selector.match(/\[value="([^"]+)"\]/)?.[1];
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-session-action" && node.value === val;
        }
        if (selector.startsWith('input[name="terminal-specified-task-mode"][value="')) {
          const val = selector.match(/\[value="([^"]+)"\]/)?.[1];
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-mode" && node.value === val;
        }
        if (selector === 'input[name="terminal-specified-task-session-action"]') {
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-session-action";
        }
        if (selector === 'input[name="terminal-specified-task-session-action"]:checked') {
          return node.tagName === "INPUT" && node.name === "terminal-specified-task-session-action" && node.checked;
        }
        return false;
      };
      const walk = (node) => {
        for (const child of node.children || []) {
          if (matches(child)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    },
    ...restAttrs,
  };
  return el;
}

test("workspaceHistoryRowsForPath preserves agy and other non-codex agentProgram values", () => {
  const createNode = () => makeElement("div");
  const state = {
    codexConversationRequestToken: 0,
    sessions: [
      {
        id: "term-agy-1",
        name: "webClx_10_agy",
        path: "/home/codes/tools/webClx",
        agent_session_id: "agy-active-uuid",
        agent_session_command: "agy --conversation=agy-active-uuid",
        input_history_entries: [],
      },
    ],
    terminalArchives: [],
    codexConversations: [
      {
        session_id: "agy-closed-uuid",
        cwd: "/home/codes/tools/webClx",
        title: "已关闭的 AGY 对话",
        file_path: "/home/root/.gemini/antigravity-cli/conversations/agy-closed-uuid.db",
        agent_program: "agy",
        updated_at: 2000,
        created_at: 1000,
      },
      {
        session_id: "agy-active-uuid",
        cwd: "/home/codes/tools/webClx",
        title: "活动 AGY 对话",
        file_path: "/home/root/.gemini/antigravity-cli/conversations/agy-active-uuid.db",
        updated_at: 3000,
        created_at: 1500,
      },
      {
        session_id: "devin-closed-id",
        cwd: "/home/codes/tools/webClx",
        title: "已关闭的 Devin 对话",
        file_path: "/home/root/.local/share/devin/cli/transcripts/devin-closed-id.json",
        updated_at: 1500,
        created_at: 900,
      },
      {
        session_id: "codex-closed-uuid",
        cwd: "/home/codes/tools/webClx",
        title: "已关闭的 Codex 对话",
        file_path: "/home/root/.codex/sessions/2026/11/rollout-codex.jsonl",
        agent_program: "codex",
        updated_at: 1200,
        created_at: 800,
      },
    ],
    workspaceDir: "/home/codes",
    workspaceHistory: [{ path: "/home/codes/tools/webClx", last_opened_at: 1 }],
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

  vm.runInContext(workspaceHistorySource, context);
  const rows = context.workspaceHistoryRowsForPath("/home/codes/tools/webClx");
  const byId = new Map(rows.map((row) => [row.sessionId, row]));

  assert.equal(byId.get("agy-closed-uuid")?.agentProgram, "agy");
  assert.equal(byId.get("agy-active-uuid")?.agentProgram, "agy");
  assert.equal(byId.get("devin-closed-id")?.agentProgram, "devin");
  assert.equal(byId.get("codex-closed-uuid")?.agentProgram, "codex");

  let dialogCall = null;
  context.openFreshTerminalSession = () => {};
  context.showToast = () => {};
  context.openTerminalNewSessionDialog = (trigger, cwd, opts) => {
    dialogCall = { trigger, cwd, opts };
  };
  context.openWorkspaceHistorySessionDialog(byId.get("agy-closed-uuid"), "/home/codes/tools/webClx", "resume", null);
  assert.equal(dialogCall?.opts?.agent, "agy");
  assert.equal(dialogCall?.opts?.sourceAgent, "agy");
  assert.equal(dialogCall?.opts?.sessionAction, "resume");
});

test("terminal lifecycle & recently closed preserve and infer agentProgram", () => {
  const storage = new Map();
  const context = vm.createContext({
    console,
    window: {
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
      },
    },
  });
  vm.runInContext(experienceSaveSource, context);

  const agyClosed = context.rememberRecentlyClosedTerminal({
    id: "term-agy-9",
    name: "webClx_9",
    path: "/home/codes/tools/webClx",
    resumeId: "11111111-1111-1111-1111-111111111111",
    command: "agy --conversation=11111111-1111-1111-1111-111111111111",
    openedAt: 1000,
    closedAt: 2000,
  });
  assert.equal(agyClosed.agentProgram, "agy");

  const claudeOpened = context.recordOpenedTerminalLifecycle({
    id: "term-claude-2",
    name: "webClx_2",
    path: "/home/codes/tools/webClx",
    command: "webclx run claude 'my-preset' -- claude --resume 22222222-2222-2222-2222-222222222222",
    created_at: 3000,
  });
  assert.equal(claudeOpened.agentProgram, "claude");
});

test("cross-agent resume unlocks agent selection, shows visual distinction, and sends copy_id_and_ask prompt to new agent", async () => {
  const dialog = makeElement("dialog", { id: "terminal-specified-task-dialog", open: false });
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };

  const form = makeElement("form", { id: "terminal-specified-task-form" });
  dialog.appendChild(form);

  const agentModesField = makeElement("fieldset", { className: "terminal-specified-task-modes terminal-specified-task-agent-modes" });
  const agentList = makeElement("div", { id: "terminal-specified-task-agent-list", className: "terminal-specified-task-agent-list" });
  agentModesField.appendChild(agentList);
  form.appendChild(agentModesField);

  const modeField = makeElement("fieldset", { id: "terminal-specified-task-mode-field" });
  const modeFixed = makeElement("input", { type: "radio", name: "terminal-specified-task-mode", value: "fixed", checked: true });
  modeField.appendChild(modeFixed);
  form.appendChild(modeField);

  const actionField = makeElement("fieldset", { className: "terminal-specified-task-session-actions" });
  const actionNew = makeElement("input", { type: "radio", name: "terminal-specified-task-session-action", value: "new", checked: true });
  const actionResume = makeElement("input", { type: "radio", name: "terminal-specified-task-session-action", value: "resume", checked: false });
  const actionFork = makeElement("input", { type: "radio", name: "terminal-specified-task-session-action", value: "fork", checked: false });
  actionField.append(actionNew, actionResume, actionFork);
  form.appendChild(actionField);

  const preset = makeElement("select", { id: "terminal-specified-task-preset", value: "preset-codex-1" });
  preset.selectedOptions = [{ value: "preset-codex-1", dataset: { kind: "api" }, title: "Codex API" }];
  const sessionIdField = makeElement("div", { id: "terminal-specified-task-session-id-field" });
  const sessionIdInput = makeElement("input", { id: "terminal-specified-task-session-id", value: "" });
  sessionIdField.appendChild(sessionIdInput);
  const agyContinueLabel = makeElement("label", { id: "terminal-specified-task-agy-continue-label" });
  const agyContinue = makeElement("input", { id: "terminal-specified-task-agy-continue", type: "checkbox", checked: false });
  const taskInput = makeElement("textarea", { id: "terminal-specified-task-text", value: "" });
  const taskLabel = makeElement("span", { id: "terminal-specified-task-text-label" });
  const runBtn = makeElement("button", { id: "terminal-specified-task-run" });
  const titleEl = makeElement("h2", { id: "terminal-specified-task-title" });
  const statusEl = makeElement("div", { id: "terminal-specified-task-status" });
  const workspaceInput = makeElement("select", { id: "terminal-specified-task-workspace", value: "/home/codes/tools/webClx" });
  const pathInput = makeElement("input", { id: "terminal-specified-task-path", value: "/home/codes/tools/webClx" });
  const terminalNameInput = makeElement("input", { id: "terminal-specified-task-terminal-name", value: "" });
  const terminalNameSuffixInput = makeElement("input", { id: "terminal-specified-task-terminal-name-suffix", value: "" });
  const sessionOnly = makeElement("input", { id: "terminal-specified-task-session-only", type: "checkbox", checked: true });

  const byId = new Map([
    ["terminal-specified-task-dialog", dialog],
    ["terminal-specified-task-form", form],
    ["terminal-specified-task-agent-list", agentList],
    ["terminal-specified-task-preset", preset],
    ["terminal-specified-task-session-id-field", sessionIdField],
    ["terminal-specified-task-session-id", sessionIdInput],
    ["terminal-specified-task-agy-continue-label", agyContinueLabel],
    ["terminal-specified-task-agy-continue", agyContinue],
    ["terminal-specified-task-text", taskInput],
    ["terminal-specified-task-text-label", taskLabel],
    ["terminal-specified-task-run", runBtn],
    ["terminal-specified-task-title", titleEl],
    ["terminal-specified-task-status", statusEl],
    ["terminal-specified-task-workspace", workspaceInput],
    ["terminal-specified-task-path", pathInput],
    ["terminal-specified-task-terminal-name", terminalNameInput],
    ["terminal-specified-task-terminal-name-suffix", terminalNameSuffixInput],
    ["terminal-specified-task-session-only", sessionOnly],
  ]);

  const doc = {
    getElementById: (id) => {
      if (id === "terminal-specified-task-resume-mode-hint") {
        return form.children.find((node) => node.id === id) || null;
      }
      return byId.get(id) || null;
    },
    createElement: (tag) => makeElement(tag),
    querySelector: (selector) => dialog.querySelector(selector),
    querySelectorAll: (selector) => dialog.querySelectorAll(selector),
  };

  let executedPresetCalls = [];
  let launchedExternalCalls = [];

  const context = vm.createContext({
    console,
    document: doc,
    window: { localStorage: { getItem: () => null, setItem: () => {} } },
    navigator: { userAgent: "node" },
    state: {
      sessions: [],
      workspaceDir: "/home/codes",
      workspaceHistory: [],
      apiPresets: [{ id: "preset-codex-1", name: "Codex API", active: true }],
      oauthAccounts: [],
      claudePresets: [],
      agyPresets: [{ id: "agy-preset-1", name: "Agy Account", active: true }],
    },
    WEBCLX_AGENT_SESSION_ID_PATTERN: /^[0-9a-f-]{36}$/i,
    WEBCLX_EXTERNAL_AGENT_SESSION_ID_PATTERN: /^[0-9a-z._:-]{2,160}$/i,
    shellQuoteSpecifiedPresetArgument: (v) => `'${v}'`,
    cloneDefaultTerminalAgentCommands: () => [
      { key: "codex", label: "Codex", new_command: "codex", resume_command: "codex --resume {session_id}" },
      { key: "claude", label: "Claude", new_command: "claude", resume_command: "claude --resume {session_id}" },
      { key: "agy", label: "agy", new_command: "agy", resume_command: "agy --conversation {session_id}" },
      { key: "devin", label: "Devin", new_command: "devin", resume_command: "devin --resume {session_id}" },
    ],
    normalizeTerminalAgentCommands: (cmds) => cmds,
    requestJson: async (url) => {
      if (url.includes("/api/auth/api-presets")) return { presets: [{ id: "preset-codex-1", name: "Codex API", active: true }] };
      if (url.includes("/api/agy/presets")) return { presets: [{ id: "agy-preset-1", name: "Agy Account", active: true }] };
      if (url.includes("/api/agent/profiles")) return { profiles: [] };
      if (url.includes("/api/agent/skills")) return { skills: [] };
      if (url.includes("/api/settings")) return {};
      return {};
    },
    executeSpecifiedPreset: async (opts) => {
      executedPresetCalls.push(opts);
      return { applied: { deferred: false }, launchResult: { id: "term-new-codex", name: "webClx_1_resume" } };
    },
    specifiedPresetAgent: (v) => String(v || "codex").trim().toLowerCase(),
    specifiedPresetSessionAction: (v) => String(v || "new").trim().toLowerCase(),
    specifiedPresetTerminalName: ({ sourceTerminalName, sessionAction }) =>
      sourceTerminalName ? `${sourceTerminalName}_${sessionAction}` : "",
    updateStatus: () => {},
    normalizeAbsolutePath: (p) => String(p || ""),
    resolveAbsolutePath: (_b, p) => String(p || ""),
    relativePathBetweenAbsolute: (_b, p) => String(p || ""),
    splitPathParts: (p) => String(p || "").split("/").filter(Boolean),
    sessionPath: (s) => s?.path || "",
    activeTerminalSessions: (s) => s,
    recordTerminalInputHistory: async () => {},
    recordTerminalWorkspaceHistory: async () => {},
  });

  vm.runInContext(specifiedTaskSource, context);
  vm.runInContext(designatePresetSource, context);
  context.renderTerminalSpecifiedTaskAgents();

  const agySessionId = "12345678-1234-1234-1234-123456789abc";
  await context.openTerminalNewSessionDialog(null, "/home/codes/tools/webClx", {
    agent: "agy",
    sourceAgent: "agy",
    sessionAction: "resume",
    sessionId: agySessionId,
    sourceTerminalName: "webClx_7",
    launchTerminal: async (cwd, opts) => {
      launchedExternalCalls.push({ cwd, opts });
      return { id: "term-new-ext", name: opts.terminalName || "new" };
    },
  });

  // 1. Resume dialog must NOT lock the agent radios, and defaults to original "agy"
  const agentInputs = agentList.querySelectorAll('input[name="terminal-specified-task-agent"]');
  assert.equal(agentInputs.every((input) => input.disabled === false), true, "agent selection should remain unlocked on resume");
  assert.equal(context.terminalSpecifiedTaskAgent(), "agy");

  // 2. Original agent gets "原" badge and native hint
  const agyLabel = agentList.children.find((label) => label.querySelector('input[name="terminal-specified-task-agent"]')?.value === "agy");
  const codexLabel = agentList.children.find((label) => label.querySelector('input[name="terminal-specified-task-agent"]')?.value === "codex");
  assert.equal(agyLabel.classList.contains("is-source-agent"), true);
  assert.equal(codexLabel.classList.contains("is-cross-agent"), true);
  assert.equal(Boolean(agyLabel.querySelector(".terminal-specified-task-agent-badge.is-original")), true);
  const hint = doc.getElementById("terminal-specified-task-resume-mode-hint");
  assert.equal(hint.hidden, false);
  assert.equal(hint.dataset.mode, "native");
  assert.match(hint.textContent, /原生恢复/);
  assert.equal(runBtn.textContent, "原智能体恢复");
  assert.equal(agentModesField.classList.contains("is-cross-agent-selected"), false);

  // 3. Switch to "codex" -> visual distinction switches to cross-agent handoff
  agentInputs.forEach((input) => { input.checked = input.value === "codex"; });
  taskInput.value = "继续排查刚才的报错";
  context.syncTerminalSpecifiedTaskForm();

  assert.equal(agentModesField.classList.contains("is-cross-agent-selected"), true);
  assert.equal(hint.dataset.mode, "cross-agent");
  assert.match(hint.textContent, /跨智能体接力.*agy.*Codex/);
  assert.equal(runBtn.textContent, "跨智能体接力启动");

  // 4. Submit launches codex as a NEW session with the exact copy_id_and_ask prompt + user instruction
  await context.submitTerminalSpecifiedTask();
  assert.equal(executedPresetCalls.length, 1);
  assert.equal(executedPresetCalls[0].agent, "codex");
  assert.equal(executedPresetCalls[0].sessionAction, "new");
  assert.equal(executedPresetCalls[0].sessionId, "");
  assert.equal(
    executedPresetCalls[0].task,
    `调用codex db维护skill读取agy session id为 ${agySessionId}并接受指令：继续排查刚才的报错`,
  );

  // 5. Also verify switching to an external agent (devin) passes initialPrompt for navigation handoff
  await context.openTerminalNewSessionDialog(null, "/home/codes/tools/webClx", {
    agent: "agy",
    sourceAgent: "agy",
    sessionAction: "resume",
    sessionId: agySessionId,
    sourceTerminalName: "webClx_7",
    launchTerminal: async (cwd, opts) => {
      launchedExternalCalls.push({ cwd, opts });
      return { id: "term-new-devin", name: opts.terminalName || "new" };
    },
  });
  agentInputs.forEach((input) => { input.checked = input.value === "devin"; });
  taskInput.value = "";
  context.syncTerminalSpecifiedTaskForm();
  await context.submitTerminalSpecifiedTask();
  assert.equal(launchedExternalCalls.length, 1);
  assert.equal(launchedExternalCalls[0].opts.runCommand, "devin");
  assert.equal(
    launchedExternalCalls[0].opts.initialPrompt,
    `调用codex db维护skill读取agy session id为 ${agySessionId}并接受指令：`,
  );
  assert.equal(launchedExternalCalls[0].opts.initialPromptAgent, "devin");

  // 6. Verify CSS styles exist for native vs cross-agent distinction
  assert.match(stylesCss, /\.terminal-specified-task-agent-list label\.is-source-agent/);
  assert.match(stylesCss, /\.terminal-specified-task-agent-badge\.is-original/);
  assert.match(stylesCss, /\.terminal-specified-task-resume-mode-hint\[data-mode="cross-agent"\]/);
});
