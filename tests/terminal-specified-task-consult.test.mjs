import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const collabHtml = readFileSync(new URL("../static/collaboration.html", import.meta.url), "utf8");
const specifiedTaskSource = readFileSync(
  new URL("../static/terminal-specified-task.js", import.meta.url),
  "utf8",
);
const mobileKeysSource = readFileSync(
  new URL("../static/terminal-mobile-keys.js", import.meta.url),
  "utf8",
);
const designatePresetSource = readFileSync(
  new URL("../static/terminal-designate-preset.js", import.meta.url),
  "utf8",
);
const terminalJsSource = readFileSync(new URL("../static/terminal.js", import.meta.url), "utf8");

test("terminal, index, and collaboration HTML expose consult UI, project menu entry, and refreshed cache tags", () => {
  assert.match(
    terminalHtml,
    /id="terminal-project-command-select"[\s\S]*?<option value="conversation_to_agent">对话转智能体<\/option>/,
  );
  assert.match(
    terminalHtml,
    /id="terminal-project-command-menu"[\s\S]*?data-project-action="conversation_to_agent"[^>]*>对话转智能体<\/button>/,
  );
  assert.match(terminalHtml, /terminal-specified-task\.js\?v=20261203-preset-quota-refresh/);
  assert.match(indexHtml, /terminal-specified-task\.js\?v=20261203-preset-quota-refresh/);
  assert.match(collabHtml, /collaboration\.js\?v=20261117-consult-agent-v2/);

  for (const [name, html] of [["terminal.html", terminalHtml], ["index.html", indexHtml]]) {
    assert.match(html, /name="terminal-specified-task-mode"\s+value="consult"/, `${name} consult radio`);
    assert.match(html, /id="terminal-specified-task-consult-options"/, `${name} consult options`);
    assert.match(html, /id="terminal-specified-task-consult-agent"/, `${name} consult agent select`);
    assert.match(html, /id="terminal-specified-task-save-profile"/, `${name} save profile button`);
    assert.match(html, /id="terminal-specified-task-save-profile-panel"/, `${name} save profile panel`);
    assert.match(html, /id="terminal-specified-task-consult-system-prompt"/, `${name} consult system prompt`);
    assert.match(html, /name="terminal-specified-task-consult-format"/, `${name} consult format radios`);
    assert.match(html, /id="terminal-specified-task-consult-schema"/, `${name} consult schema textarea`);
    assert.match(html, /id="terminal-specified-task-consult-output-file"/, `${name} consult output file`);
    assert.match(html, /id="terminal-specified-task-consult-result-actions"/, `${name} result actions`);
    assert.match(html, /id="terminal-specified-task-consult-copy-result"/, `${name} copy result btn`);
    assert.match(html, /id="terminal-specified-task-consult-send-to-terminal"/, `${name} send to terminal btn`);
  }

  assert.match(
    mobileKeysSource,
    /action === "conversation_to_agent"[\s\S]*?openTerminalConversationToAgentDialog\(\)/,
  );
  assert.match(terminalJsSource, /preset: urlParams\.get\("preset"\)/);
});

function createElementStub(tagName = "div", id = "") {
  const attrs = new Map();
  const listeners = new Map();
  const element = {
    tagName: tagName.toUpperCase(),
    id,
    value: "",
    textContent: "",
    title: "",
    checked: false,
    disabled: false,
    hidden: false,
    required: false,
    open: false,
    dataset: {},
    children: [],
    options: [],
    selectedIndex: -1,
    get selectedOptions() {
      if (this.tagName === "SELECT") {
        const opt = this.options.find((o) => o.value === this.value);
        return opt ? [opt] : (this.options[0] ? [this.options[0]] : []);
      }
      return [];
    },
    append(...nodes) {
      for (const node of nodes) {
        this.children.push(node);
        if (this.tagName === "SELECT" && node.tagName === "OPTION") {
          this.options.push(node);
          if (!this.value && node.selected) this.value = node.value;
        }
        if (this.tagName === "SELECT" && node.tagName === "OPTGROUP") {
          for (const child of node.children || []) {
            if (child.tagName === "OPTION") {
              this.options.push(child);
            }
          }
        }
      }
    },
    replaceChildren(...nodes) {
      this.children = [];
      if (this.tagName === "SELECT") {
        this.options = [];
      }
      this.append(...nodes);
    },
    addEventListener(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of listeners.get(event.type) || []) {
        fn(event);
      }
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    showModal() { this.open = true; },
    close() { this.open = false; },
    focus() {},
    querySelectorAll() { return []; },
    querySelector() { return null; },
  };
  return element;
}

