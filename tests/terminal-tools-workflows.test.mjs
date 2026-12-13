import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readEntryScriptBundle } from "./static-entry-assets.mjs";

const appHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");
const terminalHtml = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");
const terminalToolActionsJs = readFileSync(
  new URL("../static/terminal-tool-actions.js", import.meta.url),
  "utf8",
);
const appJs = readEntryScriptBundle("index.html");
const terminalJs = readEntryScriptBundle("terminal.html");

assert.match(
  appHtml,
  /data-settings-category="tools"[\s\S]*?>\s*工作流\s*<\/button>[\s\S]*id="settings-panel-tools"[\s\S]*id="terminal-tool-entries-body"[\s\S]*id="terminal-tool-editor-dialog"/,
  "settings should expose the workflow tab, entry table, and editor",
);
assert.match(
  appJs,
  /state\.terminalToolEntries = ensureBuiltInTerminalToolEntries[\s\S]*terminal_tool_entries: nextTerminalToolEntries/,
  "settings should load and save weapon entries through the authoritative settings payload",
);
assert.match(
  appJs,
  /if \(action\.kind === "create_terminal" \|\| action\.kind === "fork_session"[\s\S]*action\.kind === "fork_session" \? "自动提取 resume"[\s\S]*"当前目录"/,
  "the settings editor should render fork_session as a parameter-free action",
);
assert.match(
  terminalHtml,
  /id="terminal-tools-button"[\s\S]*aria-controls="terminal-tools-menu"[\s\S]*id="terminal-tools-menu"[\s\S]*id="terminal-tool-menu"[\s\S]*role="group"[\s\S]*id="terminal-tool-menu-body"/,
  "terminal tools should own the embedded hierarchical weapon entries",
);
assert.match(
  terminalHtml,
  /id="navigate-back"[\s\S]*id="terminal-workflows-button"[\s\S]*>工作流<\/button>[\s\S]*id="navigate-forward"/,
  "the workflow button should sit between Back and Forward without a dedicated proxy button",
);
assert.doesNotMatch(
  terminalHtml,
  /terminal-proxy-settings-button/,
  "the dedicated proxy settings button should be removed",
);
assert.doesNotMatch(
    terminalToolActionsJs,
  /async function launchProxySettingsWorkflow\(\)[\s\S]*?executeSpecifiedPreset\(\{[\s\S]*?action: "launch"/,
  "proxy settings must not apply MiniMax globally through the fixed-terminal launch path",
);
assert.doesNotMatch(
  terminalHtml,
  /id="terminal-tool-root-tools"|data-terminal-tool-root="tools"/,
  "the weapon root should not remain as a standalone soft-key button",
);
assert.doesNotMatch(
  terminalHtml,
  /<dialog[^>]+id="terminal-tool-dialog"/,
  "the weapon menu must not use a modal dialog",
);
assert.match(
  terminalToolActionsJs,
  /function positionTerminalToolMenu\(\)[\s\S]*positionTerminalToolsMenu\(\)/,
  "the embedded weapon entries should reuse terminal-tools positioning",
);
assert.match(
  terminalJs,
  /terminalToolsMenuEl[\s\S]*document\.addEventListener\("pointerdown"[\s\S]*closeTerminalToolsMenu\(\)[\s\S]*event\.key !== "Escape"[\s\S]*closeTerminalToolsMenu\(\{ restoreFocus: true \}\)/,
  "the combined terminal-tools menu should close on outside click and Escape",
);
assert.match(
  terminalJs,
  /async function executeTerminalToolAction\(action, executionContext = \{\}\)[\s\S]*case "create_terminal"[\s\S]*case "fork_session"[\s\S]*case "rename_terminal"[\s\S]*case "switch_api_preset"[\s\S]*case "codex_launch"[\s\S]*case "function_command"[\s\S]*case "run_workflow"[\s\S]*case "activate_agy_timers"[\s\S]*case "wait"[\s\S]*case "send_command"/,
  "the executor should whitelist all supported action types",
);
assert.match(
  terminalToolActionsJs,
  /async function forkTerminalSessionForTool\(executionContext\)[\s\S]*extractLatestResumeInfo\([\s\S]*sourceUuid[\s\S]*codex fork \$\{sourceUuid\}[\s\S]*createSession\(\{[\s\S]*path: sourcePath[\s\S]*sendTerminalAutoTypedInput\(forkCommand[\s\S]*renameTerminalForTool\(created\.id, `\$\{sourceSessionName\}_fork`/,
  "fork should read the source UUID, create a new terminal, run codex fork <uuid> there, then rename to <name>_fork",
);
assert.doesNotMatch(
  terminalToolActionsJs,
  /runTerminalSlashCommandByKey\("fork"/,
  "fork must not run in-session /fork on the source terminal (that mutates the source)",
);
assert.match(
  terminalJs,
  /for \(let index = startIndex; index < actions\.length; index \+= 1\)[\s\S]*await executeTerminalToolAction\(action, executionContext\)/,
  "workflow actions should execute serially",
);
assert.match(
  terminalJs,
  /async function executeTerminalToolEntry\(entry, resumeState = null\)[\s\S]*closeTerminalToolMenu\(\);\s*terminalToolExecutionRunning = true;[\s\S]*await executeTerminalToolAction\(action, executionContext\)/,
  "selecting a workflow should close the menu before its first asynchronous action",
);
assert.doesNotMatch(
  terminalJs,
  /function closeTerminalToolMenu\([^)]*\) \{\s*if \(terminalToolExecutionRunning\)/,
  "the menu close control should remain available while a workflow is running",
);
assert.match(
  terminalJs,
  /async function createSession\([\s\S]*throwOnError = false[\s\S]*return session;[\s\S]*if \(throwOnError\) \{[\s\S]*throw error/,
  "workflow terminal creation should propagate failures when requested",
);

// The built-in proxy_settings_workflow should appear in default entries
const terminalSettingsJs2 = readFileSync(
  new URL("../static/terminal-settings.js", import.meta.url),
  "utf8",
);
assert.match(
  terminalSettingsJs2,
  /id: "proxy_settings_workflow"[\s\S]*kind: "codex_launch"[\s\S]*\$mihomo-proxy-ops[\s\S]*preset_selector: "miniMax"[\s\S]*cwd: "\/home\/system"[\s\S]*project_path: "\/home\/system"/,
  "proxy_settings_workflow should be a built-in codex_launch entry with the correct configuration",
);

assert.match(
  terminalHtml,
  /id="terminal-tools-menu"[\s\S]*id="terminal-tools-workflow-submenu-button"[\s\S]*><span>工作流<\/span>/,
  "terminal tools menu should expose the workflow submenu trigger",
);

assert.match(
  terminalSettingsJs2,
  /id: "activate_agy_timers_workflow"[\s\S]*label: "激活agy计时"[\s\S]*kind: "activate_agy_timers"[\s\S]*value: "回复OK"/,
  "activate_agy_timers_workflow should be a built-in activate_agy_timers entry",
);

assert.match(
  terminalToolActionsJs,
  /case "activate_agy_timers":[\s\S]*\/api\/agy\/presets\/activate-timers[\s\S]*\/api\/agy\/tasks\/status/,
  "activate_agy_timers action should trigger and poll the AGY timer activation API",
);

// Import/export controls should exist
assert.match(
  appHtml,
  /id="terminal-tool-export"[\s\S]*id="terminal-tool-import"/,
  "workflow settings should expose import and export controls",
);

const terminalStylesCss = readFileSync(
  new URL("../static/styles-terminal.css", import.meta.url),
  "utf8",
);

assert.match(
  terminalHtml,
  /id="terminal-tool-menu"[\s\S]*class="terminal-tool-menu-head"[\s\S]*id="terminal-tool-menu-settings"[\s\S]*href="\/settings\/tools"[\s\S]*data-home-path="\/settings\/tools"[\s\S]*aria-label="工作流设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "workflow menu header should include a direct gear settings link to /settings/tools",
);

assert.match(
  terminalStylesCss,
  /\.terminal-tool-menu-head\s*\{[^}]*grid-template-columns:\s*28px\s+minmax\(0,\s*1fr\)\s+auto;[\s\S]*\.terminal-tool-menu-settings\s*\{/,
  "workflow menu header should lay out the settings link on a three-column grid",
);

const terminalNavigationLayoutJs = readFileSync(
  new URL("../static/terminal-navigation-layout.js", import.meta.url),
  "utf8",
);

assert.match(
  terminalHtml,
  /id="terminal-command-collections-menu"[\s\S]*class="terminal-command-collections-head"[\s\S]*id="terminal-command-collections-settings"[\s\S]*href="\/settings\/soft-keyboard#terminal-command-collections-card"[\s\S]*data-home-path="\/settings\/soft-keyboard#terminal-command-collections-card"[\s\S]*aria-label="维护命令设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "maintenance commands menu header should include a direct gear settings link to /settings/soft-keyboard#terminal-command-collections-card",
);

assert.match(
  appHtml,
  /id="terminal-command-collections-card"[\s\S]*?terminal-command-collections-card/,
  "settings soft-keyboard panel should expose #terminal-command-collections-card anchor",
);

assert.match(
  terminalNavigationLayoutJs,
  /const hashIndex = rawHomePath\.indexOf\("#"\);[\s\S]*return `\$\{basePath\}\$\{query \? `\?\$\{query\}` : ""\}\$\{hashSuffix\}`;/,
  "buildWorkspaceUrl should preserve #hash after query parameters",
);

assert.match(
  appJs,
  /function scrollSettingsTargetHashIntoView\(\)[\s\S]*settingsViewEl\?\.contains\(targetEl\)[\s\S]*scrollIntoView/,
  "settings page should scroll to any anchored card inside #settings-view when navigated via hash",
);

assert.match(
  terminalHtml,
  /id="terminal-slash-command-menu"[\s\S]*id="terminal-slash-command-settings"[\s\S]*href="\/settings\/soft-keyboard#terminal-slash-commands-card"[\s\S]*data-home-path="\/settings\/soft-keyboard#terminal-slash-commands-card"[\s\S]*aria-label="快捷命令设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>[\s\S]*id="terminal-slash-command-body"/,
  "slash commands menu header should include a direct gear settings link to /settings/soft-keyboard#terminal-slash-commands-card",
);

assert.equal(
  appHtml.match(/id="terminal-slash-commands-card"/g)?.length,
  1,
  "settings soft-keyboard panel should expose a unique #terminal-slash-commands-card anchor",
);

assert.match(
  terminalHtml,
  /id="terminal-function-command-menu"[\s\S]*id="terminal-function-command-settings"[\s\S]*href="\/settings\/soft-keyboard#terminal-function-commands-card"[\s\S]*data-home-path="\/settings\/soft-keyboard#terminal-function-commands-card"[\s\S]*aria-label="功能命令设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "function commands menu header should include a direct gear settings link to /settings/soft-keyboard#terminal-function-commands-card",
);

assert.equal(
  appHtml.match(/id="terminal-function-commands-card"/g)?.length,
  1,
  "settings soft-keyboard panel should expose a unique #terminal-function-commands-card anchor",
);

assert.match(
  terminalHtml,
  /id="terminal-shortcut-dialog"[\s\S]*id="terminal-shortcut-settings"[\s\S]*href="\/settings\/shortcuts"[\s\S]*data-home-path="\/settings\/shortcuts"[\s\S]*aria-label="快捷键设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "universal shortcut dialog should include a direct gear settings link to /settings/shortcuts",
);

assert.match(
  terminalHtml,
  /id="terminal-scheduled-tasks-dialog"[\s\S]*id="terminal-scheduled-tasks-settings"[\s\S]*href="\/settings\/auto-continue-tasks"[\s\S]*data-home-path="\/settings\/auto-continue-tasks"[\s\S]*aria-label="定时任务设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "scheduled tasks dialog should include a direct gear settings link to /settings/auto-continue-tasks",
);

assert.match(
  terminalHtml,
  /id="terminal-tools-menu"[\s\S]*id="terminal-tools-menu-settings"[\s\S]*href="\/settings\/terminal"[\s\S]*data-home-path="\/settings\/terminal"[\s\S]*aria-label="终端行为设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "terminal tools menu header should include a direct gear settings link to /settings/terminal",
);

assert.match(
  terminalHtml,
  /id="terminal-rename-dialog"[\s\S]*id="terminal-rename-presets-settings"[\s\S]*href="\/settings\/terminal#terminal-rename-presets-field"[\s\S]*data-home-path="\/settings\/terminal#terminal-rename-presets-field"[\s\S]*aria-label="终端改名预设设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "rename terminal dialog should include a direct gear settings link to /settings/terminal#terminal-rename-presets-field",
);

assert.equal(
  appHtml.match(/id="terminal-rename-presets-field"/g)?.length,
  1,
  "settings terminal panel should expose a unique #terminal-rename-presets-field anchor",
);

assert.match(
  terminalHtml,
  /id="terminal-specified-task-dialog"[\s\S]*id="terminal-specified-task-settings"[\s\S]*href="\/settings\/terminal"[\s\S]*data-home-path="\/settings\/terminal"[\s\S]*aria-label="新开终端设置"[\s\S]*⚙<\/span><span>设置<\/span><\/a>/,
  "specified task / new terminal dialog should include a direct gear settings link to /settings/terminal",
);

const agentHtml = readFileSync(new URL("../static/agent.html", import.meta.url), "utf8");

assert.match(
  agentHtml,
  /class="agent-runtime-bar"[\s\S]*id="agent-runtime-settings"[\s\S]*href="\/settings\/agent"[\s\S]*aria-label="Agent 设置"[\s\S]*⚙<\/span> 设置<\/a>/,
  "agent runtime bar should include a direct gear settings link to /settings/agent",
);

assert.match(
  appHtml,
  /class="account-tabs-toolbar"[\s\S]*id="llm-api-model-settings"[\s\S]*href="\/settings\/model"[\s\S]*aria-label="模型设置"[\s\S]*⚙<\/span> 设置<\/a>/,
  "LLM_API account toolbar should include a direct gear settings link to /settings/model",
);

assert.match(
  appJs,
  /llmApiModelSettingsLinkEl[\s\S]*setActiveSettingsTab\("model"\)[\s\S]*setActiveTab\("settings"\)/,
  "clicking #llm-api-model-settings should switch directly to settings -> model",
);

const agentProfilesHtml = readFileSync(
  new URL("../static/agent-profiles.html", import.meta.url),
  "utf8",
);

assert.match(
  agentProfilesHtml,
  /class="agent-profile-heading"[\s\S]*id="agent-profiles-settings"[\s\S]*href="\/settings\/agent"[\s\S]*aria-label="Agent 设置"[\s\S]*⚙<\/span> 设置<\/a>/,
  "agent profiles heading should include a direct gear settings link to /settings/agent",
);

assert.match(
  appHtml,
  /class="panel-head workspace-heading-line"[\s\S]*id="workspace-system-settings"[\s\S]*href="\/settings\/system"[\s\S]*aria-label="工作区与系统设置"[\s\S]*⚙<\/span> 设置<\/a>/,
  "workspace browser heading should include a direct gear settings link to /settings/system",
);

assert.match(
  appJs,
  /workspaceSystemSettingsLinkEl[\s\S]*setActiveSettingsTab\("system"\)[\s\S]*setActiveTab\("settings"\)/,
  "clicking #workspace-system-settings should switch directly to settings -> system",
);