function createConsultTestHarness() {
  const elements = new Map();
  const reg = (id, tag = "div") => {
    const el = createElementStub(tag, id);
    elements.set(id, el);
    return el;
  };

  const dialog = reg("terminal-specified-task-dialog", "dialog");
  const form = reg("terminal-specified-task-form", "form");
  const title = reg("terminal-specified-task-title", "h2");
  const preset = reg("terminal-specified-task-preset", "select");
  const presetField = reg("terminal-specified-task-preset-field");
  const presetLabel = createElementStub("span");
  presetField.querySelector = (sel) => (sel === "span" ? presetLabel : null);
  const presetNote = reg("terminal-specified-task-preset-note", "span");
  const agentList = reg("terminal-specified-task-agent-list");
  const task = reg("terminal-specified-task-text", "textarea");
  const taskLabel = reg("terminal-specified-task-text-label", "label");
  const workspace = reg("terminal-specified-task-workspace", "select");
  const workspaceField = reg("terminal-specified-task-workspace-field");
  const fixedOptions = reg("terminal-specified-task-fixed-options");
  const consultOptions = reg("terminal-specified-task-consult-options");
  const consultAgent = reg("terminal-specified-task-consult-agent", "select");
  const consultSystemPrompt = reg("terminal-specified-task-consult-system-prompt", "textarea");
  const consultOutputFile = reg("terminal-specified-task-consult-output-file", "input");
  const consultSchemaField = reg("terminal-specified-task-consult-schema-field");
  const consultSchema = reg("terminal-specified-task-consult-schema", "textarea");
  const saveProfileBtn = reg("terminal-specified-task-save-profile", "button");
  const saveProfilePanel = reg("terminal-specified-task-save-profile-panel");
  const saveProfileName = reg("terminal-specified-task-save-profile-name", "input");
  const saveProfileSkill = reg("terminal-specified-task-save-profile-skill", "input");
  const saveProfileSkillsList = reg("terminal-specified-task-save-profile-skills", "datalist");
  const saveProfileDesc = reg("terminal-specified-task-save-profile-desc", "input");
  const saveProfileConfirm = reg("terminal-specified-task-save-profile-confirm", "button");
  const saveProfileCancel = reg("terminal-specified-task-save-profile-cancel", "button");
  const consultResultActions = reg("terminal-specified-task-consult-result-actions");
  const consultCopyResult = reg("terminal-specified-task-consult-copy-result", "button");
  const consultSendToTerminal = reg("terminal-specified-task-consult-send-to-terminal", "button");
  const status = reg("terminal-specified-task-status");
  const result = reg("terminal-specified-task-result", "pre");
  const run = reg("terminal-specified-task-run", "button");
  const timeout = reg("terminal-specified-task-timeout", "input");
  const timeoutField = reg("terminal-specified-task-timeout-field");

  const makeRadio = (name, value, initialChecked = false) => {
    const el = createElementStub("input");
    let _checked = initialChecked;
    Object.defineProperty(el, "checked", {
      get: () => _checked,
      set: (val) => {
        _checked = Boolean(val);
        if (_checked && radios[name]) {
          for (const sibling of radios[name]) {
            if (sibling !== el) sibling._rawSetChecked(false);
          }
        }
      },
      enumerable: true,
    });
    el._rawSetChecked = (val) => { _checked = Boolean(val); };
    el.type = "radio";
    el.name = name;
    el.value = value;
    return el;
  };

  const radios = {};
  radios["terminal-specified-task-agent"] = [
    makeRadio("terminal-specified-task-agent", "codex", true),
    makeRadio("terminal-specified-task-agent", "claude", false),
  ];
  radios["terminal-specified-task-mode"] = [
    makeRadio("terminal-specified-task-mode", "fixed", true),
    makeRadio("terminal-specified-task-mode", "terminal", false),
    makeRadio("terminal-specified-task-mode", "exec", false),
    makeRadio("terminal-specified-task-mode", "consult", false),
  ];
  radios["terminal-specified-task-consult-format"] = [
    makeRadio("terminal-specified-task-consult-format", "markdown", true),
    makeRadio("terminal-specified-task-consult-format", "json", false),
    makeRadio("terminal-specified-task-consult-format", "text", false),
  ];
  radios["terminal-specified-task-consult-write-mode"] = [
    makeRadio("terminal-specified-task-consult-write-mode", "overwrite", true),
    makeRadio("terminal-specified-task-consult-write-mode", "append", false),
  ];
  radios["terminal-specified-task-session-action"] = [
    makeRadio("terminal-specified-task-session-action", "new", true),
  ];
  radios["terminal-specified-task-preset-scope"] = [
    makeRadio("terminal-specified-task-preset-scope", "terminal", true),
  ];

  const querySelectorAll = (selector) => {
    const matches = [];
    for (const [name, list] of Object.entries(radios)) {
      if (selector.includes(name)) matches.push(...list);
    }
    return matches;
  };
  const querySelector = (selector) => {
    for (const [name, list] of Object.entries(radios)) {
      if (selector.includes(name)) {
        const valMatch = /value="([^"]+)"/.exec(selector);
        if (valMatch) return list.find((r) => r.value === valMatch[1]) || null;
        if (selector.includes(":checked")) return list.find((r) => r.checked) || null;
        return list[0] || null;
      }
    }
    return null;
  };
  form.querySelectorAll = querySelectorAll;
  form.querySelector = querySelector;

  const requests = [];
  const storedProfiles = [
    {
      id: "proxy_settings_agent",
      name: "代理设置",
      agent_type: "codex",
      description: "检查并配置代理",
      preset_selector: "miniMax",
      preset_match: "unique_contains",
      cwd: "/home/system",
      project_path: "/home/system",
      skill_name: "mihomo-proxy-ops",
      initial_task: "检查代理连通性",
      terminal_name: "代理设置",
    },
  ];
  const apiPresets = [
    { id: "api-1", name: "OpenAI Primary", model: "gpt-5", base_url: "https://api.example/v1" },
    { id: "api-minimax", name: "MiniMax M3", model: "MiniMax-M3.1", base_url: "https://api.minimax.test/v1" },
  ];

  const storageMap = new Map([
    ["webclx:skill-agent-profile-roles", JSON.stringify({ proxy_settings_agent: "executor" })],
  ]);

  const sandbox = {
    console,
    Date,
    Math,
    JSON,
    URLSearchParams,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Error,
    localStorage: {
      getItem: (k) => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    document: {
      getElementById: (id) => elements.get(id) ?? null,
      createElement: (tag) => createElementStub(tag),
      querySelector,
      querySelectorAll,
    },
    window: { location: { search: "" } },
    navigator: { clipboard: { writeText: async () => {} } },
    state: {
      activeSessionId: "s-live-1",
      currentPath: "/home/codes/tools/webClx",
      workspaceDir: "/home/codes/tools/webClx",
      sessions: [{ id: "s-live-1", name: "webClx_1", cwd: "/home/codes/tools/webClx", program: "codex" }],
      workspaceHistory: ["/home/codes/tools/webClx"],
      favoritePaths: [],
    },
    activeTerminalContext: { sessionId: "s-live-1", term: { buffer: { active: {} } } },
    term: {
      getSelection: () => "fn resolve_path_bug() { todo!() }",
    },
    readTerminalBufferTailTextFrom: () => "User: 请帮我查并发问题\nAssistant: 正在定位...",
    readTerminalVisibleText: () => "",
    detectAgentResumeIdComplete: async () => ({ resumeId: "019d-sess-uuid", program: "codex" }),
    shortResumeId: (id) => id.slice(0, 8),
    sessionPath: (s) => s.cwd,
    updateStatus: () => {},
    copyTextToClipboard: async () => true,
    normalizeTerminalAgentCommands: (cmds) => cmds,
    cloneDefaultTerminalAgentCommands: () => [{ key: "codex", label: "Codex", kind: "api" }],
    specifiedPresetSessionAction: (a) => a,
    requestJson: async (url, opts = {}) => {
      requests.push({ url, method: opts.method || "GET", body: opts.body ? JSON.parse(opts.body) : null });
      if (url === "/api/agent/terminal-profiles" && (!opts.method || opts.method === "GET")) {
        return { profiles: storedProfiles };
      }
      if (url === "/api/agent/terminal-profiles" && opts.method === "POST") {
        const created = { ...JSON.parse(opts.body), id: "agent_new_123" };
        storedProfiles.push(created);
        return created;
      }
      if (url === "/api/agent/skills") {
        return { skills: [{ name: "mihomo-proxy-ops", description: "代理维护" }, { name: "autopilot", description: "自动任务" }] };
      }
      if (url === "/api/agent/api-presets") {
        return { current_preset_id: "api-1", effective: { model: "gpt-5" }, presets: apiPresets };
      }
      if (url === "/api/agent/consult" && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        return {
          ok: true,
          model: "MiniMax-M3.1",
          output: `Reviewed (${body.output_format}) with skill=${body.skill_name || "none"}`,
          file_written: Boolean(body.output_file),
          file_path: body.output_file ? `/home/codes/tools/webClx/${body.output_file}` : null,
          bytes_written: 128,
          elapsed_ms: 420,
        };
      }
      if (url.startsWith("/api/terminal/groups")) return { groups: [] };
      if (url.startsWith("/api/terminal/sessions/message")) return { ok: true, submitted: true };
      return {};
    },
    refreshTerminalSpecifiedTaskWorkspaceHistory: async () => {},
    renderTerminalSpecifiedTaskWorkspaceChoices: () => {},
    renderTerminalSpecifiedTaskFavoriteChoices: () => {},
    renderTerminalSpecifiedTaskGroupChoices: () => {},
    setTerminalSpecifiedTaskSourcePath: async (p) => { workspace.value = p; },
    terminalSpecifiedTaskCurrentPath: () => "/home/codes/tools/webClx",
  };
  sandbox.refreshTerminalSpecifiedTaskWorkspaceHistory = undefined;
  sandbox.renderTerminalSpecifiedTaskWorkspaceChoices = undefined;
  sandbox.renderTerminalSpecifiedTaskFavoriteChoices = undefined;
  sandbox.renderTerminalSpecifiedTaskGroupChoices = undefined;
  sandbox.setTerminalSpecifiedTaskSourcePath = undefined;

  vm.createContext(sandbox);
  vm.runInContext(
    specifiedTaskSource
      + "\n"
      + designatePresetSource,
    sandbox,
  );
  // Provide minimal stubs if workspace helpers exist inside file (safe fallback)
  return { sandbox, elements, radios, requests };
}

test("conversation-to-agent menu action extracts selection, loads real profiles & API presets, switches agent & writes file", async () => {
  const { sandbox, elements, radios, requests } = createConsultTestHarness();

  await sandbox.openTerminalConversationToAgentDialog(null);

  // 1. Mode switched to consult, selection extracted into prompt
  const consultRadio = radios["terminal-specified-task-mode"].find((r) => r.value === "consult");
  assert.equal(consultRadio.checked, true, "dialog should open in consult mode");
  const taskEl = elements.get("terminal-specified-task-text");
  assert.match(taskEl.value, /fn resolve_path_bug\(\) \{ todo!\(\) \}/, "should extract selected conversation text");

  // 2. Loaded backend API presets (NOT Codex OAuth) & backend TerminalAgentProfile
  const apiPresetCalls = requests.filter((r) => r.url === "/api/agent/api-presets");
  const profileCalls = requests.filter((r) => r.url === "/api/agent/terminal-profiles");
  assert.ok(apiPresetCalls.length >= 1, "should load /api/agent/api-presets in consult mode");
  assert.ok(profileCalls.length >= 1, "should load real /api/agent/terminal-profiles");

  const consultAgentSelect = elements.get("terminal-specified-task-consult-agent");
  const profileOpt = consultAgentSelect.options.find((o) => o.value === "profile:proxy_settings_agent");
  assert.ok(profileOpt, "backend skill-agent profile should populate dropdown");
  assert.match(profileOpt.textContent, /🚀 执行者.*代理设置.*mihomo-proxy-ops/);

  // 3. Switch to backend profile -> switches preset via unique_contains ("miniMax") & fills System Prompt
  consultAgentSelect.value = "profile:proxy_settings_agent";
  sandbox.applyConsultAgentSelection("profile:proxy_settings_agent");
  const presetEl = elements.get("terminal-specified-task-preset");
  assert.equal(presetEl.value, "api-minimax", "switching intelligent agent must match preset via unique_contains");
  const sysPromptEl = elements.get("terminal-specified-task-consult-system-prompt");
  assert.match(sysPromptEl.value, /检查并配置代理/);
  assert.match(sysPromptEl.value, /mihomo-proxy-ops/);

  // 4. Submit consultation with JSON Schema & output file
  radios["terminal-specified-task-consult-format"].forEach((r) => {
    r.checked = r.value === "json";
  });
  elements.get("terminal-specified-task-consult-schema").value = '{"type":"object","properties":{"ok":{"type":"boolean"}}}';
  elements.get("terminal-specified-task-consult-output-file").value = "docs/review.json";

  await sandbox.submitTerminalConsultTask();

  const consultReq = requests.find((r) => r.url === "/api/agent/consult" && r.method === "POST");
  assert.ok(consultReq, "should submit POST /api/agent/consult");
  assert.deepEqual(consultReq.body.preset, { id: "api-minimax" });
  assert.equal(consultReq.body.skill_name, "mihomo-proxy-ops");
  assert.equal(consultReq.body.output_format, "json");
  assert.deepEqual(consultReq.body.output_schema, { type: "object", properties: { ok: { type: "boolean" } } });
  assert.equal(consultReq.body.output_file, "docs/review.json");

  const resultEl = elements.get("terminal-specified-task-result");
  assert.equal(resultEl.hidden, false);
  assert.match(resultEl.textContent, /skill=mihomo-proxy-ops/);
  assert.equal(elements.get("terminal-specified-task-consult-result-actions").hidden, false);

  // 5. Save current configuration as a new Skill Agent Profile
  elements.get("terminal-specified-task-save-profile-name").value = "代码缺陷专家";
  elements.get("terminal-specified-task-save-profile-skill").value = "autopilot";
  elements.get("terminal-specified-task-save-profile-desc").value = "专精代码缺陷分析";
  await sandbox.saveConsultConfigAsProfile();

  const saveReq = requests.find((r) => r.url === "/api/agent/terminal-profiles" && r.method === "POST");
  assert.ok(saveReq, "should POST new skill agent profile");
  assert.equal(saveReq.body.name, "代码缺陷专家");
  assert.equal(saveReq.body.skill_name, "autopilot");
  assert.equal(saveReq.body.preset_selector, "api-minimax");
  assert.equal(consultAgentSelect.value, "profile:agent_new_123", "newly saved agent should be selected immediately");

  // 6. Send result back to live terminal
  await sandbox.sendConsultResultToCurrentTerminal();
  const msgReq = requests.find((r) => r.url === "/api/terminal/sessions/message");
  assert.ok(msgReq, "should forward consult result back to active terminal");
  assert.equal(msgReq.body.target, "s-live-1");
});
