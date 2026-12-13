let terminalSpecifiedTaskId = "";
let terminalSpecifiedTaskTrigger = null;
let terminalSpecifiedTaskLastRecord = null;
let terminalSpecifiedTaskSourcePath = "";
let terminalSpecifiedTaskSourceName = "";
let terminalSpecifiedTaskSessionFieldPinned = false;
let terminalSpecifiedTaskAgentPinned = false;
let terminalSpecifiedTaskSourceAgent = "";
let terminalSpecifiedTaskTerminalNameOverride = "";
let terminalSpecifiedTaskNamingAction = "";
let terminalSpecifiedTaskReviewPrompt = "";
let terminalSpecifiedTaskGroupReviewAutoJoined = false;
let terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
let terminalSpecifiedTaskLaunchTerminal = null;
let terminalSpecifiedTaskPageStatus = null;
let terminalSpecifiedTaskBrowsePath = "";
let terminalSpecifiedTaskBrowseDisplayPath = "";
let terminalSpecifiedTaskImportedTitle = "";
let terminalSpecifiedTaskQuestionSessionId = "";
const terminalSpecifiedTaskRecentPresets = new Map();
let terminalSpecifiedTaskNamingSessions = null;
let terminalSpecifiedTaskNamingPath = "";
let terminalSpecifiedTaskNamingLoading = false;
let terminalSpecifiedTaskNamingRequestToken = 0;
let terminalSpecifiedTaskFutureMode = false;
let terminalSpecifiedTaskFutureEdit = null;
let terminalSpecifiedTaskAgentCommands = [];
let terminalSpecifiedTaskConsultProfiles = [];
const terminalSpecifiedTaskConsultProfileMap = new Map();
let terminalSpecifiedTaskConsultSkills = [];
let terminalSpecifiedTaskActiveConsultSkillName = "";
let terminalSpecifiedTaskConversationTransfer = false;
let terminalSpecifiedTaskPreferredConsultPreset = "";
let terminalSpecifiedTaskConsultSyncingMode = false;

function terminalSpecifiedTaskDefaultAgentCommands() {
  if (typeof cloneDefaultTerminalAgentCommands === "function") {
    return cloneDefaultTerminalAgentCommands();
  }
  return [];
}

function terminalSpecifiedTaskNormalizePath(pathValue) {
  if (typeof normalizeTerminalPath === "function") {
    return normalizeTerminalPath(pathValue);
  }
  const rawPath = String(pathValue || "").trim();
  if (!rawPath || rawPath === "/") {
    return "";
  }
  const parts = rawPath.split("/").filter(Boolean);
  return rawPath.startsWith("/") ? `/${parts.join("/")}` : parts.join("/");
}

function terminalSpecifiedTaskSessionPath(session) {
  if (typeof sessionPath === "function") {
    return sessionPath(session);
  }
  return terminalSpecifiedTaskNormalizePath(session?.path || "");
}

function terminalSpecifiedTaskDisplayPath(pathValue) {
  if (typeof terminalDisplayPath === "function") {
    return terminalDisplayPath(pathValue);
  }
  const normalized = terminalSpecifiedTaskNormalizePath(pathValue);
  return !normalized ? "/" : normalized.startsWith("/") ? normalized : `/${normalized}`;
}

function reportTerminalSpecifiedTaskPageStatus(message, tone, reporter = null) {
  if (typeof reporter === "function") {
    reporter(message, tone);
    return;
  }
  if (typeof terminalSpecifiedTaskPageStatus === "function") {
    terminalSpecifiedTaskPageStatus(message, tone);
    return;
  }
  if (typeof updateStatus === "function") {
    updateStatus(message, tone);
  }
}

function terminalSpecifiedTaskDom() {
  return {
    button: document.getElementById("terminal-specified-task-button"),
    dialog: document.getElementById("terminal-specified-task-dialog"),
    form: document.getElementById("terminal-specified-task-form"),
    title: document.getElementById("terminal-specified-task-title"),
    preset: document.getElementById("terminal-specified-task-preset"),
    refreshQuotas: document.getElementById("terminal-specified-task-refresh-quotas"),
    agentList: document.getElementById("terminal-specified-task-agent-list"),
    presetField: document.getElementById("terminal-specified-task-preset-field"),
    presetNote: document.getElementById("terminal-specified-task-preset-note"),
    sessionOnly: document.getElementById("terminal-specified-task-session-only"),
    sessionOnlyLabel: document.querySelector(".terminal-specified-task-session-only-label"),
    otherCommandField: document.getElementById("terminal-specified-task-other-command-field"),
    otherCommand: document.getElementById("terminal-specified-task-other-command"),
    task: document.getElementById("terminal-specified-task-text"),
    timeout: document.getElementById("terminal-specified-task-timeout"),
    timeoutField: document.getElementById("terminal-specified-task-timeout-field"),
    schedule: document.getElementById("terminal-specified-task-schedule"),
    scheduleField: document.getElementById("terminal-specified-task-schedule-field"),
    path: document.getElementById("terminal-specified-task-path"),
    workspaceField: document.getElementById("terminal-specified-task-workspace-field"),
    workspace: document.getElementById("terminal-specified-task-workspace"),
    favorite: document.getElementById("terminal-specified-task-favorite"),
    workspaceBrowse: document.getElementById("terminal-specified-task-workspace-browse"),
    pathDialog: document.getElementById("terminal-specified-task-path-dialog"),
    pathForm: document.getElementById("terminal-specified-task-path-form"),
    pathInput: document.getElementById("terminal-specified-task-path-input"),
    pathBody: document.getElementById("terminal-specified-task-path-body"),
    pathSelected: document.getElementById("terminal-specified-task-path-selected"),
    pathCancel: document.getElementById("terminal-specified-task-path-cancel"),
    fixedOptions: document.getElementById("terminal-specified-task-fixed-options"),
    sessionIdField: document.getElementById("terminal-specified-task-session-id-field"),
    sessionId: document.getElementById("terminal-specified-task-session-id"),
    agyContinueLabel: document.getElementById("terminal-specified-task-agy-continue-label"),
    agyContinue: document.getElementById("terminal-specified-task-agy-continue"),
    autoCompact: document.getElementById("terminal-specified-task-auto-compact"),
    groupField: document.getElementById("terminal-specified-task-group-field"),
    joinGroup: document.getElementById("terminal-specified-task-join-group"),
    group: document.getElementById("terminal-specified-task-group"),
    groupRole: document.getElementById("terminal-specified-task-group-role"),
    newGroupField: document.getElementById("terminal-specified-task-new-group-field"),
    newGroup: document.getElementById("terminal-specified-task-new-group"),
    newGroupCount: document.getElementById("terminal-specified-task-new-group-count"),
    newGroupSummary: document.getElementById("terminal-specified-task-new-group-summary"),
    newGroupConfig: document.getElementById("terminal-specified-task-new-group-config"),
    newGroupName: document.getElementById("terminal-specified-task-new-group-name"),
    newGroupPairHint: document.getElementById("terminal-specified-task-new-group-pair-hint"),
    newGroupTemplateRow: document.getElementById("terminal-specified-task-new-group-template-row"),
    newGroupRolesRow: document.getElementById("terminal-specified-task-new-group-roles-row"),
    newGroupTemplate: document.getElementById("terminal-specified-task-new-group-template"),
    newGroupSave: document.getElementById("terminal-specified-task-new-group-save"),
    newGroupRename: document.getElementById("terminal-specified-task-new-group-rename"),
    newGroupDelete: document.getElementById("terminal-specified-task-new-group-delete"),
    newGroupNameEditor: document.getElementById("terminal-specified-task-new-group-name-editor"),
    newGroupTemplateName: document.getElementById("terminal-specified-task-new-group-template-name"),
    newGroupNameConfirm: document.getElementById("terminal-specified-task-new-group-name-confirm"),
    newGroupNameCancel: document.getElementById("terminal-specified-task-new-group-name-cancel"),
    roleSuperAdmin: document.getElementById("terminal-specified-task-role-super-admin"),
    roleManager: document.getElementById("terminal-specified-task-role-manager"),
    roleExecutor: document.getElementById("terminal-specified-task-role-executor"),
    roleReviewer: document.getElementById("terminal-specified-task-role-reviewer"),
    terminalName: document.getElementById("terminal-specified-task-terminal-name"),
    terminalNameSuffixField: document.getElementById("terminal-specified-task-terminal-name-suffix-field"),
    terminalNameSuffix: document.getElementById("terminal-specified-task-terminal-name-suffix"),
    useOriginalSuffix: document.getElementById("terminal-specified-task-use-original-suffix"),
    importTitle: document.getElementById("terminal-specified-task-import-title"),
    useMessageDelivery: document.getElementById("terminal-specified-task-use-message-delivery"),
    useMessageDeliveryLabel: document.getElementById("terminal-specified-task-message-delivery-option"),
    terminalNamePreview: document.getElementById("terminal-specified-task-terminal-name-preview"),
    taskLabel: document.getElementById("terminal-specified-task-text-label"),
    status: document.getElementById("terminal-specified-task-status"),
    result: document.getElementById("terminal-specified-task-result"),
    run: document.getElementById("terminal-specified-task-run"),
    cancelTask: document.getElementById("terminal-specified-task-cancel-task"),
    close: document.getElementById("terminal-specified-task-close"),
    consultOptions: document.getElementById("terminal-specified-task-consult-options"),
    consultAgent: document.getElementById("terminal-specified-task-consult-agent"),
    consultSystemPrompt: document.getElementById("terminal-specified-task-consult-system-prompt"),
    consultOutputFile: document.getElementById("terminal-specified-task-consult-output-file"),
    consultSchemaField: document.getElementById("terminal-specified-task-consult-schema-field"),
    consultSchema: document.getElementById("terminal-specified-task-consult-schema"),
    saveProfileBtn: document.getElementById("terminal-specified-task-save-profile"),
    saveProfilePanel: document.getElementById("terminal-specified-task-save-profile-panel"),
    saveProfileName: document.getElementById("terminal-specified-task-save-profile-name"),
    saveProfileSkill: document.getElementById("terminal-specified-task-save-profile-skill"),
    saveProfileSkillsList: document.getElementById("terminal-specified-task-save-profile-skills"),
    saveProfileDesc: document.getElementById("terminal-specified-task-save-profile-desc"),
    saveProfileConfirm: document.getElementById("terminal-specified-task-save-profile-confirm"),
    saveProfileCancel: document.getElementById("terminal-specified-task-save-profile-cancel"),
    consultResultActions: document.getElementById("terminal-specified-task-consult-result-actions"),
    consultCopyResult: document.getElementById("terminal-specified-task-consult-copy-result"),
    consultSendToTerminal: document.getElementById("terminal-specified-task-consult-send-to-terminal"),
  };
}

function terminalSpecifiedTaskAgent() {
  const value = document.querySelector('input[name="terminal-specified-task-agent"]:checked')?.value;
  return terminalSpecifiedTaskAgentCommand(value)?.key || "codex";
}

function terminalSpecifiedTaskAgentCommand(agent) {
  const normalized = String(agent || "").trim().toLowerCase();
  const commands = terminalSpecifiedTaskAgentCommands.length
    ? terminalSpecifiedTaskAgentCommands
    : terminalSpecifiedTaskDefaultAgentCommands();
  return commands.find((item) => item.key === normalized) || null;
}

function terminalSpecifiedTaskCanonicalAgent(agent) {
  const normalized = String(agent || "").trim().toLowerCase().split("/").pop() || "";
  if (!normalized) return "";
  if (normalized === "antigravity") return "agy";
  if (normalized === "qodercli" || normalized === "qoderclicn") return "qoder";
  if (normalized === "cdx") return "codex";
  return normalized;
}

function terminalSpecifiedTaskAgentDisplayLabel(agent) {
  const canonical = terminalSpecifiedTaskCanonicalAgent(agent);
  const configured = terminalSpecifiedTaskAgentCommand(agent) || terminalSpecifiedTaskAgentCommand(canonical);
  if (configured?.label) {
    return configured.label;
  }
  return canonical || String(agent || "").trim();
}

function terminalSpecifiedTaskIsCrossAgentResume(selectedAgent = terminalSpecifiedTaskAgent()) {
  if (terminalSpecifiedTaskMode() !== "fixed") {
    return false;
  }
  if (terminalSpecifiedTaskSessionAction() !== "resume") {
    return false;
  }
  const sourceCanonical = terminalSpecifiedTaskCanonicalAgent(terminalSpecifiedTaskSourceAgent);
  const selectedCanonical = terminalSpecifiedTaskCanonicalAgent(selectedAgent);
  if (!sourceCanonical || !selectedCanonical) {
    return false;
  }
  const sessionId = String(terminalSpecifiedTaskDom().sessionId?.value || "").trim();
  if (!sessionId) {
    return false;
  }
  return selectedCanonical !== sourceCanonical;
}

function buildCrossAgentSessionResumePrompt(sessionId, sourceAgent, extraTask = "") {
  const id = String(sessionId || "").trim();
  const normalizedSource = terminalSpecifiedTaskCanonicalAgent(sourceAgent) || "codex";
  const basePrompt = typeof buildSessionQuestionPrompt === "function"
    ? buildSessionQuestionPrompt(id, normalizedSource)
    : `调用codex db维护skill读取${normalizedSource} session id为 ${id}并接受指令：`;
  const extra = String(extraTask || "").trim();
  return extra ? `${basePrompt}${extra}` : basePrompt;
}

function ensureTerminalSpecifiedTaskResumeModeHint(dom) {
  if (typeof document === "undefined") {
    return null;
  }
  let hint = document.getElementById("terminal-specified-task-resume-mode-hint");
  if (hint) {
    return hint;
  }
  const agentModesField = dom.form?.querySelector(".terminal-specified-task-agent-modes");
  if (!agentModesField?.parentNode || typeof document.createElement !== "function") {
    return null;
  }
  hint = document.createElement("div");
  hint.id = "terminal-specified-task-resume-mode-hint";
  hint.className = "terminal-specified-task-resume-mode-hint";
  hint.hidden = true;
  agentModesField.parentNode.insertBefore(hint, agentModesField.nextSibling);
  return hint;
}

function syncTerminalSpecifiedTaskAgentResumeHints(dom, { mode, sessionAction, selectedAgent }) {
  const agentModesField = dom.form?.querySelector?.(".terminal-specified-task-agent-modes") || null;
  const hint = ensureTerminalSpecifiedTaskResumeModeHint(dom);
  const sourceCanonical = terminalSpecifiedTaskCanonicalAgent(terminalSpecifiedTaskSourceAgent);
  const showResumeHints = mode === "fixed" && sessionAction === "resume" && Boolean(sourceCanonical);
  const isCrossAgent = showResumeHints && terminalSpecifiedTaskIsCrossAgentResume(selectedAgent);

  if (agentModesField?.classList) {
    agentModesField.classList.toggle("is-cross-agent-selected", isCrossAgent);
  }

  const labels = dom.agentList?.querySelectorAll?.("label") || [];
  labels.forEach((label) => {
    const input = label.querySelector?.('input[name="terminal-specified-task-agent"]');
    const value = String(input?.value || "").trim();
    const isSource = showResumeHints
      && Boolean(value)
      && terminalSpecifiedTaskCanonicalAgent(value) === sourceCanonical;
    const isCrossOption = showResumeHints && Boolean(value) && !isSource;
    if (label.classList) {
      label.classList.toggle("is-source-agent", isSource);
      label.classList.toggle("is-cross-agent", isCrossOption);
    }
    let badge = label.querySelector?.(".terminal-specified-task-agent-badge.is-original") || null;
    if (isSource) {
      if (!badge && typeof document?.createElement === "function" && typeof label.append === "function") {
        badge = document.createElement("span");
        badge.className = "terminal-specified-task-agent-badge is-original";
        badge.textContent = "原";
        label.append(badge);
      }
      label.title = "原会话智能体：直接原生恢复";
    } else {
      if (badge?.remove) {
        badge.remove();
      }
      label.title = isCrossOption
        ? "跨智能体接力：新开此智能体并发送提示词读取原 Session 继续"
        : "";
    }
  });

  if (hint) {
    if (!showResumeHints) {
      hint.hidden = true;
      hint.textContent = "";
      if (hint.dataset) {
        delete hint.dataset.mode;
      }
    } else {
      const sourceLabel = terminalSpecifiedTaskAgentDisplayLabel(terminalSpecifiedTaskSourceAgent);
      const targetLabel = terminalSpecifiedTaskAgentDisplayLabel(selectedAgent);
      hint.hidden = false;
      if (hint.dataset) {
        hint.dataset.mode = isCrossAgent ? "cross-agent" : "native";
      }
      hint.textContent = isCrossAgent
        ? `跨智能体接力：原会话为 ${sourceLabel}，将新开 ${targetLabel} 并发送提示词读取原 Session 继续`
        : `原生恢复：使用原智能体（${sourceLabel}）直接恢复该 Session`;
    }
  }
}

function terminalSpecifiedTaskIsExternalAgent(agent = terminalSpecifiedTaskAgent()) {
  return agent !== "codex" && agent !== "claude";
}

function terminalSpecifiedTaskHasAccounts(agent = terminalSpecifiedTaskAgent()) {
  return ["codex", "claude", "codebuddy", "devin", "agy"].includes(agent);
}

function terminalSpecifiedTaskAccountLabel(agent = terminalSpecifiedTaskAgent()) {
  switch (agent) {
    case "codex": return "Codex 账号";
    case "claude": return "Claude 账号";
    case "codebuddy": return "CodeBuddy 账号";
    case "devin": return "Devin 账号";
    case "agy": return "AGY 账号";
    default: return `${agent} 账号`;
  }
}

async function applyTerminalSpecifiedAgentAccount(agent, accountId, presetKind) {
  if (agent === "codex") {
    const kind = presetKind === "oauth" ? "oauth" : "api";
    return await requestJson(
      `/api/auth/codex-accounts/${kind}/${encodeURIComponent(accountId)}/apply`,
      { method: "PUT" },
    );
  }
  if (agent === "claude") {
    return await requestJson(
      `/api/auth/claude-presets/${encodeURIComponent(accountId)}/apply`,
      { method: "PUT" },
    );
  }
  if (agent === "codebuddy") {
    return await requestJson(
      `/api/auth/codebuddy-accounts/${encodeURIComponent(accountId)}/switch`,
      { method: "PUT" },
    );
  }
  if (agent === "devin") {
    return await requestJson(
      `/api/auth/devin-accounts/${encodeURIComponent(accountId)}/switch`,
      { method: "PUT" },
    );
  }
  if (agent === "agy") {
    return await requestJson(
      `/api/agy/presets/${encodeURIComponent(accountId)}/apply`,
      { method: "PUT" },
    );
  }
}

function terminalSpecifiedTaskAgentLaunchCommand(sessionAction, sessionId, prompt = "", inlinePrompt = true) {
  const agent = terminalSpecifiedTaskAgent();
  if (!terminalSpecifiedTaskIsExternalAgent(agent)) return "";
  const normalizedPrompt = inlinePrompt ? String(prompt || "").trim() : "";
  if (agent === "other") {
    const rawCommand = String(terminalSpecifiedTaskDom().otherCommand?.value || "").trim();
    if (!rawCommand && sessionAction !== "new") return "";
    if (sessionAction === "resume" || sessionAction === "fork") {
      const normalized = String(sessionId || "").trim();
      if (!normalized) return "";
      const quoted = shellQuoteSpecifiedPresetArgument(normalized);
      if (rawCommand.includes("{session_id}")) {
        return rawCommand.split("{session_id}").join(quoted);
      }
      return `${rawCommand} ${quoted}`.trim();
    }
    return rawCommand;
  }
  const configured = terminalSpecifiedTaskAgentCommand(agent);
  if (!configured) return "";
  if (sessionAction === "resume" || sessionAction === "fork") {
    if (agent === "agy" && sessionAction === "resume") {
      const dom = terminalSpecifiedTaskDom();
      if (dom.agyContinue?.checked) {
        return normalizedPrompt
          ? `agy -c -i ${shellQuoteSpecifiedPresetArgument(normalizedPrompt)}`
          : "agy -c";
      }
    }
    const normalized = String(sessionId || "").trim();
    const idPattern = typeof WEBCLX_EXTERNAL_AGENT_SESSION_ID_PATTERN !== "undefined"
      ? WEBCLX_EXTERNAL_AGENT_SESSION_ID_PATTERN
      : WEBCLX_AGENT_SESSION_ID_PATTERN;
    if (!idPattern.test(normalized)) return "";
    if (agent === "agy") {
      const baseCommand = `agy --conversation ${shellQuoteSpecifiedPresetArgument(normalized)}`;
      return normalizedPrompt
        ? `${baseCommand} -i ${shellQuoteSpecifiedPresetArgument(normalizedPrompt)}`
        : baseCommand;
    }
    const template = configured.resume_command || configured.new_command;
    if (!template.includes("{session_id}")) {
      return `${template} ${shellQuoteSpecifiedPresetArgument(normalized)}`.trim();
    }
    return template.split("{session_id}").join(shellQuoteSpecifiedPresetArgument(normalized));
  }
  if (agent === "agy") {
    return normalizedPrompt
      ? `agy -i ${shellQuoteSpecifiedPresetArgument(normalizedPrompt)}`
      : configured.new_command;
  }
  return configured.new_command;
}

function terminalSpecifiedTaskSetAgentCommands(commands) {
  terminalSpecifiedTaskAgentCommands = typeof normalizeTerminalAgentCommands === "function"
    ? normalizeTerminalAgentCommands(
      commands,
      terminalSpecifiedTaskDefaultAgentCommands(),
    )
    : (Array.isArray(commands) && commands.length ? commands : terminalSpecifiedTaskDefaultAgentCommands());
  const agent = terminalSpecifiedTaskAgent();
  if (!terminalSpecifiedTaskAgentCommands.some((item) => item.key === agent)) {
    const fallback = terminalSpecifiedTaskAgentCommands.find((item) => item.key === "codex")
      || terminalSpecifiedTaskAgentCommands[0];
    terminalSpecifiedTaskSelectAgent(fallback?.key || "codex");
  }
  renderTerminalSpecifiedTaskAgents();
  syncTerminalSpecifiedTaskForm();
}

function renderTerminalSpecifiedTaskAgents() {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.agentList) return;
  const currentAgent = terminalSpecifiedTaskAgent();
  dom.agentList.textContent = "";
  const commands = terminalSpecifiedTaskAgentCommands.length
    ? terminalSpecifiedTaskAgentCommands
    : terminalSpecifiedTaskDefaultAgentCommands();
  commands.forEach((command) => {
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "terminal-specified-task-agent";
    input.value = command.key;
    input.checked = command.key === currentAgent;
    const text = document.createElement("span");
    text.textContent = command.label || command.key;
    label.append(input, text);
    dom.agentList.append(label);
  });
}

const SKILL_AGENT_PROFILE_ROLES_KEY = "webclx:skill-agent-profile-roles";
const CONSULT_COLLAB_ROLE_LABELS = Object.freeze({
  super_admin: "👑 超级管理员",
  manager: "🔱 普通管理员",
  executor: "🚀 执行者",
  reviewer: "🔍 复核者",
});

function readSkillAgentProfileRoleMap() {
  try {
    const raw = localStorage.getItem(SKILL_AGENT_PROFILE_ROLES_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (e) {}
  return {};
}

const BUILTIN_CONSULT_AGENTS = [
  {
    id: "builtin_arch",
    name: "架构与性能专家",
    role: "架构师",
    system_prompt: "你是一名资深系统架构与性能优化专家，擅长并发控制、低延迟与高可靠系统设计。请针对输入的问题或代码进行深度剖析，输出严谨的架构建议。",
    output_format: "markdown",
  },
  {
    id: "builtin_review",
    name: "代码与安全审校员",
    role: "安全审校",
    system_prompt: "你是一名严苛的代码审查与安全专家。请深入审计代码中的潜在并发死锁、竞态条件、内存越界、越权风险与边缘用例，指出缺陷所在层级并给出精确的修复建议。",
    output_format: "markdown",
  },
  {
    id: "builtin_json_parser",
    name: "数据抽取与结构化转换器",
    role: "结构化专家",
    system_prompt: "你是一名结构化数据处理专家。请严格从输入中提取关键信息并按照标准 JSON 输出，不包含任何 Markdown 代码块外的闲聊或说明。",
    output_format: "json",
  },
  {
    id: "builtin_doc",
    name: "技术文档工程师",
    role: "技术作家",
    system_prompt: "你是一名资深技术文档工程师。请根据用户提供的功能、架构或源码，整理成结构严谨、术语准确、带有代码示例的 Markdown 功能说明书或接口文档。",
    output_format: "markdown",
  },
];

function buildConsultPromptFromProfile(profile) {
  const parts = [];
  if (profile.name) {
    parts.push(`你是技能体智能体「${profile.name}」${profile.agent_type ? `(${profile.agent_type})` : ""}。`);
  }
  if (profile.description) {
    parts.push(`职责定位：${profile.description}`);
  }
  if (profile.skill_name) {
    parts.push(`关联技能：${profile.skill_name}`);
  }
  if (profile.initial_task) {
    parts.push(`核心工作要求：${profile.initial_task}`);
  }
  return parts.join("\n");
}

function matchConsultApiPresetOption(presetSelect, selectorValue, matchMode = "id") {
  if (!presetSelect || !presetSelect.options || presetSelect.options.length === 0) {
    return null;
  }
  const needle = String(selectorValue || "").trim();
  const mode = String(matchMode || "id").trim().toLowerCase();
  const options = Array.from(presetSelect.options);
  if (mode === "current" || !needle) {
    return options.find((opt) => opt.dataset.active === "true") || null;
  }
  if (mode === "id") {
    return options.find((opt) => opt.value === needle) || null;
  }
  const lower = needle.toLowerCase();
  if (mode === "exact_name") {
    return options.find((opt) => String(opt.dataset.presetName || "").trim().toLowerCase() === lower) || null;
  }
  if (mode === "model") {
    return options.find((opt) => String(opt.dataset.presetModel || "").trim().toLowerCase() === lower) || null;
  }
  // unique_contains (or fallback)
  const exact = options.filter((opt) => String(opt.dataset.presetName || "").trim().toLowerCase() === lower);
  if (exact.length === 1) return exact[0];
  const contains = options.filter((opt) =>
    String(opt.dataset.presetName || "").toLowerCase().includes(lower)
    || String(opt.dataset.presetModel || "").toLowerCase().includes(lower)
    || opt.value.toLowerCase().includes(lower)
  );
  return contains.length === 1 ? contains[0] : (contains[0] || null);
}

function renderTerminalSpecifiedTaskConsultAgents(preferredAgent = "") {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.consultAgent) return;
  const currentVal = preferredAgent || dom.consultAgent.value;
  dom.consultAgent.textContent = "";
  terminalSpecifiedTaskConsultProfileMap.clear();

  const defaultOpt = document.createElement("option");
  defaultOpt.value = "";
  defaultOpt.textContent = "-- 自定义咨询 (自由输入) --";
  dom.consultAgent.append(defaultOpt);

  const roleMap = readSkillAgentProfileRoleMap();
  const customProfiles = Array.isArray(terminalSpecifiedTaskConsultProfiles)
    ? terminalSpecifiedTaskConsultProfiles
    : [];
  if (customProfiles.length > 0) {
    const customGroup = document.createElement("optgroup");
    customGroup.label = "我的技能体角色";
    customProfiles.forEach((p) => {
      const key = `profile:${p.id}`;
      const roleKey = String(roleMap[p.id] || "").trim();
      const roleLabel = CONSULT_COLLAB_ROLE_LABELS[roleKey] || "";
      const opt = document.createElement("option");
      opt.value = key;
      const meta = [p.agent_type, p.skill_name].filter(Boolean).join(" · ");
      opt.textContent = `${roleLabel ? `[${roleLabel}] ` : ""}${p.name}${meta ? ` (${meta})` : ""}`;
      opt.title = p.description || p.initial_task || p.name;
      terminalSpecifiedTaskConsultProfileMap.set(key, {
        kind: "profile",
        roleKey,
        profile: p,
        systemPrompt: buildConsultPromptFromProfile(p),
        skillName: p.skill_name || "",
        presetSelector: p.preset_selector || "",
        presetMatch: p.preset_match || "id",
        agentType: p.agent_type || "codex",
      });
      customGroup.append(opt);
    });
    dom.consultAgent.append(customGroup);
  }

  const builtinGroup = document.createElement("optgroup");
  builtinGroup.label = "内置专家角色";
  BUILTIN_CONSULT_AGENTS.forEach((b) => {
    const opt = document.createElement("option");
    opt.value = b.id;
    opt.textContent = `[${b.role}] ${b.name}`;
    terminalSpecifiedTaskConsultProfileMap.set(b.id, {
      kind: "builtin",
      builtin: b,
      systemPrompt: b.system_prompt,
      skillName: "",
      outputFormat: b.output_format,
    });
    builtinGroup.append(opt);
  });
  dom.consultAgent.append(builtinGroup);

  if (currentVal) {
    const matchedKey = resolveConsultAgentOptionKey(currentVal);
    if (matchedKey) {
      dom.consultAgent.value = matchedKey;
    }
  }
}

function resolveConsultAgentOptionKey(hint) {
  const raw = String(hint || "").trim();
  if (!raw) return "";
  if (terminalSpecifiedTaskConsultProfileMap.has(raw)) return raw;
  if (terminalSpecifiedTaskConsultProfileMap.has(`profile:${raw}`)) return `profile:${raw}`;
  const lower = raw.toLowerCase();
  for (const [key, entry] of terminalSpecifiedTaskConsultProfileMap.entries()) {
    if (entry.kind === "profile") {
      if (
        String(entry.profile.name || "").trim().toLowerCase() === lower
        || String(entry.roleKey || "").trim().toLowerCase() === lower
      ) {
        return key;
      }
    } else if (entry.kind === "builtin") {
      if (
        String(entry.builtin.name || "").trim().toLowerCase() === lower
        || String(entry.builtin.role || "").trim().toLowerCase() === lower
      ) {
        return key;
      }
    }
  }
  return "";
}

function renderConsultSaveProfileSkillsDatalist() {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.saveProfileSkillsList) return;
  dom.saveProfileSkillsList.replaceChildren();
  const list = Array.isArray(terminalSpecifiedTaskConsultSkills) ? terminalSpecifiedTaskConsultSkills : [];
  for (const item of list) {
    const name = String(item?.name || "").trim();
    if (!name || item?.disabled) continue;
    const opt = document.createElement("option");
    opt.value = name;
    if (item.description) {
      opt.label = item.description.slice(0, 80);
    }
    dom.saveProfileSkillsList.append(opt);
  }
}

async function loadTerminalSpecifiedTaskConsultAgents({ preferredAgent = "", applySelection = false } = {}) {
  try {
    const [profilesRes, skillsRes] = await Promise.all([
      requestJson("/api/agent/terminal-profiles").catch(() => ({ profiles: [] })),
      requestJson("/api/agent/skills").catch(() => ({ skills: [] })),
    ]);
    terminalSpecifiedTaskConsultProfiles = Array.isArray(profilesRes?.profiles) ? profilesRes.profiles : [];
    terminalSpecifiedTaskConsultSkills = Array.isArray(skillsRes?.skills) ? skillsRes.skills : [];
  } catch (error) {
    // 若加载失败仍保留内置专家角色，不影响用户手工输入咨询
  }
  renderTerminalSpecifiedTaskConsultAgents(preferredAgent);
  renderConsultSaveProfileSkillsDatalist();
  const dom = terminalSpecifiedTaskDom();
  if (applySelection && dom.consultAgent?.value) {
    applyConsultAgentSelection(dom.consultAgent.value);
  }
}

function applyConsultAgentSelection(selectedKey) {
  const dom = terminalSpecifiedTaskDom();
  const entry = terminalSpecifiedTaskConsultProfileMap.get(String(selectedKey || ""));
  if (!entry) {
    terminalSpecifiedTaskActiveConsultSkillName = "";
    return;
  }
  if (dom.consultSystemPrompt) {
    dom.consultSystemPrompt.value = entry.systemPrompt || "";
  }
  terminalSpecifiedTaskActiveConsultSkillName = entry.skillName || "";
  if (entry.outputFormat) {
    const fmtRadio = dom.form?.querySelector(
      `input[name="terminal-specified-task-consult-format"][value="${entry.outputFormat}"]`,
    );
    if (fmtRadio) {
      fmtRadio.checked = true;
      if (dom.consultSchemaField) {
        dom.consultSchemaField.hidden = entry.outputFormat !== "json";
      }
    }
  }
  let matchedPresetLabel = "";
  if (entry.kind === "profile" && dom.preset) {
    const matchedOpt = matchConsultApiPresetOption(
      dom.preset,
      entry.presetSelector,
      entry.presetMatch,
    );
    if (matchedOpt) {
      dom.preset.value = matchedOpt.value;
      dom.preset.title = matchedOpt.title || matchedOpt.textContent || "";
      syncTerminalSpecifiedTaskPresetPicker();
      matchedPresetLabel = matchedOpt.dataset.presetName || matchedOpt.textContent || "";
    }
    if (!terminalSpecifiedTaskConversationTransfer && entry.profile.agent_type) {
      const targetType = entry.profile.agent_type === "claude" ? "claude" : "codex";
      if (typeof terminalSpecifiedTaskSelectAgent === "function") {
        terminalSpecifiedTaskSelectAgent(targetType);
      }
    }
    if (entry.profile.cwd && !terminalSpecifiedTaskConversationTransfer && dom.workspace) {
      const existsInWorkspace = Array.from(dom.workspace.options || []).some(
        (opt) => opt.value === entry.profile.cwd,
      );
      if (existsInWorkspace) {
        dom.workspace.value = entry.profile.cwd;
      }
    }
    const statusParts = [`已切换至智能体「${entry.profile.name}」`];
    if (entry.skillName) statusParts.push(`技能: ${entry.skillName}`);
    if (matchedPresetLabel) statusParts.push(`预设: ${matchedPresetLabel}`);
    setTerminalSpecifiedTaskStatus(statusParts.join(" · "), "info");
  } else if (entry.kind === "builtin") {
    setTerminalSpecifiedTaskStatus(`已切换至内置专家「${entry.builtin.name}」`, "info");
  }
}

function terminalSpecifiedTaskSelectAgent(agent) {
  const command = terminalSpecifiedTaskAgentCommand(agent);
  const selectedKey = command?.key || "codex";
  document
    .querySelectorAll('input[name="terminal-specified-task-agent"]')
    .forEach((input) => {
      input.checked = input.value === selectedKey;
    });
  return selectedKey;
}

function terminalSpecifiedTaskMode() {
  if (typeof document?.querySelector !== "function") {
    return "fixed";
  }
  return document.querySelector('input[name="terminal-specified-task-mode"]:checked')?.value || "fixed";
}

function terminalSpecifiedTaskTemporary() {
  const dom = terminalSpecifiedTaskDom();
  if (dom.sessionOnly) {
    return dom.sessionOnly.checked === true;
  }
  const scope = document.querySelector(
    'input[name="terminal-specified-task-preset-scope"]:checked',
  )?.value;
  return scope !== "global";
}

function terminalSpecifiedTaskSelectedPresetKind() {
  const { preset } = terminalSpecifiedTaskDom();
  const selectedKind = String(preset?.selectedOptions?.[0]?.dataset?.kind || "").trim();
  if (terminalSpecifiedTaskAgent() === "claude") {
    return "claude";
  }
  return selectedKind === "oauth" ? "oauth" : "api";
}

function terminalSpecifiedTaskRawSessionAction() {
  return document.querySelector('input[name="terminal-specified-task-session-action"]:checked')?.value || "new";
}

function terminalSpecifiedTaskGroupReviewSelected() {
  return terminalSpecifiedTaskRawSessionAction() === "group_review";
}

function terminalSpecifiedTaskReviewSelected() {
  const selected = terminalSpecifiedTaskRawSessionAction();
  return selected === "review" || selected === "group_review";
}

function terminalSpecifiedTaskSessionAction() {
  const selected = terminalSpecifiedTaskRawSessionAction();
  // 复核与组群复核都是“新会话”的预填变体：启动、群组与后缀字段都沿用新会话路径。
  return (selected === "review" || selected === "group_review") ? "new" : selected;
}

function terminalSpecifiedTaskSourceExistingGroupToken(preferredGroupToken = "") {
  const groups = terminalSpecifiedTaskGroups();
  const preferred = String(preferredGroupToken || "").trim();
  if (preferred && !preferred.startsWith("pair:") && groups.some((group) => group.token === preferred)) {
    return preferred;
  }
  const sourceSession = terminalSpecifiedTaskCurrentSession();
  const sourceGroupToken = String(sourceSession?.group_token || "").trim();
  if (sourceGroupToken && groups.some((group) => group.token === sourceGroupToken)) {
    return sourceGroupToken;
  }
  return "";
}

function terminalSpecifiedTaskGroupReviewPairSession(preferredGroupToken = "") {
  if (!terminalSpecifiedTaskGroupReviewSelected()) {
    return null;
  }
  if (terminalSpecifiedTaskSourceExistingGroupToken(preferredGroupToken)) {
    return null;
  }
  const sourceSession = terminalSpecifiedTaskCurrentSession();
  return String(sourceSession?.id || "").trim() ? sourceSession : null;
}

function terminalSpecifiedTaskIsPairedGroupReviewSelfGroup() {
  return Boolean(
    terminalSpecifiedTaskCreateGroup()
    && terminalSpecifiedTaskGroupReviewPairSession(),
  );
}

function terminalSpecifiedTaskReviewGroupToken(preferredGroupToken = "") {
  const existingGroupToken = terminalSpecifiedTaskSourceExistingGroupToken(preferredGroupToken);
  if (existingGroupToken) {
    return existingGroupToken;
  }
  const preferred = String(preferredGroupToken || "").trim();
  if (preferred.startsWith("pair:")) {
    return preferred;
  }
  const sourceSession = terminalSpecifiedTaskCurrentSession();
  const sourceSessionId = String(sourceSession?.id || "").trim();
  return sourceSessionId ? `pair:${sourceSessionId}` : "";
}

function terminalSpecifiedTaskReviewSourceTerminalName() {
  const { terminalName } = terminalSpecifiedTaskDom();
  return String(terminalName?.value ?? terminalSpecifiedTaskSourceName ?? "").trim()
    || String(terminalSpecifiedTaskSourceName || "").trim();
}

// 终端名含下划线与编号，写入提示词时用引号界定，避免被误读为 Markdown 或普通语句。
function terminalSpecifiedTaskBuildReviewPrompt(sourceTerminalName = "", sourceSessionId = "") {
  const normalizedName = String(sourceTerminalName || "").trim();
  const normalizedId = String(sourceSessionId || "").trim();
  const targetLabel = normalizedName
    ? `终端「${normalizedName}」${normalizedId ? `（session_id: ${normalizedId}）` : ""}`
    : (normalizedId ? `终端（session_id: ${normalizedId}）` : "当前原终端");
  const replyTarget = normalizedName
    ? `终端「${normalizedName}」${normalizedId ? `（${normalizedId}）` : ""}`
    : (normalizedId ? `终端 ${normalizedId}` : "原终端");
  return [
    `请作为独立复核者，复核${targetLabel}近期完成的工作内容、代码改动、边界条件与验证结果：`,
    "1. 核查实现是否真正解决根因、是否存在逻辑漏洞、回归风险或未覆盖的边界场景；",
    "2. 核查验证证据是否充分、真实到达断言；",
    `3. 复核完成后，请务必将复核结论（通过 / 发现的问题与具体修改建议）通过终端消息（webclx-terminal-message）发回${replyTarget}。`,
  ].join("\n");
}

function terminalSpecifiedTaskSetQuestionSessionId(sessionId) {
  terminalSpecifiedTaskQuestionSessionId = String(sessionId || "").trim();
  const dom = terminalSpecifiedTaskDom();
  if (dom.terminalNameSuffix && !dom.terminalNameSuffix.value.trim()) {
    dom.terminalNameSuffix.value = "调用skill读取codex session并回答问题";
  }
  syncTerminalSpecifiedTaskImportedTitle();
}

// 会话动作选中“复核”或“组群复核”时生成复核提示词与默认后缀；
// 选中“组群复核”时：若被复核终端已在群组中则自动勾选“加入当前群组”并锁定该群组；
// 若双方均无群组则自动勾选“自组群”并与被复核终端组成新群组；切走时清理未改动自动态。
function terminalSpecifiedTaskSyncReviewSelection({ initialTask, defaultGroupToken } = {}) {
  const dom = terminalSpecifiedTaskDom();
  if (terminalSpecifiedTaskReviewSelected()) {
    const prompt = String(initialTask ?? "").trim()
      || (typeof buildTerminalReviewPrompt === "function"
        ? buildTerminalReviewPrompt(
          terminalSpecifiedTaskReviewSourceTerminalName(),
          String(state?.activeSessionId || "").trim(),
        )
        : terminalSpecifiedTaskBuildReviewPrompt(
          terminalSpecifiedTaskReviewSourceTerminalName(),
          String(state?.activeSessionId || "").trim(),
        ));
    if (dom.terminalNameSuffix) {
      dom.terminalNameSuffix.value = terminalSpecifiedTaskReviewNameSuffix(
        terminalSpecifiedTaskReviewSourceTerminalName(),
        dom.terminalNameSuffix.value,
      );
    }
    const currentTask = String(dom.task?.value || "").trim();
    if (dom.task && (!currentTask || currentTask === terminalSpecifiedTaskReviewPrompt)) {
      dom.task.value = prompt;
    }
    terminalSpecifiedTaskReviewPrompt = prompt;
    if (
      dom.groupRole
      && Array.from(dom.groupRole.options || []).some((option) => option.value === "reviewer")
    ) {
      dom.groupRole.value = "reviewer";
    }
    if (terminalSpecifiedTaskGroupReviewSelected()) {
      const existingGroupToken = terminalSpecifiedTaskSourceExistingGroupToken(defaultGroupToken);
      const pairSession = existingGroupToken
        ? null
        : terminalSpecifiedTaskGroupReviewPairSession(defaultGroupToken);
      if (existingGroupToken) {
        if (dom.newGroup?.checked) {
          dom.newGroup.checked = false;
        }
        terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
        if (dom.group && dom.joinGroup) {
          renderTerminalSpecifiedTaskGroupChoices();
          if (Array.from(dom.group.options || []).some((option) => option.value === existingGroupToken)) {
            dom.group.value = existingGroupToken;
            if (dom.joinGroup.checked !== true) {
              dom.joinGroup.checked = true;
              terminalSpecifiedTaskGroupReviewAutoJoined = true;
            }
          }
        }
      } else if (pairSession) {
        if (dom.joinGroup?.checked) {
          dom.joinGroup.checked = false;
        }
        terminalSpecifiedTaskGroupReviewAutoJoined = false;
        if (dom.newGroup) {
          if (dom.newGroup.checked !== true) {
            dom.newGroup.checked = true;
            terminalSpecifiedTaskGroupReviewAutoNewGroup = true;
            if (dom.newGroupCount) {
              dom.newGroupCount.value = "2";
            }
          } else if (dom.newGroupCount) {
            const parsedCount = Number.parseInt(dom.newGroupCount.value, 10);
            if (!Number.isFinite(parsedCount) || parsedCount < 2 || parsedCount > 8) {
              dom.newGroupCount.value = "2";
            }
          }
        } else if (dom.group && dom.joinGroup) {
          renderTerminalSpecifiedTaskGroupChoices();
          const pairToken = `pair:${pairSession.id}`;
          if (Array.from(dom.group.options || []).some((option) => option.value === pairToken)) {
            dom.group.value = pairToken;
            if (dom.joinGroup.checked !== true) {
              dom.joinGroup.checked = true;
              terminalSpecifiedTaskGroupReviewAutoJoined = true;
            }
          }
        }
      }
    } else {
      if (terminalSpecifiedTaskGroupReviewAutoJoined && dom.joinGroup) {
        dom.joinGroup.checked = false;
        terminalSpecifiedTaskGroupReviewAutoJoined = false;
      }
      if (terminalSpecifiedTaskGroupReviewAutoNewGroup && dom.newGroup) {
        dom.newGroup.checked = false;
        terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
      }
    }
  } else {
    if (terminalSpecifiedTaskReviewPrompt) {
      const currentTask = String(dom.task?.value || "").trim();
      // 导入标题会在任务末尾追加后缀行，比对时把它一并视为未改动。
      const taskWithImportedTitle = terminalSpecifiedTaskImportedTitle
        ? `${terminalSpecifiedTaskReviewPrompt}\n${terminalSpecifiedTaskImportedTitle}`
        : "";
      if (
        dom.task
        && (currentTask === terminalSpecifiedTaskReviewPrompt || currentTask === taskWithImportedTitle)
      ) {
        dom.task.value = terminalSpecifiedTaskImportedTitle;
      }
      terminalSpecifiedTaskReviewPrompt = "";
    }
    if (terminalSpecifiedTaskGroupReviewAutoJoined && dom.joinGroup) {
      dom.joinGroup.checked = false;
      terminalSpecifiedTaskGroupReviewAutoJoined = false;
    }
    if (terminalSpecifiedTaskGroupReviewAutoNewGroup && dom.newGroup) {
      dom.newGroup.checked = false;
      terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
    }
  }
  syncTerminalSpecifiedTaskImportedTitle();
  renderTerminalSpecifiedTaskTerminalNamePreview();
  renderTerminalSpecifiedTaskNewGroupPairHint(dom);
  renderTerminalSpecifiedTaskNewGroupSummary();
}

function terminalCodexTaskStatusLabel(status) {
  return {
    queued: "排队中",
    applying_preset: "正在应用指定预设",
    starting: "正在启动",
    running: "执行中",
    collecting: "正在整理结果",
    succeeded: "已完成",
    failed: "失败",
    timed_out: "超时",
    cancelled: "已取消",
  }[status] || String(status || "未知");
}

function terminalSpecifiedTaskCurrentSession() {
  return state.sessions.find((item) => item.id === state.activeSessionId) || null;
}

function terminalSpecifiedTaskCurrentPath() {
  const session = terminalSpecifiedTaskCurrentSession();
  return session ? terminalSpecifiedTaskSessionPath(session) : state.currentPath;
}

function terminalSpecifiedTaskResolveWorkspacePath(pathValue) {
  const rawPath = String(pathValue || "").trim();
  if (rawPath.startsWith("/")) {
    return terminalSpecifiedTaskDisplayPath(rawPath);
  }
  const baseParts = String(state.workspaceDir || "")
    .split("/")
    .filter(Boolean);
  String(rawPath || state.currentPath || "")
    .split("/")
    .filter(Boolean)
    .forEach((part) => {
      if (part === ".") {
        return;
      }
      if (part === "..") {
        baseParts.pop();
        return;
      }
      baseParts.push(part);
    });
  return `/${baseParts.join("/")}` || "/";
}

// Workspace visits and terminal opens are separate persisted recency sources.
let terminalSpecifiedTaskWorkspaceSessions = null;
let terminalSpecifiedTaskWorkspaceArchives = null;
let terminalSpecifiedTaskWorkspaceConversations = null;
let terminalSpecifiedTaskWorkspaceRefreshToken = 0;
let terminalSpecifiedTaskWorkspaceRecordQueue = Promise.resolve();
const terminalSpecifiedTaskWorkspacePendingRecords = new Map();
let terminalSpecifiedTaskWorkspaceInFlightRecords = new Map();
const TERMINAL_SPECIFIED_TASK_SUPPLEMENT_TIMEOUT_MS = 600;
const TERMINAL_SPECIFIED_TASK_MAX_WORKSPACE_HISTORY = 50;

function terminalSpecifiedTaskTimestamp(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

function terminalSpecifiedTaskMaxWorkspaceHistoryItems() {
  return typeof MAX_WORKSPACE_HISTORY_ITEMS === "number" && MAX_WORKSPACE_HISTORY_ITEMS > 0
    ? MAX_WORKSPACE_HISTORY_ITEMS
    : TERMINAL_SPECIFIED_TASK_MAX_WORKSPACE_HISTORY;
}

function terminalSpecifiedTaskNormalizeWorkspaceHistoryEntries(items) {
  const byPath = new Map();
  (Array.isArray(items) ? items : []).forEach((item) => {
    const rawPath = typeof item === "string" ? item : item?.path;
    if (typeof rawPath !== "string" || !rawPath.trim()) return;
    const resolved = terminalSpecifiedTaskResolveWorkspacePath(rawPath);
    if (!resolved) return;
    const ts = terminalSpecifiedTaskTimestamp(typeof item === "string" ? 0 : item?.last_opened_at);
    byPath.set(resolved, Math.max(byPath.get(resolved) || 0, ts));
  });
  return [...byPath.entries()]
    .map(([path, last_opened_at]) => ({ path, last_opened_at }))
    .sort((left, right) => right.last_opened_at - left.last_opened_at || left.path.localeCompare(right.path))
    .slice(0, terminalSpecifiedTaskMaxWorkspaceHistoryItems());
}

function terminalSpecifiedTaskIsWithinWorkspaceDir(pathValue) {
  const workspaceDir = typeof state === "object" && state ? String(state.workspaceDir || "").trim() : "";
  if (!workspaceDir) return false;
  const root = terminalSpecifiedTaskResolveWorkspacePath(workspaceDir);
  if (!root || root === "/") return false;
  const candidate = terminalSpecifiedTaskResolveWorkspacePath(pathValue);
  if (candidate !== root && !candidate.startsWith(`${root}/`)) {
    return false;
  }
  const relative = candidate === root ? "" : candidate.slice(root.length + 1);
  if (!relative) return true;
  const segments = relative.split("/").filter(Boolean);
  return !segments.some((segment) => segment.startsWith(".") || segment === "worktrees");
}

function terminalSpecifiedTaskMergePendingWorkspaceHistory(items) {
  const pendingEntries = [
    ...terminalSpecifiedTaskWorkspaceInFlightRecords.entries(),
    ...terminalSpecifiedTaskWorkspacePendingRecords.entries(),
  ].map(([path, last_opened_at]) => ({ path, last_opened_at }));
  return terminalSpecifiedTaskNormalizeWorkspaceHistoryEntries([
    ...(Array.isArray(items) ? items : []),
    ...pendingEntries,
  ]);
}

function recordTerminalWorkspaceHistory(pathValue, timestampMs = Date.now(), options = {}) {
  const rawPath = String(pathValue || "").trim();
  if (!rawPath) return Promise.resolve(false);
  const ts = terminalSpecifiedTaskTimestamp(timestampMs);
  if (!ts) return Promise.resolve(false);
  const resolvedPath = terminalSpecifiedTaskResolveWorkspacePath(rawPath);
  if (!resolvedPath) return Promise.resolve(false);

  terminalSpecifiedTaskWorkspacePendingRecords.set(
    resolvedPath,
    Math.max(terminalSpecifiedTaskWorkspacePendingRecords.get(resolvedPath) || 0, ts),
  );
  if (typeof state === "object" && state) {
    state.workspaceHistory = terminalSpecifiedTaskNormalizeWorkspaceHistoryEntries([
      ...(Array.isArray(state.workspaceHistory) ? state.workspaceHistory : []),
      { path: resolvedPath, last_opened_at: ts },
    ]);
  }
  if (options.persist === false || typeof requestJson !== "function") {
    return Promise.resolve(true);
  }

  const runPersist = async () => {
    if (terminalSpecifiedTaskWorkspacePendingRecords.size === 0) {
      return true;
    }
    const batch = new Map(terminalSpecifiedTaskWorkspacePendingRecords);
    terminalSpecifiedTaskWorkspacePendingRecords.clear();
    terminalSpecifiedTaskWorkspaceInFlightRecords = batch;
    const batchEntries = [...batch.entries()].map(([path, last_opened_at]) => ({ path, last_opened_at }));

    try {
      let serverHistory = null;
      try {
        const latest = await requestJson("/api/settings");
        if (typeof state === "object" && state && typeof latest?.workspace_dir === "string" && latest.workspace_dir.trim()) {
          state.workspaceDir = latest.workspace_dir;
        }
        if (Array.isArray(latest?.workspace_history)) {
          serverHistory = latest.workspace_history;
        }
      } catch {
        // Fall back to known in-memory history when settings fetch fails.
      }

      const baseHistory = serverHistory !== null
        ? serverHistory
        : (typeof state === "object" && state && Array.isArray(state.workspaceHistory) ? state.workspaceHistory : []);
      const normalizedBase = terminalSpecifiedTaskNormalizeWorkspaceHistoryEntries(baseHistory);
      const baseMap = new Map(normalizedBase.map((item) => [item.path, item.last_opened_at]));
      const alreadyCovered = batchEntries.every(
        (entry) => (baseMap.get(entry.path) || 0) >= entry.last_opened_at,
      );
      if (alreadyCovered) {
        terminalSpecifiedTaskWorkspaceInFlightRecords = new Map();
        if (typeof state === "object" && state && serverHistory !== null) {
          state.workspaceHistory = terminalSpecifiedTaskMergePendingWorkspaceHistory(normalizedBase);
        }
        return true;
      }

      const nextHistory = terminalSpecifiedTaskNormalizeWorkspaceHistoryEntries([
        ...baseHistory,
        ...batchEntries,
      ]);
      const saved = await requestJson("/api/settings", {
        method: "PUT",
        keepalive: true,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          workspace_history: nextHistory,
        }),
      });
      const persisted = Array.isArray(saved?.workspace_history)
        ? saved.workspace_history
        : nextHistory;
      terminalSpecifiedTaskWorkspaceInFlightRecords = new Map();
      if (typeof state === "object" && state) {
        state.workspaceHistory = terminalSpecifiedTaskMergePendingWorkspaceHistory(persisted);
      }
      return true;
    } catch (error) {
      console.warn("保存工作目录最近使用记录失败", error);
      return false;
    } finally {
      terminalSpecifiedTaskWorkspaceInFlightRecords = new Map();
    }
  };

  const nextTask = terminalSpecifiedTaskWorkspaceRecordQueue.then(runPersist, runPersist);
  terminalSpecifiedTaskWorkspaceRecordQueue = nextTask.catch(() => false);
  return nextTask;
}

async function refreshTerminalSpecifiedTaskWorkspaceHistory() {
  if (typeof requestJson !== "function") return;
  const token = ++terminalSpecifiedTaskWorkspaceRefreshToken;
  let returned = false;

  const settingsPromise = requestJson("/api/settings");
  const sessionsPromise = requestJson("/api/terminal/sessions?all=true&history=true");
  const archivesPromise = requestJson("/api/terminal/resume-archives");
  const conversationsPromise = requestJson("/api/terminal/codex-conversations?recent_days=7");

  const maybeRerenderAfterSupplement = () => {
    if (!returned || token !== terminalSpecifiedTaskWorkspaceRefreshToken) return;
    if (typeof document === "undefined" || typeof terminalSpecifiedTaskDom !== "function" || typeof renderTerminalSpecifiedTaskWorkspaceChoices !== "function") {
      return;
    }
    const dom = terminalSpecifiedTaskDom();
    if (dom?.dialog?.open && document.activeElement !== dom.workspace) {
      renderTerminalSpecifiedTaskWorkspaceChoices();
    }
  };

  const trackedArchives = Promise.resolve(archivesPromise).then(
    (value) => {
      if (token !== terminalSpecifiedTaskWorkspaceRefreshToken) return;
      if (Array.isArray(value?.archives)) {
        terminalSpecifiedTaskWorkspaceArchives = value.archives;
        maybeRerenderAfterSupplement();
      }
    },
    (reason) => {
      if (token !== terminalSpecifiedTaskWorkspaceRefreshToken) return;
      console.warn("刷新新开工作目录最近使用记录失败", reason);
    },
  );

  const trackedConversations = Promise.resolve(conversationsPromise).then(
    (value) => {
      if (token !== terminalSpecifiedTaskWorkspaceRefreshToken) return;
      if (Array.isArray(value?.conversations)) {
        terminalSpecifiedTaskWorkspaceConversations = value.conversations;
        maybeRerenderAfterSupplement();
      }
    },
    (reason) => {
      if (token !== terminalSpecifiedTaskWorkspaceRefreshToken) return;
      console.warn("刷新新开工作目录最近使用记录失败", reason);
    },
  );

  const coreResults = await Promise.allSettled([settingsPromise, sessionsPromise]);
  if (token !== terminalSpecifiedTaskWorkspaceRefreshToken) return;

  if (coreResults[0].status === "fulfilled") {
    const settingsValue = coreResults[0].value;
    if (typeof settingsValue?.workspace_dir === "string" && settingsValue.workspace_dir.trim()) {
      state.workspaceDir = settingsValue.workspace_dir;
    }
    if (Array.isArray(settingsValue?.workspace_history)) {
      state.workspaceHistory = terminalSpecifiedTaskMergePendingWorkspaceHistory(
        settingsValue.workspace_history,
      );
    }
  } else {
    console.warn("刷新新开工作目录最近使用记录失败", coreResults[0].reason);
  }

  if (coreResults[1].status === "fulfilled") {
    if (Array.isArray(coreResults[1].value?.sessions)) {
      terminalSpecifiedTaskWorkspaceSessions = coreResults[1].value.sessions;
    }
  } else {
    terminalSpecifiedTaskWorkspaceSessions = null;
    console.warn("刷新新开工作目录最近使用记录失败", coreResults[1].reason);
  }

  const supplementAll = Promise.allSettled([trackedArchives, trackedConversations]);
  if (typeof setTimeout === "function" && typeof clearTimeout === "function") {
    let timerId = null;
    const deadline = new Promise((resolve) => {
      timerId = setTimeout(resolve, TERMINAL_SPECIFIED_TASK_SUPPLEMENT_TIMEOUT_MS);
      if (timerId && typeof timerId.unref === "function") {
        timerId.unref();
      }
    });
    try {
      await Promise.race([
        supplementAll.finally(() => {
          if (timerId !== null) {
            clearTimeout(timerId);
            timerId = null;
          }
        }),
        deadline,
      ]);
    } finally {
      if (timerId !== null) {
        clearTimeout(timerId);
        timerId = null;
      }
    }
  } else {
    await supplementAll;
  }
  returned = true;
}

function terminalSpecifiedTaskWorkspaceChoices(sourcePath) {
  const pinnedPath = terminalSpecifiedTaskResolveWorkspacePath(sourcePath || terminalSpecifiedTaskCurrentPath());
  const byPath = new Map();
  const append = (pathValue, lastOpenedAt = 0) => {
    if (typeof pathValue !== "string" || !pathValue.trim()) return;
    const path = terminalSpecifiedTaskResolveWorkspacePath(pathValue);
    if (!path) return;
    byPath.set(path, Math.max(byPath.get(path) || 0, terminalSpecifiedTaskTimestamp(lastOpenedAt)));
  };

  (Array.isArray(state?.workspaceHistory) ? state.workspaceHistory : []).forEach((item) => {
    append(typeof item === "string" ? item : item?.path, item?.last_opened_at);
  });

  terminalSpecifiedTaskWorkspaceInFlightRecords.forEach((ts, path) => {
    append(path, ts);
  });

  terminalSpecifiedTaskWorkspacePendingRecords.forEach((ts, path) => {
    append(path, ts);
  });

  const appendSession = (session) => {
    if (!session || typeof session !== "object") return;
    const displayPath = typeof session.display_path === "string" ? session.display_path.trim() : "";
    const path = displayPath.startsWith("/")
      ? displayPath
      : (terminalSpecifiedTaskSessionPath(session) || state?.workspaceDir);
    const ts = Math.max(
      terminalSpecifiedTaskTimestamp(session.last_opened_at),
      terminalSpecifiedTaskTimestamp(session.created_at),
    );
    append(path, ts);
  };
  if (Array.isArray(terminalSpecifiedTaskWorkspaceSessions)) {
    terminalSpecifiedTaskWorkspaceSessions.forEach(appendSession);
  }
  if (Array.isArray(state?.sessions)) {
    state.sessions.forEach(appendSession);
  }

  const archives = Array.isArray(terminalSpecifiedTaskWorkspaceArchives)
    ? terminalSpecifiedTaskWorkspaceArchives
    : (Array.isArray(state?.terminalArchives) ? state.terminalArchives : []);
  archives.forEach((archive) => {
    if (!archive || typeof archive !== "object") return;
    const rawCwd = typeof archive.cwd === "string"
      ? archive.cwd.trim()
      : (typeof archive.working_dir === "string" ? archive.working_dir.trim() : "");
    const path = rawCwd || (archive.cwd === "" ? String(state?.workspaceDir || "").trim() : "");
    if (!path) return;
    const ts = Math.max(
      terminalSpecifiedTaskTimestamp(archive.last_used_at),
      terminalSpecifiedTaskTimestamp(archive.updated_at),
      terminalSpecifiedTaskTimestamp(archive.created_at),
    );
    append(path, ts);
  });

  const conversations = Array.isArray(terminalSpecifiedTaskWorkspaceConversations)
    ? terminalSpecifiedTaskWorkspaceConversations
    : (Array.isArray(state?.codexConversations) ? state.codexConversations : []);
  conversations.forEach((conversation) => {
    if (!conversation || typeof conversation !== "object") return;
    const rawCwd = String(conversation.cwd || "").trim().replace(/^file:\/\//, "");
    if (!rawCwd || !terminalSpecifiedTaskIsWithinWorkspaceDir(rawCwd)) return;
    const ts = Math.max(
      terminalSpecifiedTaskTimestamp(conversation.updated_at),
      terminalSpecifiedTaskTimestamp(conversation.created_at),
    );
    append(rawCwd, ts);
  });

  // Selection is preserved by the renderer, independently of sorting.
  append(sourcePath || terminalSpecifiedTaskCurrentPath() || state?.workspaceDir);
  return [...byPath.entries()]
    .sort((left, right) => Number(right[0] === pinnedPath) - Number(left[0] === pinnedPath) || right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([path]) => path);
}

function terminalSpecifiedTaskWorkspaceLabel(pathValue) {
  const path = terminalSpecifiedTaskResolveWorkspacePath(pathValue);
  const name = path.split("/").filter(Boolean).pop() || "/";
  return `${name} · ${path}`;
}

function terminalSpecifiedTaskFavoriteChoices() {
  const seen = new Set();
  return (Array.isArray(state.favoritePaths) ? state.favoritePaths : [])
    .filter((item) => typeof item === "string" || !item?.kind || item.kind === "dir")
    .map((item) => terminalSpecifiedTaskResolveWorkspacePath(
      typeof item === "string" ? item : item?.path,
    ))
    .filter((path) => {
      if (!path || seen.has(path)) {
        return false;
      }
      seen.add(path);
      return true;
    });
}

function terminalSpecifiedTaskGroups() {
  if (typeof terminalMessageGroups !== "function") return [];
  return terminalMessageGroups(state.sessions);
}

function renderTerminalSpecifiedTaskGroupChoices() {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.group) return;
  const groups = terminalSpecifiedTaskGroups();
  const currentSession = typeof terminalSpecifiedTaskCurrentSession === "function"
    ? terminalSpecifiedTaskCurrentSession()
    : null;
  const pairSessionId = String(currentSession?.id || "").trim();
  const sourceGroupToken = String(currentSession?.group_token || "").trim();
  const hasCurrentGroup = Boolean(
    sourceGroupToken && groups.some((group) => group.token === sourceGroupToken),
  );
  const canPairCurrent = Boolean(pairSessionId && !hasCurrentGroup);
  const selectedToken = String(dom.group.value || "");
  dom.group.replaceChildren();
  const empty = document.createElement("option");
  empty.value = "";
  empty.textContent = (groups.length || canPairCurrent) ? "选择当前群组" : "没有可用群组";
  dom.group.append(empty);
  if (canPairCurrent) {
    const pairOption = document.createElement("option");
    pairOption.value = `pair:${pairSessionId}`;
    pairOption.textContent = `与当前终端组群（${currentSession.name || pairSessionId}）`;
    dom.group.append(pairOption);
  }
  groups.forEach((group) => {
    const option = document.createElement("option");
    option.value = group.token;
    option.textContent = `${terminalMessageGroupLabel(group)}（${group.members.length}）`;
    dom.group.append(option);
  });
  const optionValues = Array.from(dom.group.options || []).map((option) => option.value);
  dom.group.value = selectedToken && optionValues.includes(selectedToken)
    ? selectedToken
    : (dom.group.options[1]?.value || "");
}

function renderTerminalSpecifiedTaskFavoriteChoices() {
  const { favorite } = terminalSpecifiedTaskDom();
  if (!favorite) {
    return;
  }
  favorite.replaceChildren();
  const paths = terminalSpecifiedTaskFavoriteChoices();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = paths.length > 0 ? "跳转收藏" : "暂无收藏路径";
  favorite.append(placeholder);
  paths.forEach((path) => {
    const option = document.createElement("option");
    option.value = path;
    option.textContent = path;
    option.title = path;
    favorite.append(option);
  });
  favorite.value = "";
}

function renderTerminalSpecifiedTaskWorkspaceChoices() {
  const { workspace } = terminalSpecifiedTaskDom();
  if (!workspace) {
    return;
  }
  const selectedPath = terminalSpecifiedTaskResolveWorkspacePath(
    terminalSpecifiedTaskSourcePath || terminalSpecifiedTaskCurrentPath(),
  );
  workspace.replaceChildren();
  terminalSpecifiedTaskWorkspaceChoices(selectedPath).forEach((path) => {
    const option = document.createElement("option");
    option.value = path;
    option.textContent = terminalSpecifiedTaskWorkspaceLabel(path);
    option.title = path;
    option.selected = path === selectedPath;
    workspace.append(option);
  });
}

async function setTerminalSpecifiedTaskSourcePath(pathValue) {
  const displayPath = terminalSpecifiedTaskDisplayPath(pathValue);
  terminalSpecifiedTaskSourcePath = terminalSpecifiedTaskResolveWorkspacePath(pathValue);
  const requestToken = ++terminalSpecifiedTaskNamingRequestToken;
  terminalSpecifiedTaskNamingPath = terminalSpecifiedTaskSourcePath;
  terminalSpecifiedTaskNamingSessions = null;
  terminalSpecifiedTaskNamingLoading = typeof requestJson === "function";
  const dom = terminalSpecifiedTaskDom();
  if (dom.path) {
    dom.path.textContent = displayPath;
  }
  if (dom.workspace) {
    const hasOption = Array.from(dom.workspace.options || []).some(
      (option) => option.value === terminalSpecifiedTaskSourcePath,
    );
    if (!hasOption) {
      renderTerminalSpecifiedTaskWorkspaceChoices();
    }
    dom.workspace.value = terminalSpecifiedTaskSourcePath;
  }
  renderTerminalSpecifiedTaskTerminalNamePreview();
  if (!terminalSpecifiedTaskNamingLoading) {
    return;
  }
  try {
    const relativePath = terminalSpecifiedTaskRelativeBrowsePath(terminalSpecifiedTaskSourcePath);
    const response = await requestJson(
      `/api/terminal/sessions?path=${encodeURIComponent(relativePath)}`,
    );
    if (
      requestToken !== terminalSpecifiedTaskNamingRequestToken
      || terminalSpecifiedTaskNamingPath !== terminalSpecifiedTaskSourcePath
    ) {
      return;
    }
    terminalSpecifiedTaskNamingSessions = Array.isArray(response?.sessions)
      ? response.sessions.slice()
      : [];
  } catch {
    if (requestToken !== terminalSpecifiedTaskNamingRequestToken) {
      return;
    }
    terminalSpecifiedTaskNamingSessions = null;
  } finally {
    if (requestToken === terminalSpecifiedTaskNamingRequestToken) {
      terminalSpecifiedTaskNamingLoading = false;
      renderTerminalSpecifiedTaskTerminalNamePreview();
    }
  }
}

function terminalSpecifiedTaskRelativeBrowsePath(pathValue) {
  const target = terminalSpecifiedTaskResolveWorkspacePath(pathValue)
    .split("/")
    .filter(Boolean);
  const base = terminalSpecifiedTaskResolveWorkspacePath(state.workspaceDir)
    .split("/")
    .filter(Boolean);
  let commonLength = 0;
  while (
    commonLength < base.length
    && commonLength < target.length
    && base[commonLength] === target[commonLength]
  ) {
    commonLength += 1;
  }
  return [
    ...new Array(base.length - commonLength).fill(".."),
    ...target.slice(commonLength),
  ].join("/");
}

function terminalSpecifiedTaskPathRow(label, path, kind) {
  const row = document.createElement("button");
  row.className = "path-browse-dialog-entry";
  row.type = "button";
  row.dataset.kind = kind;
  row.dataset.path = path;
  const icon = document.createElement("span");
  icon.className = "path-browse-dialog-entry-icon";
  icon.textContent = kind === "parent" ? "↑" : "/";
  const text = document.createElement("span");
  text.textContent = label;
  row.append(icon, text);
  row.addEventListener("click", () => loadTerminalSpecifiedTaskBrowsePath(path));
  return row;
}

async function loadTerminalSpecifiedTaskBrowsePath(pathValue, fallbackToDefault = false) {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.pathBody) {
    return;
  }
  const requestPath = String(pathValue || "").startsWith("/")
    ? terminalSpecifiedTaskRelativeBrowsePath(pathValue)
    : String(pathValue || "");
  terminalSpecifiedTaskBrowseDisplayPath = "";
  if (dom.pathSelected) dom.pathSelected.textContent = "";
  dom.pathBody.textContent = "加载中…";
  try {
    const query = requestPath ? `?path=${encodeURIComponent(requestPath)}` : "";
    const directory = await requestJson(`/api/entries${query}`);
    terminalSpecifiedTaskBrowsePath = String(directory?.path || "");
    terminalSpecifiedTaskBrowseDisplayPath = String(
      directory?.display_path || terminalSpecifiedTaskResolveWorkspacePath(requestPath),
    );
    delete dom.pathBody.dataset.tone;
    if (dom.pathInput) {
      dom.pathInput.value = terminalSpecifiedTaskBrowseDisplayPath;
    }
    if (dom.pathSelected) {
      dom.pathSelected.textContent = terminalSpecifiedTaskBrowseDisplayPath;
    }
    dom.pathBody.replaceChildren();
    if (directory?.parent_path !== null && directory?.parent_path !== undefined) {
      dom.pathBody.append(
        terminalSpecifiedTaskPathRow("..", String(directory.parent_path || ""), "parent"),
      );
    }
    const directories = (Array.isArray(directory?.entries) ? directory.entries : [])
      .filter((entry) => entry?.kind === "dir");
    if (directories.length === 0) {
      const empty = document.createElement("div");
      empty.className = "meta-text terminal-specified-task-path-empty";
      empty.textContent = "此目录下没有子目录。";
      dom.pathBody.append(empty);
      return;
    }
    directories.forEach((entry) => {
      dom.pathBody.append(
        terminalSpecifiedTaskPathRow(String(entry.name || entry.path), String(entry.path || ""), "dir"),
      );
    });
  } catch (error) {
    if (fallbackToDefault && requestPath && /(?:路径|目录)不存在/.test(String(error?.message || error))) {
      return loadTerminalSpecifiedTaskBrowsePath("");
    }
    dom.pathBody.textContent = `读取目录失败：${error?.message || error}`;
    dom.pathBody.dataset.tone = "warn";
  }
}

function openTerminalSpecifiedTaskPathDialog() {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.pathDialog) {
    return;
  }
  terminalSpecifiedTaskBrowsePath = "";
  terminalSpecifiedTaskBrowseDisplayPath = terminalSpecifiedTaskSourcePath;
  dom.pathDialog.showModal();
  return loadTerminalSpecifiedTaskBrowsePath(terminalSpecifiedTaskSourcePath, true);
}

function closeTerminalSpecifiedTaskPathDialog() {
  const { pathDialog, workspaceBrowse } = terminalSpecifiedTaskDom();
  if (pathDialog?.open) {
    pathDialog.close();
  }
  workspaceBrowse?.focus?.({ preventScroll: true });
}

function terminalSpecifiedTaskAutoNameIndices(name) {
  const indices = [];
  const pattern = /[_#](\d+)(?=$|[\s_])/g;
  const normalized = String(name || "");
  let match;
  while ((match = pattern.exec(normalized)) !== null) {
    const index = Number(match[1]);
    if (Number.isSafeInteger(index) && index > 0) {
      indices.push(index);
    }
  }
  return indices;
}

function terminalSpecifiedTaskAutoNamePreview() {
  const targetPath = terminalSpecifiedTaskNormalizePath(
    terminalSpecifiedTaskSourcePath || terminalSpecifiedTaskCurrentPath(),
  );
  if (terminalSpecifiedTaskNamingPath === targetPath && terminalSpecifiedTaskNamingLoading) {
    return "正在计算编号…";
  }
  if (
    terminalSpecifiedTaskNamingPath === targetPath
    && !Array.isArray(terminalSpecifiedTaskNamingSessions)
  ) {
    return "创建时自动分配";
  }
  const sessions = terminalSpecifiedTaskNamingPath === targetPath
    ? terminalSpecifiedTaskNamingSessions
    : Array.isArray(state.sessions) ? state.sessions : [];
  const usedNames = new Set();
  const usedIndices = new Set();

  for (const session of sessions) {
    const name = String(session?.name || "").trim();
    if (name) {
      usedNames.add(name);
    }
    if (
      terminalSpecifiedTaskNormalizePath(
        terminalSpecifiedTaskResolveWorkspacePath(terminalSpecifiedTaskSessionPath(session)),
      ) === targetPath
    ) {
      for (const index of terminalSpecifiedTaskAutoNameIndices(name)) {
        usedIndices.add(index);
      }
    }
  }

  const highestIndex = usedIndices.size > 0 ? Math.max(...usedIndices) : 0;
  let index = highestIndex + 1;
  if (index > 100) {
    index = 10;
  }
  index = Math.max(1, index);
  const candidateCount = index < 10 ? 100 - index + 1 : 100 - 10 + 1;
  const pathParts = targetPath.split("/").filter(Boolean);
  const directoryLabel = String(pathParts[pathParts.length - 1] || "根目录")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim() || "根目录";

  for (let attempt = 0; attempt < candidateCount; attempt += 1) {
    const candidate = `${directoryLabel}_${index}`;
    if (!usedNames.has(candidate) && !usedIndices.has(index)) {
      return candidate;
    }
    index = index === 100 ? 10 : index + 1;
  }
  return "编号已用完";
}

function terminalSpecifiedTaskNameWithoutAutoIndices(name) {
  return String(name || "")
    .trim()
    .replace(/[_#]\d+(?=$|[\s_])/g, "")
    .replace(/_{2,}/g, "_")
    .replace(/\s{2,}/g, " ")
    .replace(/^[_\s]+|[_\s]+$/g, "");
}

function terminalSpecifiedTaskExtractOriginalSuffix(name) {
  const normalized = String(name || "").trim();
  const marker = /[_#]\d+(?=$|[\s_])/.exec(normalized);
  if (!marker) {
    return "";
  }
  return normalized
    .slice(marker.index + marker[0].length)
    .replace(/^[_\s]+/, "")
    .trim();
}

function terminalSpecifiedTaskNormalizedSuffix(value) {
  return String(value || "")
    .trim()
    .replace(/^_+/, "")
    .trim();
}

function terminalSpecifiedTaskSyncImportedTitleValue(task, previousTitle, title, enabled) {
  let nextTask = String(task || "");
  const normalizedPreviousTitle = terminalSpecifiedTaskNormalizedSuffix(previousTitle);
  const normalizedTitle = enabled ? terminalSpecifiedTaskNormalizedSuffix(title) : "";
  if (normalizedPreviousTitle) {
    if (nextTask === normalizedPreviousTitle) {
      nextTask = "";
    } else if (nextTask.endsWith(`\n${normalizedPreviousTitle}`)) {
      nextTask = nextTask.slice(0, -(normalizedPreviousTitle.length + 1));
    }
  }
  if (normalizedTitle) {
    nextTask = nextTask.trim()
      ? `${nextTask.trimEnd()}\n${normalizedTitle}`
      : normalizedTitle;
  }
  return { task: nextTask, importedTitle: normalizedTitle };
}

function syncTerminalSpecifiedTaskImportedTitle() {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.task) {
    return;
  }
  const sessionAction = terminalSpecifiedTaskSessionAction();
  const enabled = terminalSpecifiedTaskMode() === "fixed"
    && (sessionAction === "new" || sessionAction === "ask")
    && !terminalSpecifiedTaskReviewSelected()
    && Boolean(dom.importTitle?.checked);
  const importedTitle = sessionAction === "ask" && terminalSpecifiedTaskQuestionSessionId
    ? `${dom.terminalNameSuffix?.value || "调用skill读取codex session并回答问题"}：${terminalSpecifiedTaskQuestionSessionId}`
    : dom.terminalNameSuffix?.value;
  const synced = terminalSpecifiedTaskSyncImportedTitleValue(
    dom.task.value,
    terminalSpecifiedTaskImportedTitle,
    importedTitle,
    enabled,
  );
  if (dom.task.value !== synced.task) {
    dom.task.value = synced.task;
  }
  terminalSpecifiedTaskImportedTitle = synced.importedTitle;
}

function terminalSpecifiedTaskUniqueFinalName(name) {
  const normalized = String(name || "").trim();
  if (!normalized) {
    return "";
  }
  const usedNames = new Set(
    state.sessions.map((session) => String(session?.name || "").trim()),
  );
  if (!usedNames.has(normalized)) {
    return normalized;
  }
  let ordinal = 2;
  while (usedNames.has(`${normalized}-${ordinal}`)) {
    ordinal += 1;
  }
  return `${normalized}-${ordinal}`;
}

// 复核按新会话命名，避免入口传入的 fork/resume 命名动作覆盖用户刚选的复核类型。
function terminalSpecifiedTaskEffectiveNamingAction() {
  if (terminalSpecifiedTaskReviewSelected()) {
    return "new";
  }
  return terminalSpecifiedTaskNamingAction || terminalSpecifiedTaskSessionAction();
}

function terminalSpecifiedTaskFinalTerminalName() {
  if (terminalSpecifiedTaskTerminalNameOverride) {
    return terminalSpecifiedTaskUniqueFinalName(terminalSpecifiedTaskTerminalNameOverride);
  }
  const namingAction = terminalSpecifiedTaskEffectiveNamingAction();
  if (namingAction === "ask") {
    return terminalSpecifiedTaskUniqueFinalName(terminalSpecifiedTaskQuestionTerminalName());
  }
  if (namingAction === "new") {
    const suffix = terminalSpecifiedTaskNewSessionSuffix();
    if (!suffix) {
      return "";
    }
    const autoName = terminalSpecifiedTaskAutoNamePreview();
    if (!autoName || ["编号已用完", "正在计算编号…", "创建时自动分配"].includes(autoName)) {
      return "";
    }
    const availableSuffixLength = Math.max(0, 120 - autoName.length - 1);
    const boundedSuffix = suffix.slice(0, availableSuffixLength).trim();
    return boundedSuffix
      ? terminalSpecifiedTaskUniqueFinalName(`${autoName}_${boundedSuffix}`)
      : "";
  }
  const { terminalName } = terminalSpecifiedTaskDom();
  const sourceTerminalName = String(
    terminalName ? terminalName.value : terminalSpecifiedTaskSourceName,
  ).trim();
  if (!sourceTerminalName) {
    return "";
  }
  const namingBase = terminalSpecifiedTaskNameWithoutAutoIndices(sourceTerminalName);
  if (!namingBase) {
    return "";
  }
  const finalName = specifiedPresetTerminalName({
    sourceTerminalName: namingBase,
    sessionAction: namingAction,
  });
  return terminalSpecifiedTaskUniqueFinalName(finalName);
}

function terminalSpecifiedTaskQuestionTerminalName() {
  const dom = terminalSpecifiedTaskDom();
  const suffix = terminalSpecifiedTaskQuestionNameSuffix(
    dom.terminalName?.value || terminalSpecifiedTaskSourceName,
    dom.terminalNameSuffix?.value,
  );
  const autoName = terminalSpecifiedTaskAutoNamePreview();
  if (!autoName || ["编号已用完", "正在计算编号…", "创建时自动分配"].includes(autoName)) {
    return "";
  }
  const availableSuffixLength = Math.max(0, 120 - autoName.length - 1);
  const boundedSuffix = suffix.slice(0, availableSuffixLength).trim();
  return boundedSuffix
    ? terminalSpecifiedTaskUniqueFinalName(`${autoName}_${boundedSuffix}`)
    : "";
}

function terminalSpecifiedTaskQuestionNameSuffix(sourceName, suffixValue) {
  const sourceBase = terminalSpecifiedTaskNameWithoutAutoIndices(sourceName);
  const suffix = terminalSpecifiedTaskNormalizedSuffix(suffixValue)
    || "调用skill读取codex session并回答问题";
  return sourceBase ? `原终端:${sourceBase}_${suffix}` : `原终端:${suffix}`;
}

// 复核终端名在编号后先注明复核对象，例如
// webClx_34_针对「webClx_33__原终端」的复核。对象沿用原始终端名（不去编号），
// 并用「」界定，避免与复核终端自己的名称混淆。
function terminalSpecifiedTaskReviewNameSuffix(sourceName, suffixValue) {
  const source = String(sourceName || "").trim();
  const suffix = terminalSpecifiedTaskNormalizedSuffix(suffixValue);
  const targetPrefix = source ? `针对「${source}」的复核` : "";
  if (!targetPrefix) {
    return suffix || "复核";
  }
  if (!suffix || suffix === targetPrefix || suffix.startsWith(`${targetPrefix}_`)) {
    return suffix || targetPrefix;
  }
  return `${targetPrefix}_${suffix}`;
}

function terminalSpecifiedTaskNewSessionSuffix() {
  const { terminalNameSuffix } = terminalSpecifiedTaskDom();
  if (terminalSpecifiedTaskReviewSelected()) {
    return terminalSpecifiedTaskReviewNameSuffix(
      terminalSpecifiedTaskReviewSourceTerminalName(),
      terminalNameSuffix?.value,
    );
  }
  return terminalSpecifiedTaskNormalizedSuffix(terminalNameSuffix?.value);
}

function renderTerminalSpecifiedTaskTerminalNamePreview() {
  const { terminalNamePreview } = terminalSpecifiedTaskDom();
  if (!terminalNamePreview) {
    return;
  }
  const finalName = terminalSpecifiedTaskFinalTerminalName();
  const namingAction = terminalSpecifiedTaskEffectiveNamingAction();
  const basePreview = finalName
    || (namingAction === "new" ? terminalSpecifiedTaskAutoNamePreview() : "自动分配");
  if (namingAction === "new" && terminalSpecifiedTaskCreateGroup()) {
    if (terminalSpecifiedTaskIsPairedGroupReviewSelfGroup()) {
      const total = terminalSpecifiedTaskCreateGroupCount();
      const newCount = Math.max(1, total - 1);
      terminalNamePreview.textContent = newCount === 1
        ? `${basePreview}（与原终端自组群，共 ${total} 个）`
        : `${basePreview}_1 等 ${newCount} 个（含原终端共 ${total} 个，自组群）`;
      return;
    }
    const roles = terminalSpecifiedTaskCreateGroupRoles();
    const total = roles.length || terminalSpecifiedTaskCreateGroupCount();
    const leadRoleLabel = TERMINAL_SELF_GROUP_ROLE_META[roles[0] || "manager"]?.label || "管理者";
    terminalNamePreview.textContent = `${basePreview}_${leadRoleLabel}_1 等 ${total} 个（自组群）`;
    return;
  }
  terminalNamePreview.textContent = basePreview;
}

const TERMINAL_SELF_GROUP_TEMPLATES_STORAGE_KEY = "webclx.new-terminal.self-group-templates";
const TERMINAL_SELF_GROUP_ROLE_ORDER = Object.freeze(["super_admin", "manager", "executor", "reviewer"]);
const TERMINAL_SELF_GROUP_ROLE_META = Object.freeze({
  super_admin: { label: "超管", short: "超级管理员", max: 1 },
  manager: { label: "管理者", short: "管理", max: 1 },
  executor: { label: "执行者", short: "执行", max: 8 },
  reviewer: { label: "复核者", short: "复核", max: 8 },
});
const TERMINAL_SELF_GROUP_DEFAULT_TEMPLATES = Object.freeze([
  {
    id: "default:one-manager-one-executor",
    name: "一管理一执行",
    builtin: true,
    counts: { super_admin: 0, manager: 1, executor: 1, reviewer: 0 },
  },
  {
    id: "default:single-review",
    name: "一管理一复核",
    builtin: true,
    counts: { super_admin: 0, manager: 1, executor: 0, reviewer: 1 },
  },
  {
    id: "default:double-review",
    name: "一管理二复核",
    builtin: true,
    counts: { super_admin: 0, manager: 1, executor: 0, reviewer: 2 },
  },
  {
    id: "default:one-manager-three-executors",
    name: "一管理三执行",
    builtin: true,
    counts: { super_admin: 0, manager: 1, executor: 3, reviewer: 0 },
  },
  {
    id: "default:one-manager-three-executors-review",
    name: "一管理三执行一复核",
    builtin: true,
    counts: { super_admin: 0, manager: 1, executor: 3, reviewer: 1 },
  },
  {
    id: "default:super-manager-two-executors-review",
    name: "一超级管理员+一管理二执行一复核",
    builtin: true,
    counts: { super_admin: 1, manager: 1, executor: 2, reviewer: 1 },
  },
]);
let terminalSpecifiedTaskTemplateEditorMode = "";

function normalizeTerminalSelfGroupRoleCounts(rawCounts = {}) {
  const result = {};
  for (const role of TERMINAL_SELF_GROUP_ROLE_ORDER) {
    const max = TERMINAL_SELF_GROUP_ROLE_META[role]?.max ?? 8;
    const parsed = Number.parseInt(rawCounts?.[role], 10);
    result[role] = Number.isFinite(parsed) && parsed > 0
      ? Math.min(max, Math.trunc(parsed))
      : 0;
  }
  return result;
}

function terminalSelfGroupRoleTotal(counts) {
  const normalized = normalizeTerminalSelfGroupRoleCounts(counts);
  return TERMINAL_SELF_GROUP_ROLE_ORDER.reduce((sum, role) => sum + normalized[role], 0);
}

function terminalSelfGroupRoleListFromCounts(counts) {
  const normalized = normalizeTerminalSelfGroupRoleCounts(counts);
  const list = [];
  for (const role of TERMINAL_SELF_GROUP_ROLE_ORDER) {
    for (let i = 0; i < normalized[role]; i += 1) {
      list.push(role);
    }
  }
  return list;
}

function terminalSelfGroupRoleCountsSummary(counts) {
  const normalized = normalizeTerminalSelfGroupRoleCounts(counts);
  return TERMINAL_SELF_GROUP_ROLE_ORDER
    .filter((role) => normalized[role] > 0)
    .map((role) => `${normalized[role]}${TERMINAL_SELF_GROUP_ROLE_META[role].short}`)
    .join(" + ") || "0";
}

function terminalSelfGroupRoleCountsEqual(left, right) {
  const a = normalizeTerminalSelfGroupRoleCounts(left);
  const b = normalizeTerminalSelfGroupRoleCounts(right);
  return TERMINAL_SELF_GROUP_ROLE_ORDER.every((role) => a[role] === b[role]);
}

function readTerminalSelfGroupTemplateStore() {
  const fallback = { version: 1, builtinRenames: {}, custom: [] };
  if (typeof localStorage === "undefined") {
    return fallback;
  }
  try {
    const raw = localStorage.getItem(TERMINAL_SELF_GROUP_TEMPLATES_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fallback;
    }
    const builtinRenames = {};
    if (parsed.builtinRenames && typeof parsed.builtinRenames === "object" && !Array.isArray(parsed.builtinRenames)) {
      for (const [id, name] of Object.entries(parsed.builtinRenames)) {
        const trimmed = String(name || "").trim().slice(0, 40);
        if (id && trimmed) {
          builtinRenames[id] = trimmed;
        }
      }
    }
    const custom = Array.isArray(parsed.custom)
      ? parsed.custom
          .filter((item) => item && typeof item === "object")
          .map((item, idx) => {
            const name = String(item.name || "").trim().slice(0, 40);
            const counts = normalizeTerminalSelfGroupRoleCounts(item.counts);
            const total = terminalSelfGroupRoleTotal(counts);
            const id = String(item.id || `custom:${idx + 1}`).trim();
            return name && total >= 2 && total <= 8 ? { id, name, builtin: false, counts } : null;
          })
          .filter(Boolean)
      : [];
    return { version: 1, builtinRenames, custom };
  } catch {
    return fallback;
  }
}

function writeTerminalSelfGroupTemplateStore(store) {
  if (typeof localStorage === "undefined") {
    return false;
  }
  try {
    localStorage.setItem(TERMINAL_SELF_GROUP_TEMPLATES_STORAGE_KEY, JSON.stringify({
      version: 1,
      builtinRenames: store?.builtinRenames || {},
      custom: Array.isArray(store?.custom)
        ? store.custom.map((item) => ({
            id: item.id,
            name: item.name,
            counts: normalizeTerminalSelfGroupRoleCounts(item.counts),
          }))
        : [],
    }));
    return true;
  } catch {
    return false;
  }
}

function listTerminalSelfGroupTemplates() {
  const store = readTerminalSelfGroupTemplateStore();
  const builtins = TERMINAL_SELF_GROUP_DEFAULT_TEMPLATES.map((tpl) => ({
    id: tpl.id,
    name: store.builtinRenames[tpl.id] || tpl.name,
    builtin: true,
    counts: normalizeTerminalSelfGroupRoleCounts(tpl.counts),
  }));
  const custom = store.custom.map((tpl) => ({
    id: tpl.id,
    name: tpl.name,
    builtin: false,
    counts: normalizeTerminalSelfGroupRoleCounts(tpl.counts),
  }));
  return [...builtins, ...custom];
}

function saveTerminalSelfGroupTemplate(name, rawCounts) {
  const trimmedName = String(name || "").trim().slice(0, 40);
  if (!trimmedName) {
    throw new Error("请输入模式名称。");
  }
  const counts = normalizeTerminalSelfGroupRoleCounts(rawCounts);
  const total = terminalSelfGroupRoleTotal(counts);
  if (total < 2 || total > 8) {
    throw new Error("自组群成员总数必须在 2 到 8 个之间。");
  }
  const store = readTerminalSelfGroupTemplateStore();
  const existingTemplates = listTerminalSelfGroupTemplates();
  if (existingTemplates.some((tpl) => tpl.name === trimmedName)) {
    throw new Error(`已存在名为「${trimmedName}」的模式，请换个名称。`);
  }
  const created = {
    id: `custom:${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    name: trimmedName,
    builtin: false,
    counts,
  };
  store.custom.push(created);
  writeTerminalSelfGroupTemplateStore(store);
  return created;
}

function renameTerminalSelfGroupTemplate(templateId, nextName) {
  const id = String(templateId || "").trim();
  const trimmedName = String(nextName || "").trim().slice(0, 40);
  if (!id) {
    throw new Error("请先选择要更名的模式。");
  }
  if (!trimmedName) {
    throw new Error("模式名称不能为空。");
  }
  const templates = listTerminalSelfGroupTemplates();
  const target = templates.find((tpl) => tpl.id === id);
  if (!target) {
    throw new Error("未找到要更名的模式。");
  }
  if (templates.some((tpl) => tpl.id !== id && tpl.name === trimmedName)) {
    throw new Error(`已存在名为「${trimmedName}」的模式，请换个名称。`);
  }
  const store = readTerminalSelfGroupTemplateStore();
  if (target.builtin) {
    const builtinDef = TERMINAL_SELF_GROUP_DEFAULT_TEMPLATES.find((tpl) => tpl.id === id);
    if (builtinDef && builtinDef.name === trimmedName) {
      delete store.builtinRenames[id];
    } else {
      store.builtinRenames[id] = trimmedName;
    }
  } else {
    const item = store.custom.find((tpl) => tpl.id === id);
    if (!item) {
      throw new Error("未找到要更名的自定义模式。");
    }
    item.name = trimmedName;
  }
  writeTerminalSelfGroupTemplateStore(store);
  return { ...target, name: trimmedName };
}

function deleteTerminalSelfGroupTemplate(templateId) {
  const id = String(templateId || "").trim();
  if (!id) return false;
  const store = readTerminalSelfGroupTemplateStore();
  const nextCustom = store.custom.filter((tpl) => tpl.id !== id);
  if (nextCustom.length === store.custom.length) {
    return false;
  }
  store.custom = nextCustom;
  writeTerminalSelfGroupTemplateStore(store);
  return true;
}

function terminalSpecifiedTaskReadRoleCounts(dom = terminalSpecifiedTaskDom()) {
  const hasRoleInputs = Boolean(
    dom.roleSuperAdmin || dom.roleManager || dom.roleExecutor || dom.roleReviewer,
  );
  if (!hasRoleInputs) {
    const total = terminalSpecifiedTaskCreateGroupCount();
    const effective = total >= 2 ? total : 2;
    return {
      super_admin: 0,
      manager: 1,
      executor: Math.max(1, effective - 1),
      reviewer: 0,
    };
  }
  return normalizeTerminalSelfGroupRoleCounts({
    super_admin: dom.roleSuperAdmin?.value,
    manager: dom.roleManager?.value,
    executor: dom.roleExecutor?.value,
    reviewer: dom.roleReviewer?.value,
  });
}

function terminalSpecifiedTaskCreateGroupRoles(dom = terminalSpecifiedTaskDom()) {
  if (terminalSpecifiedTaskCreateGroup() !== true) return [];
  return terminalSelfGroupRoleListFromCounts(terminalSpecifiedTaskReadRoleCounts(dom));
}

function terminalSpecifiedTaskSelectedGroupTemplate(dom = terminalSpecifiedTaskDom()) {
  const selectedId = String(dom.newGroupTemplate?.value || "").trim();
  if (!selectedId) return null;
  return listTerminalSelfGroupTemplates().find((tpl) => tpl.id === selectedId) || null;
}

function terminalSpecifiedTaskSyncTemplateButtons(dom = terminalSpecifiedTaskDom()) {
  const selected = terminalSpecifiedTaskSelectedGroupTemplate(dom);
  const busyOrDisabled = Boolean(terminalSpecifiedTaskId)
    || !terminalSpecifiedTaskCreateGroup()
    || terminalSpecifiedTaskIsPairedGroupReviewSelfGroup();
  if (dom.newGroupRename) {
    dom.newGroupRename.disabled = busyOrDisabled || !selected;
  }
  if (dom.newGroupDelete) {
    dom.newGroupDelete.hidden = !selected || selected.builtin;
    dom.newGroupDelete.disabled = busyOrDisabled || !selected || selected.builtin;
  }
  if (dom.newGroupSave) {
    dom.newGroupSave.disabled = busyOrDisabled;
  }
}

function renderTerminalSpecifiedTaskSelfGroupTemplates(preferredId = null, dom = terminalSpecifiedTaskDom()) {
  const select = dom.newGroupTemplate;
  if (!select || typeof document === "undefined") {
    return;
  }
  const templates = listTerminalSelfGroupTemplates();
  const previous = preferredId !== null ? String(preferredId || "") : String(select.value || "");
  if (typeof select.replaceChildren === "function") {
    select.replaceChildren();
  }
  templates.forEach((tpl) => {
    const option = document.createElement("option");
    option.value = tpl.id;
    option.textContent = `${tpl.name}（${terminalSelfGroupRoleCountsSummary(tpl.counts)}）`;
    option.dataset.builtin = tpl.builtin ? "true" : "false";
    select.append(option);
  });
  const customOpt = document.createElement("option");
  customOpt.value = "";
  customOpt.textContent = "自定义角色配比";
  select.append(customOpt);
  if (previous && templates.some((tpl) => tpl.id === previous)) {
    select.value = previous;
  } else if (preferredId === "") {
    select.value = "";
  } else if (templates[0]) {
    select.value = templates[0].id;
  }
  terminalSpecifiedTaskSyncTemplateButtons(dom);
}

function terminalSpecifiedTaskApplyRoleCountsToDom(
  rawCounts,
  { syncCount = true, matchTemplate = true, preferredTemplateId = null } = {},
) {
  const dom = terminalSpecifiedTaskDom();
  const counts = normalizeTerminalSelfGroupRoleCounts(rawCounts);
  if (dom.roleSuperAdmin) dom.roleSuperAdmin.value = String(counts.super_admin);
  if (dom.roleManager) dom.roleManager.value = String(counts.manager);
  if (dom.roleExecutor) dom.roleExecutor.value = String(counts.executor);
  if (dom.roleReviewer) dom.roleReviewer.value = String(counts.reviewer);
  const total = terminalSelfGroupRoleTotal(counts);
  if (syncCount && dom.newGroupCount) {
    dom.newGroupCount.value = String(Math.min(8, Math.max(2, total || 2)));
  }
  if (dom.newGroupTemplate) {
    if (preferredTemplateId) {
      dom.newGroupTemplate.value = preferredTemplateId;
    } else if (matchTemplate) {
      const matched = listTerminalSelfGroupTemplates().find((tpl) => (
        terminalSelfGroupRoleCountsEqual(tpl.counts, counts)
      ));
      dom.newGroupTemplate.value = matched ? matched.id : "";
    }
  }
  terminalSpecifiedTaskSyncTemplateButtons(dom);
  renderTerminalSpecifiedTaskTerminalNamePreview();
  renderTerminalSpecifiedTaskNewGroupSummary();
}

function terminalSpecifiedTaskDistributeTotalToRoleCounts(targetTotal, currentCounts) {
  const total = Math.min(8, Math.max(2, Math.trunc(Number(targetTotal) || 2)));
  const counts = normalizeTerminalSelfGroupRoleCounts(currentCounts);
  if (counts.super_admin + counts.manager === 0) {
    counts.manager = 1;
  }
  let currentTotal = terminalSelfGroupRoleTotal(counts);
  if (currentTotal < total) {
    const delta = Math.min(8 - counts.executor, total - currentTotal);
    counts.executor += delta;
    currentTotal += delta;
    if (currentTotal < total) {
      counts.reviewer = Math.min(8, counts.reviewer + (total - currentTotal));
    }
  } else if (currentTotal > total) {
    let excess = currentTotal - total;
    for (const role of ["executor", "reviewer", "super_admin", "manager"]) {
      if (excess <= 0) break;
      const take = Math.min(counts[role], excess);
      counts[role] -= take;
      excess -= take;
    }
  }
  return counts;
}

function setTerminalSpecifiedTaskTemplateEditor(mode = "", initialName = "") {
  const dom = terminalSpecifiedTaskDom();
  terminalSpecifiedTaskTemplateEditorMode = mode;
  if (!dom.newGroupNameEditor) return;
  dom.newGroupNameEditor.hidden = !mode;
  if (!mode) {
    if (dom.newGroupTemplateName) dom.newGroupTemplateName.value = "";
    return;
  }
  if (dom.newGroupTemplateName) {
    dom.newGroupTemplateName.value = String(initialName || "").trim();
    dom.newGroupTemplateName.focus?.();
    dom.newGroupTemplateName.select?.();
  }
}

function commitTerminalSpecifiedTaskTemplateEditor() {
  const dom = terminalSpecifiedTaskDom();
  const mode = terminalSpecifiedTaskTemplateEditorMode;
  if (!mode) return;
  const inputName = String(dom.newGroupTemplateName?.value || "").trim();
  try {
    if (mode === "save") {
      const counts = terminalSpecifiedTaskReadRoleCounts(dom);
      const saved = saveTerminalSelfGroupTemplate(inputName, counts);
      renderTerminalSpecifiedTaskSelfGroupTemplates(saved.id, dom);
      setTerminalSpecifiedTaskTemplateEditor("");
      renderTerminalSpecifiedTaskNewGroupSummary();
      setTerminalSpecifiedTaskStatus(`已保存自组群模式「${saved.name}」。`, "ok");
    } else if (mode === "rename") {
      const selected = terminalSpecifiedTaskSelectedGroupTemplate(dom);
      const renamed = renameTerminalSelfGroupTemplate(selected?.id, inputName);
      renderTerminalSpecifiedTaskSelfGroupTemplates(renamed.id, dom);
      setTerminalSpecifiedTaskTemplateEditor("");
      renderTerminalSpecifiedTaskNewGroupSummary();
      setTerminalSpecifiedTaskStatus(`已将模式更名为「${renamed.name}」。`, "ok");
    }
  } catch (error) {
    setTerminalSpecifiedTaskStatus(error.message || "保存模式失败。", "warn");
    dom.newGroupTemplateName?.focus?.();
  }
}

function terminalSpecifiedTaskCurrentAgentLabel(agent = terminalSpecifiedTaskAgent()) {
  const key = String(agent || "").trim();
  const lower = key.toLowerCase();
  const map = {
    codex: "Codex",
    claude: "Claude",
    agy: "AGY",
    codebuddy: "CodeBuddy",
    devin: "Devin",
    qoder: "Qoder",
    cdx: "cdx",
    other: "其它",
  };
  if (map[lower]) {
    return map[lower];
  }
  const configured = typeof terminalSpecifiedTaskAgentCommand === "function"
    ? terminalSpecifiedTaskAgentCommand(key)
    : null;
  if (configured?.label) {
    return String(configured.label).trim();
  }
  return key || "Agent";
}

function terminalSpecifiedTaskSelectedAccountDisplayName(dom = terminalSpecifiedTaskDom()) {
  const rawText = String(
    dom.preset?.selectedOptions?.[0]?.textContent
    || dom.preset?.selectedOptions?.[0]?.title
    || "",
  )
    .replace(/\s+/g, " ")
    .trim();
  if (!rawText || /^(正在读取|没有可用账号|读取账号失败)/.test(rawText)) {
    return "";
  }
  const primary = rawText.split(" · ")[0]?.trim() || rawText;
  return primary.slice(0, 36);
}

function renderTerminalSpecifiedTaskNewGroupPairHint(dom = terminalSpecifiedTaskDom()) {
  const hintEl = dom.newGroupPairHint;
  if (!hintEl) {
    return;
  }
  const pairSession = terminalSpecifiedTaskGroupReviewPairSession();
  if (!terminalSpecifiedTaskCreateGroup() || !pairSession || dom.newGroupConfig?.hidden) {
    hintEl.hidden = true;
    hintEl.textContent = "";
    return;
  }
  const total = terminalSpecifiedTaskCreateGroupCount();
  const newCount = Math.max(1, total - 1);
  const pairName = String(pairSession.name || pairSession.id || "当前终端").trim();
  hintEl.hidden = false;
  hintEl.textContent = `将与被复核终端「${pairName}」组成新群组（原终端为执行者，新开 ${newCount} 个复核者，共 ${total} 个成员）`;
}

function renderTerminalSpecifiedTaskNewGroupSummary() {
  const dom = terminalSpecifiedTaskDom();
  const summaryEl = dom.newGroupSummary;
  if (!summaryEl) {
    return;
  }
  if (!terminalSpecifiedTaskCreateGroup() || dom.newGroupField?.hidden) {
    summaryEl.hidden = true;
    summaryEl.textContent = "";
    return;
  }
  const customName = terminalSpecifiedTaskCreateGroupName(dom);
  const namePrefix = customName ? `群组「${customName}」· ` : "";
  const agent = terminalSpecifiedTaskAgent();
  const agentLabel = terminalSpecifiedTaskCurrentAgentLabel(agent);
  const accountName = terminalSpecifiedTaskHasAccounts(agent)
    ? terminalSpecifiedTaskSelectedAccountDisplayName(dom)
    : "";
  const targetDesc = accountName ? `${agentLabel} · ${accountName}` : agentLabel;
  const pairSession = terminalSpecifiedTaskGroupReviewPairSession();
  if (pairSession) {
    const total = terminalSpecifiedTaskCreateGroupCount();
    const newCount = Math.max(1, total - 1);
    const pairName = String(pairSession.name || pairSession.id || "当前终端").trim();
    summaryEl.hidden = false;
    summaryEl.textContent = `${namePrefix}与「${pairName}」组群（新开 ${newCount} 个 ${targetDesc} 复核者，共 ${total} 个）`;
    summaryEl.title = summaryEl.textContent;
    return;
  }
  const counts = terminalSpecifiedTaskReadRoleCounts(dom);
  const total = terminalSelfGroupRoleTotal(counts);
  const roleDesc = terminalSelfGroupRoleCountsSummary(counts);
  const template = terminalSpecifiedTaskSelectedGroupTemplate(dom);
  const modeDesc = template ? `${template.name}：${roleDesc}` : roleDesc;
  summaryEl.hidden = false;
  summaryEl.textContent = `${namePrefix}复用 ${targetDesc} × ${total}（${modeDesc}，后台创建）`;
  summaryEl.title = summaryEl.textContent;
}

function setTerminalSpecifiedTaskStatus(message = "", tone = "muted") {
  const nextMessage = String(message || "").trim();
  if (nextMessage && typeof window !== "undefined" && window.WebClxMessageBasket) {
    window.WebClxMessageBasket.captureToast(nextMessage, tone || "info", {
      source: "specified-task",
    });
  }
  const { status } = terminalSpecifiedTaskDom();
  if (!status) {
    return;
  }
  status.hidden = !message;
  status.textContent = message;
  status.dataset.tone = tone;
}

function syncTerminalSpecifiedTaskForm() {
  const dom = terminalSpecifiedTaskDom();
  const agent = terminalSpecifiedTaskAgent();
  const isExternal = terminalSpecifiedTaskIsExternalAgent(agent);
  const isOther = agent === "other";
  let mode = terminalSpecifiedTaskMode();
  const isConsult = mode === "consult";
  if ((agent === "claude" || isExternal) && mode !== "fixed" && !isConsult) {
    const fixed = dom.form?.querySelector('input[name="terminal-specified-task-mode"][value="fixed"]');
    if (fixed) {
      fixed.checked = true;
      mode = "fixed";
    }
  }

  dom.form?.querySelectorAll('input[name="terminal-specified-task-mode"]').forEach((input) => {
    input.disabled = Boolean(terminalSpecifiedTaskId) || ((agent === "claude" || isExternal) && input.value !== "fixed" && input.value !== "consult");
  });
  const fixed = mode === "fixed";
  const forkActionInput = dom.form?.querySelector('input[name="terminal-specified-task-session-action"][value="fork"]');
  if (forkActionInput) {
    forkActionInput.disabled = agent === "codebuddy" || agent === "cdx";
    if ((agent === "codebuddy" || agent === "cdx") && forkActionInput.checked) {
      const newActionInput = dom.form?.querySelector(
        'input[name="terminal-specified-task-session-action"][value="new"]',
      );
      if (newActionInput) {
        newActionInput.checked = true;
      }
    }
  }
  const sessionAction = terminalSpecifiedTaskSessionAction();
  dom.form?.querySelectorAll('input[name="terminal-specified-task-agent"]').forEach((input) => {
    input.disabled = Boolean(terminalSpecifiedTaskId) || terminalSpecifiedTaskAgentPinned;
  });
  if (dom.fixedOptions) {
    dom.fixedOptions.hidden = !fixed;
  }
  if (dom.consultOptions) {
    dom.consultOptions.hidden = !isConsult;
  }
  const agentModesField = dom.form?.querySelector(".terminal-specified-task-agent-modes");
  if (agentModesField) {
    agentModesField.hidden = isConsult;
  }
  const hasAccounts = isConsult ? true : terminalSpecifiedTaskHasAccounts(agent);
  if (dom.presetField) dom.presetField.hidden = !hasAccounts;
  const presetLabel = dom.presetField?.querySelector("span");
  // 下拉字段标题保持中性，不重复上方已选 Agent 名称；带 Agent 名的文案只用于状态提示。
  if (presetLabel) presetLabel.textContent = "账号";
  if (dom.sessionOnlyLabel) dom.sessionOnlyLabel.hidden = !fixed || !hasAccounts || isConsult;
  if (dom.refreshQuotas) {
    dom.refreshQuotas.hidden = !fixed || !hasAccounts || isConsult;
    dom.refreshQuotas.disabled = Boolean(terminalSpecifiedTaskId) || terminalSpecifiedTaskRefreshAllRunning;
  }
  if (dom.preset) dom.preset.required = hasAccounts;
  if (dom.otherCommandField) dom.otherCommandField.hidden = isConsult || !isOther;
  if (dom.otherCommand) dom.otherCommand.required = isOther && sessionAction !== "new";
  if (dom.sessionIdField) {
    dom.sessionIdField.hidden = isConsult || !fixed
      || ((sessionAction === "new" || sessionAction === "ask") && !terminalSpecifiedTaskSessionFieldPinned);
  }
  const isCrossAgentResume = terminalSpecifiedTaskIsCrossAgentResume(agent);
  const isAgyResume = agent === "agy" && sessionAction === "resume" && !isCrossAgentResume;
  if (dom.useMessageDeliveryLabel) {
    dom.useMessageDeliveryLabel.hidden = isConsult || agent !== "agy" || !fixed;
  }
  if (dom.agyContinueLabel) {
    dom.agyContinueLabel.hidden = isConsult || !fixed || !isAgyResume;
  }
  const agyContinueActive = isAgyResume && Boolean(dom.agyContinue?.checked);
  if (dom.sessionId) {
    dom.sessionId.disabled = agyContinueActive;
    dom.sessionId.required = !isConsult && fixed && !agyContinueActive && (sessionAction === "resume" || sessionAction === "fork");
    dom.sessionId.placeholder = agyContinueActive
      ? "默认恢复最后一次会话 (-c)"
      : "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx";
  }
  if (dom.terminalNameSuffixField) {
    dom.terminalNameSuffixField.hidden = isConsult || !fixed
      || (sessionAction !== "new" && sessionAction !== "ask");
  }
  const workspaceSelectable = !terminalSpecifiedTaskId;
  if (dom.workspaceField) {
    dom.workspaceField.hidden = false;
  }
  if (dom.workspace) {
    dom.workspace.disabled = !workspaceSelectable;
  }
  if (dom.workspaceBrowse) {
    dom.workspaceBrowse.disabled = !workspaceSelectable;
  }
  if (dom.favorite) {
    dom.favorite.disabled = !workspaceSelectable
      || terminalSpecifiedTaskFavoriteChoices().length === 0;
  }
  const groupSelectable = !isConsult && fixed && sessionAction === "new";
  if (dom.groupField) {
    dom.groupField.hidden = !groupSelectable;
  }
  if (dom.joinGroup) {
    dom.joinGroup.disabled = Boolean(terminalSpecifiedTaskId) || !groupSelectable;
  }
  const hasJoinableGroupOption = Array.from(dom.group?.options || []).some(
    (option) => Boolean(String(option?.value || "").trim()),
  );
  if (dom.group) {
    dom.group.disabled = Boolean(terminalSpecifiedTaskId)
      || !groupSelectable
      || dom.joinGroup.checked !== true
      || !hasJoinableGroupOption;
  }
  if (dom.groupRole) {
    dom.groupRole.disabled = Boolean(terminalSpecifiedTaskId)
      || !groupSelectable
      || dom.joinGroup.checked !== true;
  }
  if (dom.newGroupField) {
    dom.newGroupField.hidden = !groupSelectable;
  }
  if (dom.newGroup) {
    dom.newGroup.disabled = Boolean(terminalSpecifiedTaskId)
      || !groupSelectable
      || dom.joinGroup.checked === true;
  }
  if (dom.newGroupCount) {
    dom.newGroupCount.disabled = Boolean(terminalSpecifiedTaskId)
      || !groupSelectable
      || dom.newGroup.checked !== true;
  }
  const selfGroupExpanded = groupSelectable && terminalSpecifiedTaskCreateGroup();
  const pairedSelfGroup = selfGroupExpanded && terminalSpecifiedTaskIsPairedGroupReviewSelfGroup();
  if (dom.newGroupConfig) {
    dom.newGroupConfig.hidden = !selfGroupExpanded;
  }
  if (dom.newGroupTemplateRow) {
    dom.newGroupTemplateRow.hidden = pairedSelfGroup;
  }
  if (dom.newGroupRolesRow) {
    dom.newGroupRolesRow.hidden = pairedSelfGroup;
  }
  const selfGroupControlsDisabled = Boolean(terminalSpecifiedTaskId) || !selfGroupExpanded;
  if (dom.newGroupName) {
    dom.newGroupName.disabled = selfGroupControlsDisabled;
  }
  const roleTemplateControlsDisabled = selfGroupControlsDisabled || pairedSelfGroup;
  [
    dom.newGroupTemplate,
    dom.newGroupSave,
    dom.newGroupRename,
    dom.newGroupDelete,
    dom.newGroupTemplateName,
    dom.newGroupNameConfirm,
    dom.newGroupNameCancel,
    dom.roleSuperAdmin,
    dom.roleManager,
    dom.roleExecutor,
    dom.roleReviewer,
  ].forEach((control) => {
    if (control) {
      control.disabled = roleTemplateControlsDisabled;
    }
  });
  if (!selfGroupExpanded || pairedSelfGroup) {
    setTerminalSpecifiedTaskTemplateEditor("");
  }
  terminalSpecifiedTaskSyncTemplateButtons(dom);
  renderTerminalSpecifiedTaskNewGroupPairHint(dom);
  if (dom.consultSchemaField) {
    const fmt = dom.form?.querySelector('input[name="terminal-specified-task-consult-format"]:checked')?.value || "markdown";
    dom.consultSchemaField.hidden = !isConsult || fmt !== "json";
  }
  if (dom.consultResultActions && !isConsult) {
    dom.consultResultActions.hidden = true;
  }
  if (dom.timeoutField) {
    dom.timeoutField.hidden = fixed || isConsult;
  }
  if (dom.task) {
    dom.task.required = !fixed;
    dom.task.placeholder = isConsult
      ? "请输入需要咨询的具体问题、代码段或分析需求"
      : isCrossAgentResume
        ? "可选：追加给新智能体的指令（将自动附在读取原 Session 提示词之后）"
        : (fixed ? "可选：启动后立即交给 Agent 的任务" : "输入任务要求");
  }
  if (dom.taskLabel) {
    dom.taskLabel.textContent = terminalSpecifiedTaskFutureMode ? "提示词" : fixed ? "初始提示词" : "任务";
    if (isConsult) {
      dom.taskLabel.textContent = "咨询内容 / 任务指令";
    }
  }
  if (dom.run) {
    if (isConsult) {
      dom.run.textContent = "立即咨询并落盘";
    } else if (!fixed) {
      dom.run.textContent = "执行";
    } else if (isCrossAgentResume) {
      dom.run.textContent = "跨智能体接力启动";
    } else if (sessionAction === "resume" && terminalSpecifiedTaskSourceAgent) {
      dom.run.textContent = "原智能体恢复";
    } else {
      dom.run.textContent = "启动";
    }
  }
  syncTerminalSpecifiedTaskAgentResumeHints(dom, {
    mode,
    sessionAction,
    selectedAgent: agent,
  });
  renderTerminalSpecifiedTaskTerminalNamePreview();
  renderTerminalSpecifiedTaskNewGroupSummary();
  if (!terminalSpecifiedTaskConsultSyncingMode && dom.preset) {
    const needsConsultPresetRefresh = (isConsult && dom.preset.dataset?.agent !== "consult")
      || (!isConsult && dom.preset.dataset?.agent === "consult");
    if (needsConsultPresetRefresh) {
      void loadTerminalSpecifiedTaskPresets();
    }
  }
  syncTerminalSpecifiedTaskPresetPicker();
}

function setTerminalSpecifiedTaskBusy(busy) {
  const dom = terminalSpecifiedTaskDom();
  dom.form?.querySelectorAll("input, select, textarea").forEach((input) => {
    input.disabled = busy;
  });
  if (dom.refreshQuotas) {
    dom.refreshQuotas.disabled = busy || Boolean(terminalSpecifiedTaskId) || terminalSpecifiedTaskRefreshAllRunning;
  }
  if (!busy) {
    syncTerminalSpecifiedTaskForm();
  } else {
    syncTerminalSpecifiedTaskPresetPicker();
  }
  if (dom.run) {
    dom.run.disabled = busy;
  }
  if (dom.cancelTask) {
    dom.cancelTask.hidden = !terminalSpecifiedTaskId;
    dom.cancelTask.disabled = !busy || !terminalSpecifiedTaskId;
  }
}

function terminalSpecifiedTaskResultText(record) {
  if (String(record?.result || "").trim()) {
    return record.result.trim();
  }
  if (String(record?.error || "").trim()) {
    return record.error.trim();
  }
  return String(record?.transcript_tail || "").trim();
}

function renderTerminalSpecifiedTaskRecord(record) {
  if (!record) {
    return;
  }
  terminalSpecifiedTaskLastRecord = record;
  const { status, result } = terminalSpecifiedTaskDom();
  const statusLabel = terminalCodexTaskStatusLabel(record.status);
  const presetName = record.preset?.name || record.preset?.id || "未知预设";
  const expectedModel = record.preset?.model || "未设置模型";
  const actualModel = record.actual_model || "等待 Codex 报告";
  const terminalState = record.mode === "terminal" && WEBCLX_CODEX_TASK_FINAL_STATUSES.has(record.status)
    ? `；任务终端${record.terminal_closed ? "已关闭" : "关闭失败"}`
    : "";
  if (status) {
    status.hidden = false;
    status.dataset.tone = record.status === "succeeded"
      ? "ok"
      : WEBCLX_CODEX_TASK_FINAL_STATUSES.has(record.status)
        ? "warn"
        : "info";
    status.textContent = `${statusLabel}；${presetName}；预设模型 ${expectedModel}；实际模型 ${actualModel}${terminalState}`;
  }
  if (result) {
    const text = terminalSpecifiedTaskResultText(record);
    result.hidden = !text;
    result.textContent = text;
  }
}

function terminalSpecifiedTaskPresetKey(id, kind = "api") {
  return JSON.stringify([String(kind || "api"), String(id || "")]);
}

function terminalSpecifiedTaskReadRecentPresets(agent) {
  try {
    const stored = localStorage.getItem(`webclx.new-terminal.recent-presets.${agent}`);
    if (stored !== null) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed)) {
        const recent = [...new Set(parsed.filter((key) => typeof key === "string"))];
        terminalSpecifiedTaskRecentPresets.set(agent, recent);
        return recent;
      }
    }
  } catch {
    // Browser storage can be unavailable; keep recency for this page as well.
  }
  return terminalSpecifiedTaskRecentPresets.get(agent) || [];
}

function terminalSpecifiedTaskRememberPreset(agent, id, kind) {
  if (!id || !terminalSpecifiedTaskHasAccounts(agent)) return;
  const key = terminalSpecifiedTaskPresetKey(id, kind);
  const recent = [key, ...terminalSpecifiedTaskReadRecentPresets(agent).filter((item) => item !== key)];
  terminalSpecifiedTaskRecentPresets.set(agent, recent);
  try {
    localStorage.setItem(`webclx.new-terminal.recent-presets.${agent}`, JSON.stringify(recent));
  } catch {
    // Successful launches must not fail because browser storage is disabled.
  }
}

const TERMINAL_ACCOUNT_SORT_MODES = [
  "credits",
  "recent_switch",
  "switch_count",
  "recent_use",
  "name",
];
const TERMINAL_ACCOUNT_SORT_LABELS = {
  credits: "按积分/额度从高到低（无数据按最近切换）",
  recent_switch: "按最近切换时间",
  switch_count: "按切换次数",
  recent_use: "按最近使用",
  name: "按账号名称",
};

function normalizeTerminalAccountSort(value) {
  const mode = String(value ?? "").trim();
  return TERMINAL_ACCOUNT_SORT_MODES.includes(mode) ? mode : "credits";
}

function terminalSpecifiedTaskAccountSort() {
  return normalizeTerminalAccountSort(
    typeof state === "object" && state ? state.terminalAccountSort : "",
  );
}

function terminalSpecifiedTaskFormatCredits(value) {
  const credits = Number(value);
  if (!Number.isFinite(credits)) {
    return "";
  }
  const rounded = Math.round(credits * 100) / 100;
  return String(Number.isInteger(rounded) ? rounded : rounded.toFixed(2));
}

function terminalSpecifiedTaskRelativeTime(timestamp, now = Date.now()) {
  const value = Number(timestamp) || 0;
  if (!value) {
    return "";
  }
  const diff = Math.max(0, now - value);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function terminalSpecifiedTaskClockText(timestamp) {
  const value = Number(timestamp) || 0;
  if (!value) {
    return "";
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const pad = (part) => String(part).padStart(2, "0");
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  return sameDay ? clock : `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${clock}`;
}

function terminalSpecifiedTaskModelFraction(model) {
  const qi = model?.quotaInfo || model?.quota_info;
  if (!qi) return NaN;
  const rawFrac = qi.remainingFraction != null ? qi.remainingFraction : qi.remaining_fraction;
  if (rawFrac != null) {
    return Number(rawFrac);
  }
  return (qi.resetTime || qi.reset_time) ? 0 : NaN;
}

function terminalSpecifiedTaskExtractAgyModelFractions(models, matchKey) {
  const fractions = [];
  for (const [key, val] of Object.entries(models || {})) {
    const lower = key.toLowerCase();
    if (!matchKey(lower) || lower.includes("disabled") || val?.disabled === true) continue;
    const frac = terminalSpecifiedTaskModelFraction(val);
    if (Number.isFinite(frac)) {
      fractions.push(Math.max(0, Math.min(1, frac)));
    }
  }
  return fractions;
}

function terminalSpecifiedTaskQuotaPercent(quotaCache) {
  const groups = Array.isArray(quotaCache?.quotaSummary?.groups) ? quotaCache.quotaSummary.groups : [];
  const fractions = [];
  for (const group of groups) {
    const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (bucket?.disabled === true) {
        continue;
      }
      const fraction = Number(bucket?.remainingFraction != null ? bucket.remainingFraction : bucket?.remaining_fraction);
      if (Number.isFinite(fraction)) {
        fractions.push(Math.max(0, Math.min(1, fraction)));
      }
    }
  }
  if (fractions.length === 0 && quotaCache?.models) {
    fractions.push(...terminalSpecifiedTaskExtractAgyModelFractions(quotaCache.models, () => true));
  }
  if (fractions.length === 0) {
    return NaN;
  }
  return Math.min(...fractions) * 100;
}

function terminalSpecifiedTaskClassifyAgyGroup(group) {
  const text = [
    group?.displayName,
    group?.name,
    group?.description,
    ...(Array.isArray(group?.buckets)
      ? group.buckets.map((b) => b?.bucketId || b?.id || b?.displayName || b?.name)
      : []),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (text.includes("argon")) return "argon";
  if (text.includes("gemini")) return "gemini";
  if (text.includes("claude") || text.includes("3p") || text.includes("gpt")) return "claude";
  return "other";
}

function terminalSpecifiedTaskAgyBucketFraction(groups, models, provider, window) {
  for (const group of groups) {
    if (terminalSpecifiedTaskClassifyAgyGroup(group) === provider) {
      const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      for (const bucket of buckets) {
        const key = String(bucket?.window || bucket?.bucketId || bucket?.id || "").toLowerCase();
        if (key.includes(window)) {
          const hasExplicit = bucket?.remainingFraction !== undefined || bucket?.remaining_fraction !== undefined;
          const raw = bucket?.remainingFraction != null ? bucket.remainingFraction : bucket?.remaining_fraction;
          if (raw != null) {
            const fraction = Number(raw);
            if (Number.isFinite(fraction)) {
              return Math.max(0, Math.min(1, fraction));
            }
          } else if (!hasExplicit && (bucket?.resetTime || bucket?.reset_time)) {
            return 0;
          }
        }
      }
    }
  }
  if (provider === "gemini" && models) {
    const fractions = terminalSpecifiedTaskExtractAgyModelFractions(
      models,
      (lower) => lower.includes("gemini") && !lower.includes("argon"),
    );
    if (fractions.length > 0) {
      if (window === "weekly") return 1.0;
      return Math.min(...fractions);
    }
  }
  if (provider === "argon" && models && window === "weekly") {
    const fractions = terminalSpecifiedTaskExtractAgyModelFractions(
      models,
      (lower) => lower.includes("argon"),
    );
    if (fractions.length > 0) {
      return Math.min(...fractions);
    }
  }
  return null;
}

function terminalSpecifiedTaskFormatAgyPercent(fraction) {
  if (fraction == null || !Number.isFinite(fraction)) return null;
  const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 1000) / 10;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

function terminalSpecifiedTaskFormatAgyProvider(groups, models, provider, displayName) {
  const weeklyFraction = terminalSpecifiedTaskAgyBucketFraction(groups, models, provider, "weekly");
  const rawH5Fraction = terminalSpecifiedTaskAgyBucketFraction(groups, models, provider, "5h");
  const weeklyExhausted = weeklyFraction != null && Number.isFinite(weeklyFraction) && weeklyFraction <= 0;
  const h5Fraction = weeklyExhausted && provider !== "argon" ? 0 : rawH5Fraction;
  const weekly = terminalSpecifiedTaskFormatAgyPercent(weeklyFraction);
  const h5 = terminalSpecifiedTaskFormatAgyPercent(h5Fraction);
  if (!weekly && !h5) return "";
  const parts = [];
  if (weekly) parts.push(`周${weekly}`);
  if (h5) parts.push(`5h${h5}`);
  return `${displayName} ${parts.join(" ")}`;
}

function terminalSpecifiedTaskAgyQuotaLabel(quotaCache) {
  if (!quotaCache || typeof quotaCache !== "object") return "";
  const groups = Array.isArray(quotaCache?.quotaSummary?.groups) ? quotaCache.quotaSummary.groups : [];
  const models = (quotaCache?.models && typeof quotaCache.models === "object") ? quotaCache.models : null;
  const sections = [];
  const claudeText = terminalSpecifiedTaskFormatAgyProvider(groups, models, "claude", "Claude");
  if (claudeText) sections.push(claudeText);
  const geminiText = terminalSpecifiedTaskFormatAgyProvider(groups, models, "gemini", "Gemini");
  if (geminiText) sections.push(geminiText);
  const argonText = terminalSpecifiedTaskFormatAgyProvider(groups, models, "argon", "Argon");
  if (argonText) sections.push(argonText);
  for (const group of groups) {
    if (terminalSpecifiedTaskClassifyAgyGroup(group) === "other") {
      const gName = group?.displayName || group?.name || "其他";
      const gBuckets = Array.isArray(group?.buckets) ? group.buckets : [];
      const bucketEffectiveFrac = (b) => {
        const hasExplicit = b?.remainingFraction !== undefined || b?.remaining_fraction !== undefined;
        const raw = b?.remainingFraction != null ? b.remainingFraction : b?.remaining_fraction;
        if (raw != null) {
          const f = Number(raw);
          return Number.isFinite(f) ? Math.max(0, Math.min(1, f)) : NaN;
        }
        return !hasExplicit && (b?.resetTime || b?.reset_time) ? 0 : NaN;
      };
      const groupWeeklyExhausted = gBuckets.some((b) => {
        if (b?.disabled === true) return false;
        const w = String(b?.window || b?.bucketId || b?.id || "").toLowerCase();
        if (!w.includes("week")) return false;
        const f = bucketEffectiveFrac(b);
        return Number.isFinite(f) && f <= 0;
      });
      const parts = [];
      for (const b of gBuckets) {
        if (b?.disabled === true) continue;
        const w = String(b?.window || b?.bucketId || b?.id || "").toLowerCase();
        const rawFrac = bucketEffectiveFrac(b);
        const frac = groupWeeklyExhausted && w.includes("5h") ? 0 : rawFrac;
        const pct = terminalSpecifiedTaskFormatAgyPercent(frac);
        if (pct) {
          const wLabel = w.includes("week") ? "周" : w.includes("5h") ? "5h" : (b.displayName || b.name || "额度");
          parts.push(`${wLabel}${pct}`);
        }
      }
      if (parts.length > 0) {
        sections.push(`${gName} ${parts.join(" ")}`);
      }
    }
  }
  if (sections.length > 0) return `额度: ${sections.join(" | ")}`;
  return "";
}

function terminalSpecifiedTaskIsPaidAgyQuotaCache(quotaCache) {
  if (!quotaCache || quotaCache.ok !== true) return false;
  const models = quotaCache.models && typeof quotaCache.models === "object" ? quotaCache.models : {};
  for (const [key, value] of Object.entries(models)) {
    if (!key.toLowerCase().includes("disabled") && value?.disabled !== true && /^gemini-4-(?:neon|carbon|argon)(?:-|$)/i.test(key)) {
      return true;
    }
  }
  const groups = Array.isArray(quotaCache.quotaSummary?.groups) ? quotaCache.quotaSummary.groups : [];
  return groups.some((group) => {
    const text = [group?.displayName, group?.name, group?.description].filter(Boolean).join(" ");
    return /\bgemini\s+4\s+(?:neon|carbon|argon)\b/i.test(text);
  });
}

// 与 AGY tab 的 getAgyPlanBadgeState 同源：paid 看 Gemini 4 Neon/Carbon/Argon 权限，
// free 看是否有 Gemini 模型/分组；两者都识别不出时返回空串（账号下拉不显示套餐标记）。
function terminalSpecifiedTaskAgyPlanKind(quotaCache) {
  if (!quotaCache || quotaCache.ok !== true) return "";
  if (terminalSpecifiedTaskIsPaidAgyQuotaCache(quotaCache)) return "paid";
  const models = quotaCache.models && typeof quotaCache.models === "object" ? quotaCache.models : {};
  const isEnabled = (key, value) => !key.toLowerCase().includes("disabled") && value?.disabled !== true;
  if (Object.entries(models).some(([key, value]) => isEnabled(key, value) && key.toLowerCase().includes("gemini"))) {
    return "free";
  }
  const groups = Array.isArray(quotaCache.quotaSummary?.groups) ? quotaCache.quotaSummary.groups : [];
  const groupText = (group) => [group?.displayName, group?.name, group?.description].filter(Boolean).join(" ");
  return groups.some((group) => /gemini/i.test(groupText(group))) ? "free" : "";
}

const terminalSpecifiedTaskDevinQuotaCache = new Map();
const terminalSpecifiedTaskCodexOauthQuotaCache = new Map();
const terminalSpecifiedTaskRefreshingAccountKeys = new Set();
const terminalSpecifiedTaskHoverCooldowns = new Map();
const terminalSpecifiedTaskAccountRowStatus = new Map();
const terminalSpecifiedTaskRowStatusTimers = new Map();
let terminalSpecifiedTaskLoadedAgent = "";
let terminalSpecifiedTaskLoadedPresets = [];
let terminalSpecifiedTaskRefreshAllRunning = false;
let terminalSpecifiedTaskRefreshAllToken = 0;
let terminalSpecifiedTaskPresetPickerState = null;

function terminalSpecifiedTaskAccountRefreshKey(agent, accountId) {
  return `${String(agent || "").trim()}:${String(accountId || "").trim()}`;
}

function terminalSpecifiedTaskAccountSupportsQuotaRefresh(agent, item) {
  if (!item || !item.id) return false;
  if (agent === "agy" || agent === "codebuddy") return true;
  if (agent === "devin") return item.client_type !== "desktop";
  if (agent === "codex") return (item.kind || "api") === "oauth";
  return false;
}

function terminalSpecifiedTaskAccountPreset(item, agent) {
  const preset = { ...item };
  preset.kind = item.kind || (agent === "claude" ? "claude" : agent === "codex" ? "api" : agent);
  preset.name = item.nickname || item.name || item.email || item.enterpriseName || item.id;
  preset.active = item.active === true || item.current === true;
  preset.favorite = item.favorite === true;
  preset.switchCount = Number(item.switch_count ?? item.switchCount ?? 0) || 0;
  preset.lastSwitchAt = Number(item.last_switch_at ?? item.lastSwitchAt ?? 0) || 0;
  preset.creditsScore = Number.NaN;
  preset.creditsLabel = "";
  preset.creditsUpdatedAt = 0;
  if (agent === "codebuddy" && item.credits && typeof item.credits === "object") {
    preset.creditsScore = Number(item.credits.totalRemaining);
    preset.creditsUpdatedAt = Number(item.credits.updatedAt) || 0;
  }
  if (agent === "devin") {
    const dq = item.quota || terminalSpecifiedTaskDevinQuotaCache.get(item.id);
    if (dq && Number.isFinite(Number(dq.overage_balance))) {
      preset.creditsScore = Number(dq.overage_balance);
      preset.creditsUpdatedAt = Number(dq.queried_at) || 0;
      const parts = [`余额 ${terminalSpecifiedTaskFormatCredits(dq.overage_balance)}`];
      if (Number.isFinite(Number(dq.daily_percentage))) {
        parts.push(`日${Math.round(Number(dq.daily_percentage))}%`);
      }
      if (Number.isFinite(Number(dq.weekly_percentage))) {
        parts.push(`周${Math.round(Number(dq.weekly_percentage))}%`);
      }
      preset.creditsLabel = parts.join(" ");
    }
  }
  if (agent === "codex" && preset.kind === "oauth") {
    const cq = item.quota || terminalSpecifiedTaskCodexOauthQuotaCache.get(item.id);
    if (cq && (Number.isFinite(Number(cq.hourly_percentage)) || Number.isFinite(Number(cq.weekly_percentage)))) {
      const wRem = Number.isFinite(Number(cq.weekly_percentage))
        ? Math.max(0, 100 - Number(cq.weekly_percentage))
        : Number.NaN;
      const weeklyExhausted = Number.isFinite(wRem) && wRem <= 0;
      const hRem = weeklyExhausted
        ? 0
        : (Number.isFinite(Number(cq.hourly_percentage))
          ? Math.max(0, 100 - Number(cq.hourly_percentage))
          : Number.NaN);
      const parts = [];
      if (Number.isFinite(hRem)) parts.push(`5h剩${Math.round(hRem)}%`);
      if (Number.isFinite(wRem)) parts.push(`7d剩${Math.round(wRem)}%`);
      if (parts.length > 0) {
        preset.creditsLabel = `额度 ${parts.join(" ")}`;
        preset.creditsScore = Math.min(
          Number.isFinite(hRem) ? hRem : 100,
          Number.isFinite(wRem) ? wRem : 100,
        );
        preset.creditsUpdatedAt = Number(cq.updatedAt) || 0;
      }
    }
  }
  if (agent === "agy") {
    preset.isPaid = terminalSpecifiedTaskIsPaidAgyQuotaCache(item.quota_cache);
    preset.planKind = terminalSpecifiedTaskAgyPlanKind(item.quota_cache);
    const percent = terminalSpecifiedTaskQuotaPercent(item.quota_cache);
    if (Number.isFinite(percent)) {
      preset.creditsScore = percent;
      preset.creditsUpdatedAt = (Number(item.quota_cached_at) || 0) * 1000;
    }
    const fullQuotaLabel = terminalSpecifiedTaskAgyQuotaLabel(item.quota_cache);
    if (fullQuotaLabel) {
      preset.creditsLabel = fullQuotaLabel;
    } else if (Number.isFinite(percent)) {
      preset.creditsLabel = `额度 ${percent.toFixed(0)}%`;
    }
  }
  return preset;
}

// 当前账号始终排在最前；其余账号按设置里的排序方式排列。
// 没有积分/额度快照的账号在“按积分”模式下回落到最近切换时间。
function terminalSpecifiedTaskSortAccountPresets(presets, agent) {
  const mode = terminalSpecifiedTaskAccountSort();
  const scoreOf = (item) => {
    const score = Number(item.creditsScore);
    return Number.isFinite(score) ? score : Number.NEGATIVE_INFINITY;
  };
  const switchDelta = (left, right) =>
    (Number(right.lastSwitchAt) || 0) - (Number(left.lastSwitchAt) || 0);
  // 收藏只作为同序时的稳定兜底，不覆盖用户选择的排序方式。
  const ordered = agent === "codex" || agent === "claude"
    ? presets.slice().sort(
        (left, right) => Number(right.favorite === true) - Number(left.favorite === true),
      )
    : presets.slice();
  const base = mode === "recent_use"
    ? terminalSpecifiedTaskSortPresets(ordered, agent)
    : ordered.sort((left, right) => {
        if (agent === "agy") {
          const paidDelta = Number(right.isPaid === true) - Number(left.isPaid === true);
          if (paidDelta !== 0) return paidDelta;
        }
        if (mode === "recent_switch") {
          return switchDelta(left, right);
        }
        if (mode === "switch_count") {
          return (Number(right.switchCount) || 0) - (Number(left.switchCount) || 0);
        }
        if (mode === "name") {
          return String(left.name || "").localeCompare(String(right.name || ""), "zh-Hans-CN");
        }
        const scoreDelta = scoreOf(right) - scoreOf(left);
        if (!Number.isNaN(scoreDelta) && scoreDelta !== 0) {
          return scoreDelta;
        }
        return switchDelta(left, right);
      });
  const finalBase = agent === "agy" && mode === "recent_use"
    ? [
        ...base.filter((item) => item.isPaid === true),
        ...base.filter((item) => item.isPaid !== true),
      ]
    : base;
  return [
    ...finalBase.filter((item) => item.active === true),
    ...finalBase.filter((item) => item.active !== true),
  ];
}

function terminalSpecifiedTaskAccountOptionText(item, agent, now) {
  const kindPrefix = agent === "codex"
    ? `[${item.kind === "oauth" ? "OAuth" : "API"}] `
    : "";
  const parts = [];
  if (item.active) {
    parts.push("当前");
  }
  parts.push(item.name || item.id);
  if (agent === "agy" && item.planKind) {
    parts.push(item.planKind === "paid" ? "付费PRO" : "免费PRO");
  }
  const model = typeof specifiedPresetModel === "function"
    ? specifiedPresetModel(item, agent)
    : "";
  if (model) {
    parts.push(model);
  }
  if (item.creditsLabel) {
    parts.push(item.creditsLabel);
  } else if (Number.isFinite(Number(item.creditsScore))) {
    parts.push(`积分 ${terminalSpecifiedTaskFormatCredits(item.creditsScore)}`);
  } else if (agent === "codebuddy") {
    parts.push("积分未知");
  }
  if (item.lastSwitchAt) {
    parts.push(
      `上次切换 ${terminalSpecifiedTaskClockText(item.lastSwitchAt)}（${terminalSpecifiedTaskRelativeTime(item.lastSwitchAt, now)}）`,
    );
  } else {
    parts.push("切换时间未记录");
  }
  return `${kindPrefix}${parts.join(" · ")}`;
}

function renderTerminalSpecifiedTaskPresetNote(agent, presets, now = Date.now()) {
  const { presetNote } = terminalSpecifiedTaskDom();
  if (!presetNote) {
    return;
  }
  if (presets.length === 0) {
    presetNote.hidden = true;
    presetNote.textContent = "";
    return;
  }
  const parts = [`现在 ${terminalSpecifiedTaskClockText(now)}`];
  const snapshotAt = presets.reduce(
    (latest, item) => Math.max(latest, Number(item.creditsUpdatedAt) || 0),
    0,
  );
  if (presets.some((item) => Number.isFinite(Number(item.creditsScore)))) {
    const label = agent === "agy" ? "额度快照" : "积分快照";
    parts.push(
      snapshotAt ? `${label} ${terminalSpecifiedTaskRelativeTime(snapshotAt, now)}更新` : `暂无${label}`,
    );
  }
  parts.push(TERMINAL_ACCOUNT_SORT_LABELS[terminalSpecifiedTaskAccountSort()]);
  presetNote.hidden = false;
  presetNote.textContent = parts.join(" · ");
}

function terminalSpecifiedTaskSortPresets(presets, agent) {
  const ranks = new Map(terminalSpecifiedTaskReadRecentPresets(agent).map((key, index) => [key, index]));
  const rank = (item) => ranks.get(terminalSpecifiedTaskPresetKey(
    item.id, item.kind || (agent === "claude" ? "claude" : agent === "codex" ? "api" : agent),
  )) ?? Infinity;
  return presets.slice().sort((left, right) => {
    const leftRank = rank(left);
    const rightRank = rank(right);
    return leftRank === rightRank ? 0 : leftRank < rightRank ? -1 : 1;
  });
}

let terminalSpecifiedTaskPresetLoadSeq = 0;

function closeTerminalSpecifiedTaskPresetMenu() {
  const picker = terminalSpecifiedTaskPresetPickerState;
  if (!picker) return;
  if (picker.hoverTimer) {
    clearTimeout(picker.hoverTimer);
    picker.hoverTimer = null;
  }
  if (!picker.menu.hidden) {
    picker.menu.hidden = true;
    picker.trigger.setAttribute("aria-expanded", "false");
    if (picker.pendingSync) {
      picker.pendingSync = false;
      syncTerminalSpecifiedTaskPresetPicker();
    }
  }
}

function positionTerminalSpecifiedTaskPresetMenu() {
  const picker = terminalSpecifiedTaskPresetPickerState;
  if (!picker || picker.menu.hidden) return;
  const triggerRect = picker.trigger.getBoundingClientRect?.();
  if (!triggerRect) return;
  const viewportWidth = window.innerWidth || document.documentElement?.clientWidth || 1024;
  const viewportHeight = window.innerHeight || document.documentElement?.clientHeight || 768;
  const margin = 8;
  const gap = 4;
  const width = Math.min(Math.max(triggerRect.width || 240, 320), viewportWidth - margin * 2);
  const spaceBelow = viewportHeight - triggerRect.bottom - gap - margin;
  const spaceAbove = triggerRect.top - gap - margin;
  const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
  const maxHeight = Math.max(96, Math.min(380, openAbove ? spaceAbove : spaceBelow));

  picker.menu.style.width = `${Math.round(width)}px`;
  picker.menu.style.maxHeight = `${Math.round(maxHeight)}px`;
  picker.menu.style.left = `${Math.round(Math.min(
    Math.max(margin, triggerRect.left),
    viewportWidth - width - margin,
  ))}px`;
  if (openAbove) {
    const actualHeight = picker.menu.getBoundingClientRect?.().height || maxHeight;
    picker.menu.style.top = `${Math.round(Math.max(margin, triggerRect.top - gap - actualHeight))}px`;
  } else {
    picker.menu.style.top = `${Math.round(triggerRect.bottom + gap)}px`;
  }
}

function applyTerminalSpecifiedTaskPickerRowStatus(statusEl, statusEntry) {
  if (!statusEl) return;
  statusEl.className = "terminal-preset-picker-option-status";
  if (!statusEntry || !statusEntry.text) {
    statusEl.hidden = true;
    statusEl.textContent = "";
    statusEl.title = "";
    return;
  }
  statusEl.hidden = false;
  statusEl.textContent = statusEntry.text;
  statusEl.title = statusEntry.title || "";
  if (statusEntry.state === "loading") {
    statusEl.classList.add("is-loading");
  } else if (statusEntry.state === "ok") {
    statusEl.classList.add("is-ok");
  } else if (statusEntry.state === "error") {
    statusEl.classList.add("is-error");
  }
}

function setTerminalSpecifiedTaskAccountRowStatus(agent, accountId, entry, ttlMs = 0) {
  const key = terminalSpecifiedTaskAccountRefreshKey(agent, accountId);
  const existingTimer = terminalSpecifiedTaskRowStatusTimers.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer);
    terminalSpecifiedTaskRowStatusTimers.delete(key);
  }
  if (!entry) {
    terminalSpecifiedTaskAccountRowStatus.delete(key);
  } else {
    terminalSpecifiedTaskAccountRowStatus.set(key, entry);
    if (ttlMs > 0) {
      const timer = setTimeout(() => {
        terminalSpecifiedTaskRowStatusTimers.delete(key);
        if (terminalSpecifiedTaskAccountRowStatus.get(key) === entry) {
          terminalSpecifiedTaskAccountRowStatus.delete(key);
          updateTerminalSpecifiedTaskPickerOptionRow(agent, accountId);
        }
      }, ttlMs);
      terminalSpecifiedTaskRowStatusTimers.set(key, timer);
    }
  }
  updateTerminalSpecifiedTaskPickerOptionRow(agent, accountId);
}

function updateTerminalSpecifiedTaskPickerOptionRow(agent, accountId, newText = undefined) {
  const picker = terminalSpecifiedTaskPresetPickerState;
  if (!picker) return;
  const key = terminalSpecifiedTaskAccountRefreshKey(agent, accountId);
  const statusEntry = terminalSpecifiedTaskAccountRowStatus.get(key) || null;
  const rows = picker.menu.querySelectorAll?.(".terminal-preset-picker-option") || [];
  for (const row of rows) {
    if (row.dataset?.value === accountId && row.dataset?.agent === agent) {
      const textEl = row.querySelector(".terminal-preset-picker-option-text");
      if (newText !== undefined && textEl) {
        textEl.textContent = newText;
        row.title = newText;
      }
      const statusEl = row.querySelector(".terminal-preset-picker-option-status");
      applyTerminalSpecifiedTaskPickerRowStatus(statusEl, statusEntry);
      break;
    }
  }
}

function syncTerminalSpecifiedTaskPresetPickerTrigger() {
  const picker = terminalSpecifiedTaskPresetPickerState;
  const { preset } = terminalSpecifiedTaskDom();
  if (!picker || !preset) return;
  const selected = preset.selectedOptions?.[0]
    || Array.from(preset.options || []).find((opt) => opt.value === preset.value)
    || preset.options?.[0]
    || null;
  const text = selected?.textContent || "正在读取预设…";
  const planKind = String(selected?.dataset?.planKind || "");
  const marker = text.match(/\s*·\s*((?:付费|免费)PRO)(?=\s*·|$)/);
  picker.triggerLabel.textContent = marker ? text.replace(marker[0], "") : text;
  const badgeKind = marker ? (marker[1] === "付费PRO" ? "paid" : "free") : planKind;
  if (badgeKind === "paid" || badgeKind === "free") {
    const badge = document.createElement("span");
    badge.className = `terminal-preset-picker-plan-badge is-${badgeKind}`;
    badge.textContent = badgeKind === "paid" ? "付费PRO" : "免费PRO";
    picker.triggerLabel.append(badge);
  }
  picker.trigger.title = selected?.title || text;
  picker.trigger.disabled = Boolean(preset.disabled);
}

function syncTerminalSpecifiedTaskPresetPicker() {
  const picker = terminalSpecifiedTaskPresetPickerState;
  const { preset } = terminalSpecifiedTaskDom();
  if (!picker || !preset) return;
  syncTerminalSpecifiedTaskPresetPickerTrigger();
  if (!picker.menu.hidden) {
    picker.pendingSync = true;
    return;
  }
  picker.pendingSync = false;
  const activeAgent = String(preset.dataset?.agent || terminalSpecifiedTaskLoadedAgent || "").trim();
  const options = Array.from(preset.options || []);
  const fragment = document.createDocumentFragment();
  for (const option of options) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "terminal-preset-picker-option";
    row.setAttribute("role", "option");
    row.dataset.value = option.value;
    row.dataset.agent = activeAgent;
    const isSelected = Boolean(option.value === preset.value && (option.value !== "" || options.length === 1));
    row.setAttribute("aria-selected", isSelected ? "true" : "false");
    row.title = option.title || option.textContent || "";

    const textEl = document.createElement("span");
    textEl.className = "terminal-preset-picker-option-text";
    const optionText = option.textContent || "";
    const marker = optionText.match(/\s*·\s*((?:付费|免费)PRO)(?=\s*·|$)/);
    textEl.textContent = marker ? optionText.replace(marker[0], "") : optionText;

    const planKind = activeAgent === "agy"
      ? (marker ? (marker[1] === "付费PRO" ? "paid" : "free") : String(option.dataset?.planKind || ""))
      : "";
    const planBadge = (planKind === "paid" || planKind === "free")
      ? document.createElement("span")
      : null;
    if (planBadge) {
      planBadge.className = `terminal-preset-picker-plan-badge is-${planKind}`;
      planBadge.textContent = planKind === "paid" ? "付费PRO" : "免费PRO";
      planBadge.title = planKind === "paid"
        ? "付费 Pro：已启用 Gemini 4 Neon/Carbon/Argon 模型权限"
        : "免费 Pro：未启用 Gemini 4 Neon/Carbon/Argon 模型权限";
    }

    const statusEl = document.createElement("span");
    statusEl.className = "terminal-preset-picker-option-status";
    const key = option.value ? terminalSpecifiedTaskAccountRefreshKey(activeAgent, option.value) : "";
    applyTerminalSpecifiedTaskPickerRowStatus(
      statusEl,
      key ? terminalSpecifiedTaskAccountRowStatus.get(key) : null,
    );

    if (planBadge) {
      row.append(textEl, planBadge, statusEl);
    } else {
      row.append(textEl, statusEl);
    }
    row.addEventListener("click", () => {
      if (picker.hoverTimer) {
        clearTimeout(picker.hoverTimer);
        picker.hoverTimer = null;
      }
      if (option.value !== "" || options.length === 1) {
        preset.value = option.value;
        preset.title = option.title || option.textContent || "";
        preset.dispatchEvent(new Event("change", { bubbles: true }));
      }
      closeTerminalSpecifiedTaskPresetMenu();
      picker.trigger.focus?.({ preventScroll: true });
    });

    const scheduleHoverRefresh = (event) => {
      if (event?.pointerType === "touch") return;
      if (picker.hoverTimer) {
        clearTimeout(picker.hoverTimer);
        picker.hoverTimer = null;
      }
      const mode = terminalSpecifiedTaskMode();
      if (mode === "consult" || !option.value || !activeAgent) return;
      const item = terminalSpecifiedTaskLoadedPresets.find((entry) => entry.id === option.value);
      if (!terminalSpecifiedTaskAccountSupportsQuotaRefresh(activeAgent, item)) return;
      picker.hoverTimer = setTimeout(() => {
        picker.hoverTimer = null;
        void refreshSingleTerminalSpecifiedTaskAccountQuota(activeAgent, option.value, { source: "hover" });
      }, 350);
    };
    const cancelHoverRefresh = () => {
      if (picker.hoverTimer) {
        clearTimeout(picker.hoverTimer);
        picker.hoverTimer = null;
      }
    };
    row.addEventListener("pointerenter", scheduleHoverRefresh);
    row.addEventListener("pointerleave", cancelHoverRefresh);
    fragment.append(row);
  }
  picker.menu.replaceChildren(fragment);
}

function openTerminalSpecifiedTaskPresetMenu() {
  const picker = terminalSpecifiedTaskPresetPickerState;
  const { preset } = terminalSpecifiedTaskDom();
  if (!picker || !preset || preset.disabled) return;
  if (!picker.menu.hidden) {
    closeTerminalSpecifiedTaskPresetMenu();
    return;
  }
  syncTerminalSpecifiedTaskPresetPicker();
  picker.menu.hidden = false;
  picker.trigger.setAttribute("aria-expanded", "true");
  positionTerminalSpecifiedTaskPresetMenu();
  const selectedRow = picker.menu.querySelector('.terminal-preset-picker-option[aria-selected="true"]')
    || picker.menu.querySelector(".terminal-preset-picker-option");
  selectedRow?.focus?.({ preventScroll: true });
  selectedRow?.scrollIntoView?.({ block: "nearest" });
}

function ensureTerminalSpecifiedTaskPresetPicker() {
  if (terminalSpecifiedTaskPresetPickerState) {
    return terminalSpecifiedTaskPresetPickerState;
  }
  const { preset, dialog } = terminalSpecifiedTaskDom();
  if (
    !preset
    || !dialog
    || typeof preset.before !== "function"
    || typeof dialog.append !== "function"
    || typeof document?.createElement !== "function"
  ) {
    return null;
  }
  const wrapper = document.createElement("div");
  wrapper.className = "terminal-preset-picker";
  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.id = "terminal-specified-task-preset-trigger";
  trigger.className = "text-input terminal-preset-picker-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  const triggerLabel = document.createElement("span");
  triggerLabel.className = "terminal-preset-picker-trigger-label";
  const caret = document.createElement("span");
  caret.className = "terminal-preset-picker-caret";
  caret.setAttribute("aria-hidden", "true");
  caret.textContent = "▾";
  trigger.append(triggerLabel, caret);
  wrapper.append(trigger);

  const menu = document.createElement("div");
  menu.id = "terminal-specified-task-preset-menu";
  menu.className = "terminal-preset-picker-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;

  preset.before(wrapper);
  preset.classList.add("terminal-preset-native-select");
  preset.setAttribute("aria-hidden", "true");
  preset.tabIndex = -1;
  dialog.append(menu);

  const picker = {
    wrapper,
    trigger,
    triggerLabel,
    menu,
    hoverTimer: null,
    pendingSync: false,
  };
  terminalSpecifiedTaskPresetPickerState = picker;

  trigger.addEventListener("click", () => {
    openTerminalSpecifiedTaskPresetMenu();
  });
  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      openTerminalSpecifiedTaskPresetMenu();
    }
  });
  menu.addEventListener("keydown", (event) => {
    const rows = Array.from(menu.querySelectorAll(".terminal-preset-picker-option"));
    if (!rows.length) return;
    const currentIndex = rows.indexOf(document.activeElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      rows[(currentIndex + 1 + rows.length) % rows.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      rows[(currentIndex - 1 + rows.length) % rows.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      rows[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      rows[rows.length - 1]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeTerminalSpecifiedTaskPresetMenu();
      trigger.focus({ preventScroll: true });
    }
  });
  document.addEventListener("pointerdown", (event) => {
    if (menu.hidden) return;
    if (wrapper.contains(event.target) || menu.contains(event.target)) return;
    closeTerminalSpecifiedTaskPresetMenu();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !menu.hidden) {
      event.preventDefault();
      event.stopPropagation();
      closeTerminalSpecifiedTaskPresetMenu();
      trigger.focus({ preventScroll: true });
    }
  }, true);
  window.addEventListener("resize", () => {
    if (!menu.hidden) positionTerminalSpecifiedTaskPresetMenu();
  });
  syncTerminalSpecifiedTaskPresetPicker();
  return picker;
}

function updateTerminalSpecifiedTaskAccountOptionInPlace(agent, accountId, updatedRawItem) {
  const { preset } = terminalSpecifiedTaskDom();
  if (!preset || terminalSpecifiedTaskLoadedAgent !== agent || terminalSpecifiedTaskMode() === "consult") {
    return;
  }
  const index = terminalSpecifiedTaskLoadedPresets.findIndex((entry) => entry.id === accountId);
  if (index === -1) return;
  const now = Date.now();
  const updatedPreset = terminalSpecifiedTaskAccountPreset(updatedRawItem, agent);
  updatedPreset._rawItem = updatedRawItem;
  terminalSpecifiedTaskLoadedPresets[index] = updatedPreset;

  const newText = terminalSpecifiedTaskAccountOptionText(updatedPreset, agent, now);
  const opt = Array.from(preset.options || []).find((entry) => entry.value === accountId);
  if (opt) {
    opt.textContent = newText;
    opt.title = newText;
  }
  if (preset.value === accountId) {
    preset.title = newText;
  }
  renderTerminalSpecifiedTaskPresetNote(agent, terminalSpecifiedTaskLoadedPresets, now);
  updateTerminalSpecifiedTaskPickerOptionRow(agent, accountId, newText);
  syncTerminalSpecifiedTaskPresetPickerTrigger();
}

function terminalSpecifiedTaskQuotaSummaryLabel(agent, item) {
  if (!item || typeof item !== "object") {
    return "";
  }
  const preset = terminalSpecifiedTaskAccountPreset(item, agent);
  if (preset.creditsLabel) {
    return preset.creditsLabel;
  }
  if (Number.isFinite(preset.creditsScore)) {
    return agent === "codebuddy"
      ? `积分 ${terminalSpecifiedTaskFormatCredits(preset.creditsScore)}`
      : `额度 ${preset.creditsScore}`;
  }
  return "";
}

function formatTerminalAgyWeeklyActivateTime(fireAtMillis) {
  const ms = Number(fireAtMillis);
  if (!Number.isFinite(ms) || ms <= 0) return "-";
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "-";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function notifyTerminalAgyWeeklyActivations(input) {
  const rawList = Array.isArray(input) ? input : input ? [input] : [];
  const list = rawList.filter((item) => item && item.enabled !== false && Number(item.fire_at_millis) > 0);
  if (!list.length) {
    return;
  }
  let message = "";
  let tone = "info";
  let duration = 5000;
  if (list.length === 1) {
    const item = list[0];
    const label = item.account_name || item.account_id || "AGY 账号";
    const timeStr = formatTerminalAgyWeeklyActivateTime(item.fire_at_millis);
    if (item.action === "created" || item.action === "updated") {
      message = `已自动排程 AGY 周限恢复激活：${label}（${timeStr}）`;
      tone = "ok";
      duration = 6000;
    } else {
      message = `AGY 周限恢复定时激活已就绪：${label}（${timeStr}）`;
      tone = "info";
      duration = 5000;
    }
  } else {
    const changedCount = list.filter((it) => it.action === "created" || it.action === "updated").length;
    const preview = list
      .slice(0, 2)
      .map((it) => `${it.account_name || it.account_id || "AGY 账号"}（${formatTerminalAgyWeeklyActivateTime(it.fire_at_millis)}）`)
      .join("、")
      + (list.length > 2 ? ` 等 ${list.length} 个` : "");
    if (changedCount > 0) {
      message = `已为 ${list.length} 个 AGY 账号配置周限恢复定时激活（新增/更新 ${changedCount} 个）：${preview}`;
      tone = "ok";
      duration = 7000;
    } else {
      message = `${list.length} 个 AGY 账号已有周限恢复定时激活：${preview}`;
      tone = "info";
      duration = 6000;
    }
  }
  if (typeof showToast === "function") {
    showToast(message, tone, duration, { source: "agy-weekly-activate" });
  } else if (typeof updateStatus === "function") {
    updateStatus(message, tone, { source: "agy-weekly-activate" });
  }
}

async function refreshSingleTerminalSpecifiedTaskAccountQuota(agent, accountId, options = {}) {
  const id = String(accountId || "").trim();
  if (!agent || !id) return { skipped: true };
  const key = terminalSpecifiedTaskAccountRefreshKey(agent, id);
  const loadedItem = terminalSpecifiedTaskLoadedPresets.find((entry) => entry.id === id);
  const rawItem = loadedItem?._rawItem || loadedItem;
  const accountName = String(
    rawItem?.nickname || rawItem?.name || rawItem?.email || rawItem?.enterpriseName || loadedItem?.name || id,
  ).trim();
  const beforeLabel = terminalSpecifiedTaskQuotaSummaryLabel(agent, rawItem);
  if (loadedItem && !terminalSpecifiedTaskAccountSupportsQuotaRefresh(agent, rawItem)) {
    return { unsupported: true };
  }
  if (terminalSpecifiedTaskRefreshingAccountKeys.has(key)) {
    return { skipped: true };
  }
  if (options.source === "hover") {
    const cooldown = terminalSpecifiedTaskHoverCooldowns.get(key);
    if (cooldown && Date.now() < cooldown.until) {
      return { skipped: true, cached: true };
    }
  }

  terminalSpecifiedTaskRefreshingAccountKeys.add(key);
  setTerminalSpecifiedTaskAccountRowStatus(agent, id, { state: "loading", text: "刷新中…" });
  try {
    let nextRaw = rawItem ? { ...rawItem } : { id };
    let weeklyActivation = null;
    if (agent === "agy") {
      const res = await requestJson(`/api/agy/presets/${encodeURIComponent(id)}/quota`);
      if (res && res.ok === false) {
        throw new Error(res.error || "AGY 额度查询失败");
      }
      weeklyActivation = res?.weeklyActivation || null;
      nextRaw = {
        ...nextRaw,
        quota_cache: res,
        quota_cached_at: Math.floor(Date.now() / 1000),
      };
    } else if (agent === "codebuddy") {
      const res = await requestJson(`/api/auth/codebuddy-accounts/${encodeURIComponent(id)}/credits`);
      if (!res?.ok) {
        throw new Error(res?.error || "积分查询失败");
      }
      nextRaw = { ...nextRaw, credits: res };
    } else if (agent === "devin") {
      const res = await requestJson(`/api/auth/devin-accounts/${encodeURIComponent(id)}/quota`);
      const quota = {
        ...res,
        queried_at: Number(res?.queried_at) || Date.now(),
      };
      terminalSpecifiedTaskDevinQuotaCache.set(id, quota);
      nextRaw = { ...nextRaw, quota };
    } else if (agent === "codex") {
      const res = await requestJson(
        `/api/auth/presets/${encodeURIComponent(id)}/refresh-quota`,
        { method: "PUT" },
      );
      const details = res?.preset?.details || {};
      const quota = {
        hourly_percentage: details.hourly_percentage,
        weekly_percentage: details.weekly_percentage,
        hourly_reset_time: details.hourly_reset_time,
        weekly_reset_time: details.weekly_reset_time,
        updatedAt: Date.now(),
      };
      terminalSpecifiedTaskCodexOauthQuotaCache.set(id, quota);
      nextRaw = { ...nextRaw, quota };
    } else {
      return { unsupported: true };
    }

    const afterLabel = terminalSpecifiedTaskQuotaSummaryLabel(agent, nextRaw);
    if (typeof window !== "undefined" && window.WebClxMessageBasket) {
      window.WebClxMessageBasket.recordQuotaChange({
        provider: agent,
        accountId: id,
        accountName,
        beforeLabel,
        afterLabel,
      });
    }

    terminalSpecifiedTaskHoverCooldowns.set(key, { until: Date.now() + 15_000, status: "ok" });
    updateTerminalSpecifiedTaskAccountOptionInPlace(agent, id, nextRaw);
    setTerminalSpecifiedTaskAccountRowStatus(
      agent,
      id,
      { state: "ok", text: "已更新" },
      2500,
    );
    if (options?.source !== "all" && weeklyActivation) {
      notifyTerminalAgyWeeklyActivations(weeklyActivation);
    }
    return { ok: true, weeklyActivation };
  } catch (error) {
    const errMsg = error?.message || "刷新失败";
    if (typeof window !== "undefined" && window.WebClxMessageBasket) {
      window.WebClxMessageBasket.recordQuotaChange({
        provider: agent,
        accountId: id,
        accountName,
        error: errMsg,
      });
    }
    terminalSpecifiedTaskHoverCooldowns.set(key, { until: Date.now() + 5_000, status: "error", error: errMsg });
    setTerminalSpecifiedTaskAccountRowStatus(
      agent,
      id,
      { state: "error", text: "刷新失败", title: errMsg },
      4000,
    );
    return { ok: false, error: errMsg };
  } finally {
    terminalSpecifiedTaskRefreshingAccountKeys.delete(key);
  }
}

async function refreshAllTerminalSpecifiedTaskQuotas() {
  if (terminalSpecifiedTaskRefreshAllRunning) {
    return;
  }
  const dom = terminalSpecifiedTaskDom();
  const agent = terminalSpecifiedTaskAgent();
  if (!terminalSpecifiedTaskHasAccounts(agent) || terminalSpecifiedTaskMode() === "consult") {
    return;
  }

  terminalSpecifiedTaskRefreshAllRunning = true;
  const token = ++terminalSpecifiedTaskRefreshAllToken;
  const defaultBtnText = "刷新所有账号额度";
  if (dom.refreshQuotas) {
    dom.refreshQuotas.disabled = true;
    dom.refreshQuotas.textContent = "刷新中…";
  }

  const stillActive = () =>
    token === terminalSpecifiedTaskRefreshAllToken
    && terminalSpecifiedTaskAgent() === agent
    && terminalSpecifiedTaskMode() !== "consult"
    && (dom.dialog ? dom.dialog.open !== false : true);

  try {
    if (terminalSpecifiedTaskLoadedAgent !== agent) {
      await loadTerminalSpecifiedTaskPresets();
    }
    if (!stillActive()) return;

    const items = terminalSpecifiedTaskLoadedPresets.slice();
    if (agent === "claude") {
      await loadTerminalSpecifiedTaskPresets();
      if (stillActive()) {
        setTerminalSpecifiedTaskStatus("Claude 预设暂不支持额度查询，已刷新账号列表。", "info");
      }
      return;
    }

    if (agent === "codex") {
      const oauthItems = items.filter((item) => (item.kind || "api") === "oauth");
      if (!oauthItems.length) {
        await loadTerminalSpecifiedTaskPresets();
        if (stillActive()) {
          setTerminalSpecifiedTaskStatus("当前没有可刷新额度的 Codex OAuth 账号。", "info");
        }
        return;
      }
      setTerminalSpecifiedTaskStatus(`正在刷新 ${oauthItems.length} 个 Codex OAuth 账号额度…`, "info");
      const res = await requestJson("/api/auth/presets/refresh-all-quotas", { method: "PUT" });
      try {
        const authPresetRes = await requestJson("/api/auth/presets");
        const list = Array.isArray(authPresetRes?.presets) ? authPresetRes.presets : [];
        for (const p of list) {
          if (!p?.id || !p.details) continue;
          const updatedAt = Date.parse(p.details.last_refresh || p.last_refresh || "") || Date.now();
          terminalSpecifiedTaskCodexOauthQuotaCache.set(p.id, {
            hourly_percentage: p.details.hourly_percentage,
            weekly_percentage: p.details.weekly_percentage,
            hourly_reset_time: p.details.hourly_reset_time,
            weekly_reset_time: p.details.weekly_reset_time,
            updatedAt,
          });
        }
      } catch (_) {}
      await loadTerminalSpecifiedTaskPresets();
      if (!stillActive()) return;
      const failures = Array.isArray(res?.failures) ? res.failures : [];
      if (failures.length > 0) {
        const detail = failures.slice(0, 2).map((f) => `${f.name || f.preset_id || "账号"}（${f.error || "失败"}）`).join("；");
        setTerminalSpecifiedTaskStatus(`Codex OAuth 额度刷新完成，失败 ${failures.length} 个：${detail}`, "warn");
      } else {
        setTerminalSpecifiedTaskStatus(`已刷新全部 ${oauthItems.length} 个 Codex OAuth 账号额度。`, "ok");
      }
      return;
    }

    if (agent === "agy") {
      const ids = items.map((item) => item.id).filter(Boolean);
      if (!ids.length) {
        setTerminalSpecifiedTaskStatus("没有可刷新的 AGY 账号。", "info");
        return;
      }
      setTerminalSpecifiedTaskStatus(`正在刷新全部 ${ids.length} 个 AGY 账号额度…`, "info");
      let batchRes = null;
      try {
        batchRes = await requestJson("/api/agy/presets/quota-all", {
          method: "POST",
          body: JSON.stringify({ ids }),
        });
      } catch (_) {
        batchRes = null;
      }
      if (batchRes?.ok === true && batchRes.task) {
        let task = batchRes.task;
        let lastCompleted = Number(task.completed || 0);
        for (let step = 0; step < 120 && task?.running && stillActive(); step++) {
          if (dom.refreshQuotas) {
            dom.refreshQuotas.textContent = `刷新中 ${lastCompleted}/${Number(task.total || ids.length)}…`;
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
          if (!stillActive()) break;
          let taskState = null;
          try {
            taskState = window.WebClxAgyTaskStatus
              ? await window.WebClxAgyTaskStatus.fetch({
                  fetcher: () => requestJson("/api/agy/tasks/status"),
                  ttlMs: 800,
                })
              : await requestJson("/api/agy/tasks/status");
          } catch (_) {
            taskState = null;
          }
          if (!taskState?.quota_all) break;
          task = taskState.quota_all;
          const nextCompleted = Number(task.completed || 0);
          if (nextCompleted !== lastCompleted) {
            lastCompleted = nextCompleted;
            await loadTerminalSpecifiedTaskPresets();
          }
        }
        if (!stillActive()) return;
        await loadTerminalSpecifiedTaskPresets();
        const succeeded = Number(task?.succeeded || 0);
        const failed = Number(task?.failed || 0);
        const errors = Array.isArray(task?.errors) ? task.errors : [];
        const detail = errors.length ? `（${errors.slice(0, 2).join("；")}）` : "";
        setTerminalSpecifiedTaskStatus(
          `AGY 额度刷新完成：成功 ${succeeded} 个${failed ? `，失败 ${failed} 个${detail}` : ""}`,
          failed ? "warn" : "ok",
        );
        notifyTerminalAgyWeeklyActivations(task?.weekly_activations);
        return;
      }
      // 兜底：若批量接口不可用，顺序刷新单账号
      let succeeded = 0;
      let failed = 0;
      const weeklyActivations = [];
      for (let i = 0; i < items.length && stillActive(); i++) {
        if (dom.refreshQuotas) {
          dom.refreshQuotas.textContent = `刷新中 ${i + 1}/${items.length}…`;
        }
        const r = await refreshSingleTerminalSpecifiedTaskAccountQuota("agy", items[i].id, { source: "all" });
        if (r?.ok) {
          succeeded++;
          if (r.weeklyActivation?.enabled) {
            weeklyActivations.push(r.weeklyActivation);
          }
        } else if (r?.ok === false) {
          failed++;
        }
      }
      if (!stillActive()) return;
      await loadTerminalSpecifiedTaskPresets();
      setTerminalSpecifiedTaskStatus(
        `AGY 额度刷新完成：成功 ${succeeded} 个${failed ? `，失败 ${failed} 个` : ""}`,
        failed ? "warn" : "ok",
      );
      notifyTerminalAgyWeeklyActivations(weeklyActivations);
      return;
    }

    // codebuddy / devin
    const targets = items.filter((item) => terminalSpecifiedTaskAccountSupportsQuotaRefresh(agent, item._rawItem || item));
    if (!targets.length) {
      setTerminalSpecifiedTaskStatus(
        agent === "devin" ? "没有支持额度查询的 Devin CLI 账号。" : "没有可刷新额度的账号。",
        "info",
      );
      return;
    }
    const label = agent === "codebuddy" ? "CodeBuddy 积分" : "Devin 额度";
    setTerminalSpecifiedTaskStatus(`正在刷新全部 ${targets.length} 个 ${label}…`, "info");
    let succeeded = 0;
    let failed = 0;
    const errors = [];
    for (let i = 0; i < targets.length && stillActive(); i++) {
      const item = targets[i];
      if (dom.refreshQuotas) {
        dom.refreshQuotas.textContent = `刷新中 ${i + 1}/${targets.length}…`;
      }
      const r = await refreshSingleTerminalSpecifiedTaskAccountQuota(agent, item.id, { source: "all" });
      if (r?.ok) {
        succeeded++;
      } else if (r?.ok === false) {
        failed++;
        if (r.error) errors.push(`${item.name || item.id}：${r.error}`);
      }
    }
    if (!stillActive()) return;
    await loadTerminalSpecifiedTaskPresets();
    const detail = errors.length ? `（${errors.slice(0, 2).join("；")}）` : "";
    setTerminalSpecifiedTaskStatus(
      `${label}刷新完成：成功 ${succeeded} 个${failed ? `，失败 ${failed} 个${detail}` : ""}`,
      failed ? "warn" : "ok",
    );
  } catch (error) {
    if (stillActive()) {
      setTerminalSpecifiedTaskStatus(`刷新额度失败：${error?.message || "未知错误"}`, "warn");
    }
  } finally {
    terminalSpecifiedTaskRefreshAllRunning = false;
    const latestDom = terminalSpecifiedTaskDom();
    if (latestDom.refreshQuotas) {
      latestDom.refreshQuotas.disabled = Boolean(terminalSpecifiedTaskId);
      latestDom.refreshQuotas.textContent = defaultBtnText;
    }
  }
}

async function loadTerminalSpecifiedTaskPresets() {
  const loadSeq = ++terminalSpecifiedTaskPresetLoadSeq;
  const { preset, presetNote } = terminalSpecifiedTaskDom();
  if (!preset) {
    return;
  }
  const currentMode = terminalSpecifiedTaskMode();
  if (currentMode === "consult") {
    const previous = preset.dataset.agent === "consult" ? preset.value : "";
    if (preset.dataset.agent !== "consult") {
      const loadingOpt = document.createElement("option");
      loadingOpt.value = "";
      loadingOpt.textContent = "正在读取预设…";
      preset.replaceChildren(loadingOpt);
      delete preset.dataset.agent;
      terminalSpecifiedTaskLoadedAgent = "";
      terminalSpecifiedTaskLoadedPresets = [];
    }
    preset.disabled = true;
    syncTerminalSpecifiedTaskPresetPicker();
    try {
      const response = await requestJson("/api/agent/api-presets");
      if (loadSeq !== terminalSpecifiedTaskPresetLoadSeq || terminalSpecifiedTaskMode() !== "consult") {
        return;
      }
      const raw = (Array.isArray(response?.presets) ? response.presets : []).filter((item) => !item?.disabled);
      const currentId = String(response?.current_preset_id || "").trim();
      preset.dataset.activeId = currentId;
      preset.replaceChildren();
      for (const item of raw) {
        const option = document.createElement("option");
        option.value = item.id;
        option.dataset.kind = "api";
        option.dataset.presetName = String(item.name || "").trim();
        option.dataset.presetModel = String(item.model || "").trim();
        option.dataset.active = String(Boolean(currentId && item.id === currentId));
        const parts = [];
        if (currentId && item.id === currentId) parts.push("当前");
        parts.push(item.name || item.id);
        if (item.model) parts.push(item.model);
        const text = `[API] ${parts.join(" · ")}`;
        option.textContent = text;
        option.title = `${text}${item.base_url ? ` (${item.base_url})` : ""}`;
        preset.append(option);
      }
      if (raw.length === 0) {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "暂无可用 API 预设（请先在 LLM_API 配置）";
        preset.append(option);
      } else {
        let selectedOpt = null;
        if (terminalSpecifiedTaskPreferredConsultPreset) {
          selectedOpt = matchConsultApiPresetOption(preset, terminalSpecifiedTaskPreferredConsultPreset, "unique_contains");
        }
        if (!selectedOpt && previous) {
          selectedOpt = Array.from(preset.options).find((o) => o.value === previous) || null;
        }
        if (!selectedOpt && currentId) {
          selectedOpt = Array.from(preset.options).find((o) => o.value === currentId) || null;
        }
        if (selectedOpt) {
          preset.value = selectedOpt.value;
        } else if (preset.options[0]) {
          preset.value = preset.options[0].value;
        }
      }
      preset.title = preset.selectedOptions?.[0]?.title || preset.selectedOptions?.[0]?.textContent || "";
      preset.dataset.agent = "consult";
      terminalSpecifiedTaskLoadedAgent = "consult";
      terminalSpecifiedTaskLoadedPresets = [];
      preset.disabled = Boolean(terminalSpecifiedTaskId);
      if (presetNote) {
        presetNote.hidden = raw.length === 0;
        presetNote.textContent = raw.length > 0
          ? `共 ${raw.length} 个直连/代理 API 预设可用${response?.effective?.model ? ` · 当前模型 ${response.effective.model}` : ""}`
          : "";
      }
      syncTerminalSpecifiedTaskPresetPicker();
    } catch (error) {
      if (loadSeq !== terminalSpecifiedTaskPresetLoadSeq) {
        return;
      }
      if (preset.dataset.agent !== "consult") {
        const errOpt = document.createElement("option");
        errOpt.value = "";
        errOpt.textContent = "读取 API 预设失败";
        preset.replaceChildren(errOpt);
      }
      setTerminalSpecifiedTaskStatus(`读取 API 预设失败：${error.message}`, "warn");
      preset.disabled = false;
      syncTerminalSpecifiedTaskPresetPicker();
    }
    return;
  }

  const agent = terminalSpecifiedTaskAgent();
  if (!terminalSpecifiedTaskHasAccounts(agent)) {
    preset.replaceChildren();
    delete preset.dataset.agent;
    terminalSpecifiedTaskLoadedAgent = agent;
    terminalSpecifiedTaskLoadedPresets = [];
    preset.disabled = true;
    renderTerminalSpecifiedTaskPresetNote(agent, []);
    syncTerminalSpecifiedTaskPresetPicker();
    return;
  }
  const previous = preset.dataset.agent === agent ? preset.value : "";
  if (preset.dataset.agent !== agent) {
    const loadingOpt = document.createElement("option");
    loadingOpt.value = "";
    loadingOpt.textContent = "正在读取账号…";
    preset.replaceChildren(loadingOpt);
    delete preset.dataset.agent;
    terminalSpecifiedTaskLoadedAgent = "";
    terminalSpecifiedTaskLoadedPresets = [];
  }
  preset.disabled = true;
  syncTerminalSpecifiedTaskPresetPicker();
  try {
    let rawItems = [];
    if (agent === "codex") {
      const response = await requestJson("/api/auth/codex-accounts");
      rawItems = (Array.isArray(response?.accounts) ? response.accounts : [])
        .filter((item) => !item?.disabled);
    } else if (agent === "claude") {
      const response = await requestJson("/api/auth/claude-presets");
      const raw = Array.isArray(response?.presets) ? response.presets : [];
      rawItems = raw
        .filter((item) => item?.id && !item.disabled && ![
          item.name, item.provider_name, item.account, item.base_url, item.endpoint, item.management_url,
        ].some((value) => /sub2api/i.test(String(value || ""))));
    } else if (agent === "codebuddy") {
      const response = await requestJson("/api/auth/codebuddy-accounts");
      rawItems = (Array.isArray(response) ? response : (Array.isArray(response?.accounts) ? response.accounts : []))
        .filter((item) => !item?.disabled);
    } else if (agent === "devin") {
      const response = await requestJson("/api/auth/devin-accounts");
      rawItems = (Array.isArray(response) ? response : (Array.isArray(response?.accounts) ? response.accounts : []))
        .filter((item) => !item?.disabled);
    } else if (agent === "agy") {
      const response = await requestJson("/api/agy/presets");
      rawItems = (Array.isArray(response) ? response : (Array.isArray(response?.presets) ? response.presets : []))
        .filter((item) => !item?.disabled);
    }

    // 慢请求返回时若已切换到其它智能体/模式或有更新的加载，丢弃过期结果。
    if (loadSeq !== terminalSpecifiedTaskPresetLoadSeq || terminalSpecifiedTaskMode() === "consult" || terminalSpecifiedTaskAgent() !== agent) {
      return;
    }
    let presets = rawItems.map((item) => {
      const normalized = terminalSpecifiedTaskAccountPreset(item, agent);
      normalized._rawItem = item;
      return normalized;
    });
    presets = terminalSpecifiedTaskSortAccountPresets(presets, agent);
    const now = Date.now();
    const recent = new Set(terminalSpecifiedTaskReadRecentPresets(agent));
    const first = presets[0];
    const recentId = first && recent.has(terminalSpecifiedTaskPresetKey(
      first.id, first.kind || (agent === "claude" ? "claude" : agent === "codex" ? "api" : agent),
    )) ? first.id : "";
    let activeId = "";
    for (const item of presets) {
      if (item.active) {
        activeId = item.id;
        break;
      }
    }
    const preferredId = presets.some((item) => item.id === previous)
      ? previous
      : (activeId || recentId);
    preset.dataset.activeId = activeId;

    preset.replaceChildren();
    for (const item of presets) {
      const option = document.createElement("option");
      option.value = item.id;
      option.dataset.kind = item.kind || (agent === "claude" ? "claude" : "api");
      if (agent === "agy") option.dataset.planKind = item.planKind || "";
      const text = terminalSpecifiedTaskAccountOptionText(item, agent, now);
      option.textContent = text;
      option.title = text;
      option.selected = item.id === preferredId || (!preferredId && item.active);
      preset.append(option);
    }
    if (!preset.value && presets[0]) {
      preset.value = presets[0].id;
    }
    preset.title = preset.selectedOptions?.[0]?.title || preset.selectedOptions?.[0]?.textContent || "";
    if (presets.length === 0) {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "没有可用账号";
      preset.append(option);
    }
    renderTerminalSpecifiedTaskPresetNote(agent, presets, now);
    preset.dataset.agent = agent;
    terminalSpecifiedTaskLoadedAgent = agent;
    terminalSpecifiedTaskLoadedPresets = presets;
    preset.disabled = Boolean(terminalSpecifiedTaskId);
    syncTerminalSpecifiedTaskPresetPicker();
    renderTerminalSpecifiedTaskNewGroupSummary();
  } catch (error) {
    if (loadSeq !== terminalSpecifiedTaskPresetLoadSeq) {
      return;
    }
    if (preset.dataset.agent !== agent) {
      const errOpt = document.createElement("option");
      errOpt.value = "";
      errOpt.textContent = "读取账号失败";
      preset.replaceChildren(errOpt);
      terminalSpecifiedTaskLoadedAgent = "";
      terminalSpecifiedTaskLoadedPresets = [];
    }
    setTerminalSpecifiedTaskStatus(`读取账号失败：${error.message}`, "warn");
    preset.disabled = false;
    syncTerminalSpecifiedTaskPresetPicker();
  }
}

function showTerminalCodexTaskResult(record, { source = "specified" } = {}) {
  const { dialog } = terminalSpecifiedTaskDom();
  renderTerminalSpecifiedTaskRecord(record);
  if (dialog && !dialog.open) {
    dialog.dataset.source = source;
    dialog.showModal();
  }
}

async function openTerminalSpecifiedTaskDialog(trigger = null, options = {}) {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.dialog) {
    return;
  }
  const sourceSession = terminalSpecifiedTaskCurrentSession();
  terminalSpecifiedTaskSourcePath = options.sourcePath === undefined
    ? terminalSpecifiedTaskCurrentPath()
    : String(options.sourcePath || "");
  terminalSpecifiedTaskSourceName = options.sourceTerminalName === undefined
    ? String(sourceSession?.name || "").trim()
    : String(options.sourceTerminalName || "").trim();
  terminalSpecifiedTaskTerminalNameOverride = String(options.terminalName || "").trim();
  terminalSpecifiedTaskNamingAction = options.namingAction
    ? specifiedPresetSessionAction(options.namingAction)
    : "";
  terminalSpecifiedTaskReviewPrompt = "";
  terminalSpecifiedTaskGroupReviewAutoJoined = false;
  terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
  terminalSpecifiedTaskSessionFieldPinned = options.showSessionField === true;
  terminalSpecifiedTaskAgentPinned = options.lockAgent === true;
  terminalSpecifiedTaskSourceAgent = String(options.sourceAgent || "").trim();
  terminalSpecifiedTaskQuestionSessionId = String(options.questionSessionId || "").trim();
  terminalSpecifiedTaskConversationTransfer = options.conversationTransfer === true;
  terminalSpecifiedTaskPreferredConsultPreset = String(options.preset || "").trim();
  terminalSpecifiedTaskActiveConsultSkillName = "";
  terminalSpecifiedTaskLaunchTerminal = typeof options.launchTerminal === "function"
    ? options.launchTerminal
    : launchTerminalSpecifiedPreset;
  terminalSpecifiedTaskPageStatus = typeof options.updatePageStatus === "function"
    ? options.updatePageStatus
    : null;
  terminalSpecifiedTaskFutureMode = options.futureTask === true;
  terminalSpecifiedTaskFutureEdit = options.futureTaskEdit || null;
  if (dom.scheduleField) {
    dom.scheduleField.hidden = !terminalSpecifiedTaskFutureMode;
  }
  if (dom.saveProfilePanel) {
    dom.saveProfilePanel.hidden = true;
  }
  if (dom.consultResultActions) {
    dom.consultResultActions.hidden = true;
  }
  terminalSpecifiedTaskTrigger = trigger;
  if (options.consultSystemPrompt !== undefined && dom.consultSystemPrompt) {
    dom.consultSystemPrompt.value = String(options.consultSystemPrompt || "");
  } else if (!options.consultAgent && dom.consultSystemPrompt) {
    dom.consultSystemPrompt.value = "";
  }
  if (options.outputFile !== undefined && dom.consultOutputFile) {
    dom.consultOutputFile.value = String(options.outputFile || "");
  }
  if (dom.consultSchema && options.outputSchema === undefined && options.mode === "consult") {
    dom.consultSchema.value = "";
  }
  if (options.resetPreset === true && dom.preset) {
    dom.preset.value = "";
    delete dom.preset.dataset.agent;
  }
  terminalSpecifiedTaskSelectAgent(options.agent || terminalSpecifiedTaskAgent() || "codex");
  const targetMode = String(options.mode || "fixed").trim() || "fixed";
  const modeRadio = dom.form?.querySelector(
    `input[name="terminal-specified-task-mode"][value="${targetMode}"]`,
  );
  if (modeRadio) {
    modeRadio.checked = true;
  }
  if (dom.sessionOnly) {
    dom.sessionOnly.checked = options.temporary === true;
  }
  if (options.temporary !== undefined) {
    const scope = dom.form?.querySelector(
      `input[name="terminal-specified-task-preset-scope"][value="${options.temporary === true ? "terminal" : "global"}"]`,
    );
    if (scope) {
      scope.checked = true;
    }
  }
  if (options.sessionAction) {
    const action = dom.form?.querySelector(
      `input[name="terminal-specified-task-session-action"][value="${options.sessionAction}"]`,
    );
    if (action) {
      action.checked = true;
    }
  }
  if (dom.sessionId && options.sessionId !== undefined) {
    dom.sessionId.value = String(options.sessionId || "").trim();
  }
  if (dom.agyContinue) {
    dom.agyContinue.checked = options.agyContinue !== undefined
      ? options.agyContinue === true
      : (!dom.sessionId?.value);
  }
  if (dom.task && terminalSpecifiedTaskImportedTitle) {
    const cleared = terminalSpecifiedTaskSyncImportedTitleValue(
      dom.task.value,
      terminalSpecifiedTaskImportedTitle,
      "",
      false,
    );
    dom.task.value = cleared.task;
  }
  terminalSpecifiedTaskImportedTitle = "";
  if (dom.task && options.resetTask === true) {
    dom.task.value = "";
  }
  if (dom.task && options.initialTask !== undefined) {
    dom.task.value = String(options.initialTask || "");
  }
  if (dom.title) {
    dom.title.textContent = options.title ? String(options.title) : "指定预设临时执行";
  }
  await refreshTerminalSpecifiedTaskWorkspaceHistory();
  renderTerminalSpecifiedTaskWorkspaceChoices();
  renderTerminalSpecifiedTaskFavoriteChoices();
  if (dom.terminalNameSuffix) {
    dom.terminalNameSuffix.value = options.terminalNameSuffix !== undefined
      ? String(options.terminalNameSuffix || "")
      : (terminalSpecifiedTaskSessionAction() === "ask"
          ? "调用skill读取codex session并回答问题"
          : "");
  }
  await setTerminalSpecifiedTaskSourcePath(terminalSpecifiedTaskSourcePath);
  if (dom.terminalName) {
    dom.terminalName.value = terminalSpecifiedTaskSourceName;
    dom.terminalName.title = terminalSpecifiedTaskSourceName;
  }
  if (dom.importTitle) {
    dom.importTitle.checked = true;
  }
  if (dom.autoCompact) {
    dom.autoCompact.checked = true;
  }
  if (dom.group) {
    renderTerminalSpecifiedTaskGroupChoices();
    const preferredGroupToken = String(options.defaultGroupToken || "").trim();
    if (
      preferredGroupToken
      && Array.from(dom.group.options || []).some((option) => option.value === preferredGroupToken)
    ) {
      dom.group.value = preferredGroupToken;
    }
    dom.joinGroup.checked = false;
    dom.group.disabled = true;
  }
  if (dom.groupRole) {
    const preferredGroupRole = String(
      options.defaultGroupRole || (terminalSpecifiedTaskReviewSelected() ? "reviewer" : "executor"),
    ).trim();
    if (Array.from(dom.groupRole.options || []).some((option) => option.value === preferredGroupRole)) {
      dom.groupRole.value = preferredGroupRole;
    }
  }
  if (dom.newGroup) {
    dom.newGroup.checked = false;
  }
  if (dom.newGroupCount) {
    dom.newGroupCount.value = "2";
    dom.newGroupCount.disabled = true;
  }
  if (dom.newGroupName) {
    dom.newGroupName.value = terminalSpecifiedTaskNormalizeGroupName(options.createGroupName);
  }
  setTerminalSpecifiedTaskTemplateEditor("");
  renderTerminalSpecifiedTaskSelfGroupTemplates("default:one-manager-one-executor", dom);
  terminalSpecifiedTaskApplyRoleCountsToDom(
    { super_admin: 0, manager: 1, executor: 1, reviewer: 0 },
    { syncCount: true, preferredTemplateId: "default:one-manager-one-executor" },
  );
  terminalSpecifiedTaskSyncReviewSelection({
    initialTask: options.initialTask,
    defaultGroupToken: options.defaultGroupToken,
  });
  if (dom.task && terminalSpecifiedTaskSessionAction() === "ask") {
    syncTerminalSpecifiedTaskImportedTitle();
  }
  if (!terminalSpecifiedTaskId && !terminalSpecifiedTaskLastRecord) {
    setTerminalSpecifiedTaskStatus();
    if (dom.result) {
      dom.result.hidden = true;
      dom.result.textContent = "";
    }
  }
  terminalSpecifiedTaskConsultSyncingMode = true;
  try {
    syncTerminalSpecifiedTaskForm();
  } finally {
    terminalSpecifiedTaskConsultSyncingMode = false;
  }
  if (!dom.dialog.open) {
    dom.dialog.showModal();
  }
  await Promise.all([
    loadTerminalSpecifiedTaskPresets(),
    loadTerminalSpecifiedTaskConsultAgents({
      preferredAgent: options.consultAgent || "",
      applySelection: false,
    }),
  ]);
  if (terminalSpecifiedTaskMode() === "consult" && options.consultAgent && dom.consultAgent?.value) {
    applyConsultAgentSelection(dom.consultAgent.value);
    if (options.consultSystemPrompt !== undefined && dom.consultSystemPrompt) {
      dom.consultSystemPrompt.value = String(options.consultSystemPrompt || "");
    }
    if (terminalSpecifiedTaskPreferredConsultPreset && dom.preset) {
      const explicitOpt = matchConsultApiPresetOption(
        dom.preset,
        terminalSpecifiedTaskPreferredConsultPreset,
        "unique_contains",
      );
      if (explicitOpt) {
        dom.preset.value = explicitOpt.value;
        dom.preset.title = explicitOpt.title || explicitOpt.textContent || "";
        syncTerminalSpecifiedTaskPresetPicker();
      }
    }
  }
  const presetFocusTarget = terminalSpecifiedTaskPresetPickerState?.trigger || dom.preset;
  (terminalSpecifiedTaskMode() === "consult"
    ? dom.consultAgent
    : (terminalSpecifiedTaskAgent() === "other" ? dom.otherCommand : presetFocusTarget))?.focus();
}

function closeTerminalSpecifiedTaskDialog() {
  terminalSpecifiedTaskRefreshAllToken++;
  closeTerminalSpecifiedTaskPresetMenu();
  const { dialog, sessionId } = terminalSpecifiedTaskDom();
  if (dialog?.open) {
    dialog.close();
  }
  // The terminal page restores its editable IME context from the close event.
  // Refocusing the menu button here would race with that recovery on Windows.
  if (typeof restoreTerminalFocusAfterDialogClose !== "function") {
    terminalSpecifiedTaskTrigger?.focus?.({ preventScroll: true });
  }
  terminalSpecifiedTaskTrigger = null;
  if (terminalSpecifiedTaskSessionFieldPinned && sessionId) {
    sessionId.value = "";
  }
  if (terminalSpecifiedTaskDom().agyContinue) {
    terminalSpecifiedTaskDom().agyContinue.checked = true;
  }
  terminalSpecifiedTaskSessionFieldPinned = false;
  terminalSpecifiedTaskAgentPinned = false;
  terminalSpecifiedTaskSourceAgent = "";
  terminalSpecifiedTaskTerminalNameOverride = "";
  terminalSpecifiedTaskNamingAction = "";
  terminalSpecifiedTaskQuestionSessionId = "";
  terminalSpecifiedTaskReviewPrompt = "";
  terminalSpecifiedTaskGroupReviewAutoJoined = false;
  terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
  terminalSpecifiedTaskLaunchTerminal = null;
  terminalSpecifiedTaskPageStatus = null;
  terminalSpecifiedTaskFutureMode = false;
  terminalSpecifiedTaskFutureEdit = null;
  if (terminalSpecifiedTaskDom().scheduleField) {
    terminalSpecifiedTaskDom().scheduleField.hidden = true;
  }
}

async function cleanupFailedTerminalSpecifiedPresetLaunch(created, previousSessionId, cwd) {
  const createdSessionId = String(created?.id || "").trim();
  if (!createdSessionId) {
    return;
  }
  const wasActiveSession = state.activeSessionId === createdSessionId;
  const deleted = await requestJson(
    `/api/terminal/sessions/${encodeURIComponent(createdSessionId)}`,
    {
      method: "DELETE",
      headers: {
        "X-WebClx-Confirm-Session": createdSessionId,
        "X-WebClx-Delete-Source": "specified-preset-launch",
      },
    },
  );
  state.pendingCreatedSessionIds.delete(createdSessionId);
  announceSessionMutation("deleted", deleted);
  if (wasActiveSession) {
    closeSocket({ suppressEvents: true });
    clearActiveSession();
    updateStatus("指定预设启动失败，已恢复原终端。", "warn");
  }
  disposeTerminalSessionContext(createdSessionId);
  forgetSessionPreference(cwd || state.currentPath, createdSessionId);
  await loadSessions({
    preferredSessionId: previousSessionId,
    forcePreferredSession: true,
  });
}

async function recordTerminalInputHistory(sessionId, text) {
  const targetSessionId = String(sessionId || "").trim();
  const content = String(text || "").replace(/\u0000/g, "").trim();
  if (!targetSessionId || !content) {
    return false;
  }
  if (typeof requestJson !== "function") {
    return false;
  }
  try {
    await requestJson(`/api/terminal/sessions/${encodeURIComponent(targetSessionId)}/input-history`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: content }),
    });
    return true;
  } catch (error) {
    console.warn("记录终端对话历史失败:", error);
    return false;
  }
}
if (typeof window !== "undefined") {
  window.recordTerminalInputHistory = recordTerminalInputHistory;
  window.recordTerminalWorkspaceHistory = recordTerminalWorkspaceHistory;
}

async function sendTerminalPromptInput(prompt, options = {}) {
  const text = String(prompt || "").replace(/\u0000/g, "").trim();
  if (!text) {
    return false;
  }
  const sessionId = options.sessionId || (typeof state !== "undefined" ? state.activeSessionId : "") || "";
  if (!sessionId) {
    return false;
  }
  recordTerminalInputHistory(sessionId, text).catch(() => {});
  const multiline = /[\r\n]/.test(text);
  const preferMessageApi = (multiline || options.useTerminalMessage === true) && typeof requestJson === "function";
  if (preferMessageApi) {
    try {
      const response = await requestJson("/api/terminal/sessions/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: sessionId,
          data: text,
          submit: true,
          submit_enters: 1,
          bracketed_paste: true,
          verify_submission: true,
          delivery_id: `terminal-prompt:${sessionId}:${Date.now()}`,
        }),
      });
      if (response && (response.session_id || response.target || response.data || response.delivered || response.ok || response.submitted)) {
        return true;
      }
    } catch (error) {
      console.warn("终端消息投递接口发送提示词失败，降级为自动输入通道:", error);
    }
  }
  if (typeof sendTerminalAutoTypedInput === "function") {
    return await sendTerminalAutoTypedInput(text, {
      sessionId,
      throwOnError: options.throwOnError,
    });
  }
  return false;
}

async function waitForTerminalAgentReady(sessionId, options = {}) {
  const targetSessionId = String(sessionId || "").trim();
  if (!targetSessionId) {
    return false;
  }
  if (typeof waitForTerminalToolSessionReady === "function") {
    try {
      await waitForTerminalToolSessionReady(targetSessionId);
    } catch (error) {
      console.warn("等待终端基础连接就绪警告:", error);
    }
  }

  const rawCommand = String(options.command || options.runCommand || "").trim();
  // 1. 若无启动命令（普通空终端 / 纯 Shell 登录），基础连接就绪即代表终端就绪
  if (!rawCommand) {
    return true;
  }

  const context = typeof ensureTerminalSessionCache === "function"
    ? ensureTerminalSessionCache().get(targetSessionId)
    : null;

  const readiness = (typeof globalThis !== "undefined" ? globalThis.WebClxTerminalResumeReady : null) || null;
  if (!context?.term || typeof readTerminalBufferTailTextFrom !== "function" || !readiness) {
    return true;
  }

  const rawAgent = String(options.agent || "").trim();
  // 精确提取已知 Agent 类型；未识别时保持为空字符串，不强行归为 codex
  const recognizedKind = readiness?.terminalResumeAgentKind?.(rawCommand)
    || readiness?.terminalResumeAgentKind?.(rawAgent)
    || (["codex", "cdx"].includes(rawAgent.toLowerCase()) ? "codex" : "")
    || (rawAgent.toLowerCase() === "claude" ? "claude" : "");
  const kind = recognizedKind.toLowerCase();

  const baselineTail = String(options.baselineTail || options.startupBaselineTail || "");
  const timeoutMs = Math.max(3000, Number(options.timeoutMs) || 15000);
  const settleMs = Math.max(400, Number(options.settleMs) || readiness?.RESUME_READY_SETTLE_MS || 900);
  const shellReturnGraceMs = 600;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let previousTail = baselineTail;
    let stableSince = Date.now();
    let settled = false;
    let timerId = null;

    const finish = (ready, reason = "") => {
      if (settled) return;
      settled = true;
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
      if (!ready && reason) {
        console.warn(`[waitForTerminalAgentReady] 终端未就绪: ${reason}`);
      }
      resolve(ready);
    };

    const inspect = () => {
      if (context.disconnected || context.disposed) {
        finish(false, "终端已断开或释放");
        return;
      }
      const scanLines = readiness?.RESUME_SCAN_LINES || 80;
      const tail = readTerminalBufferTailTextFrom(context.term, scanLines);
      const now = Date.now();
      if (tail !== previousTail) {
        previousTail = tail;
        stableSince = now;
      }
      const stableFor = now - stableSince;
      const advanced = tail !== baselineTail;
      const elapsedTotal = now - startedAt;

      // 快速失败：命令执行后退回了 shell 提示符（如命令不存在、参数错误或直接退出）
      if (advanced && stableFor >= shellReturnGraceMs && readiness?.terminalResumeShellReturned(tail)) {
        finish(false, "启动命令已退出或返回 Shell");
        return;
      }

      // 分支 A：已知 Agent 类型，按特定 marker 特征判定
      if (kind) {
        const isAgentReady = readiness?.terminalResumeAgentReady(kind, tail, baselineTail);
        if (isAgentReady) {
          if (readiness?.terminalResumeAgentWorking(tail)) {
            stableSince = now;
            return;
          }
          if (stableFor >= settleMs) {
            finish(true, `检测到 ${kind} 就绪标记且已稳定`);
            return;
          }
          return;
        }
      } else {
        // 分支 B：未知 / 自定义 Agent
        // 1. 如果已有输出变化且不处于 shell 提示符，稳定 800ms 即可判定为已就绪
        if (advanced && stableFor >= 800 && !readiness?.terminalResumeShellReturned(tail)) {
          finish(true, "未知 Agent 输出已产生并稳定就绪");
          return;
        }
        // 2. 如果无输出变化但已运行 1500ms 且未退回 shell，安全放行
        if (!advanced && elapsedTotal >= 1500) {
          finish(true, "未知命令启动稳定放行");
          return;
        }
      }

      // 通用兜底：即使是已知 Agent 但 marker 偶发未识别，若输出变化且稳定超 1800ms 且非 shell，安全就绪
      if (advanced && stableFor >= 1800 && !readiness?.terminalResumeShellReturned(tail)) {
        finish(true, "输出已发生变化并稳定保持");
        return;
      }
    };

    timerId = window.setInterval(() => {
      if (Date.now() - startedAt >= timeoutMs) {
        finish(true, "等待就绪超时，使用兜底放行");
        return;
      }
      inspect();
    }, readiness?.RESUME_READY_POLL_MS || 120);

    inspect();
  });
}

// A session-list refresh can already be in flight while a specified launch
// creates/renames several terminals. `loadSessions()` coalesces that refresh
// and returns immediately in that case, so it is not a connection barrier.
// Keep the launch target present locally and explicitly select it to start (or
// restart) its WebSocket before the readiness wait below.
function ensureTerminalSpecifiedPresetTargetSession(session, { insertIfMissing = false } = {}) {
  const targetId = typeof session === "string"
    ? String(session || "").trim()
    : String(session?.id || "").trim();
  if (!targetId) {
    return;
  }

  if (
    insertIfMissing &&
    typeof state !== "undefined" &&
    Array.isArray(state.sessions) &&
    !state.sessions.some((item) => item?.id === targetId) &&
    session && typeof session === "object"
  ) {
    if (typeof insertOrReplaceSession === "function") {
      insertOrReplaceSession(session);
    } else {
      state.sessions.push(session);
    }
  }

  if (typeof selectSession === "function") {
    selectSession(targetId, { connect: true, pushHistory: false });
  }
}

async function launchTerminalSpecifiedPreset(cwd, options = {}) {
  const previousSessionId = state.activeSessionId;
  let created = null;
  const createdSessions = [];
  try {
    const pairSessionId = String(options.createGroupPairSessionId || "").trim();
    const isPairedSelfGroup = options.createGroup === true && Boolean(pairSessionId);
    const explicitGroupName = terminalSpecifiedTaskNormalizeGroupName(options.createGroupName);
    const partnerSession = isPairedSelfGroup
      ? (state.sessions?.find((item) => item.id === pairSessionId) || null)
      : null;
    if (isPairedSelfGroup && !partnerSession) {
      throw new Error("当前终端不存在，无法与之组成群组，请刷新后重试。");
    }
    const explicitRoles = !isPairedSelfGroup && Array.isArray(options.createGroupRoles)
      ? options.createGroupRoles
          .map((role) => String(role || "").trim())
          .filter((role) => TERMINAL_SELF_GROUP_ROLE_ORDER.includes(role))
      : [];
    const newGroupCount = Number(options.createGroupCount || 0);
    const totalGroupSize = options.createGroup === true
      ? (isPairedSelfGroup
          ? (Number.isFinite(newGroupCount) && newGroupCount >= 2
              ? Math.min(8, Math.trunc(newGroupCount))
              : 2)
          : (explicitRoles.length >= 2
              ? Math.min(8, explicitRoles.length)
              : (Number.isFinite(newGroupCount)
                  ? Math.min(8, Math.max(2, Math.trunc(newGroupCount)))
                  : 2)))
      : 1;
    const createCount = isPairedSelfGroup
      ? Math.max(1, totalGroupSize - 1)
      : totalGroupSize;
    const isSelfGroup = options.createGroup === true && !isPairedSelfGroup && createCount >= 2;
    const resolvedGroupRoles = isSelfGroup
      ? (explicitRoles.length >= 2
          ? explicitRoles.slice(0, createCount)
          : Array.from({ length: createCount }, (_, idx) => (idx === 0 ? "manager" : "executor")))
      : [];
    const deferTerminalSelection = isSelfGroup || isPairedSelfGroup || Boolean(options.groupId);
    for (let index = 0; index < createCount; index += 1) {
      // A grouped launch mutates every newly created session (rename + group
      // membership) before it needs a live terminal.  Opening the final
      // socket here races those background tasks and can leave the context in
      // a reconnect-only state under load.  Select/connect it after the
      // group mutation has completed below.
      created = await createSession({
        autoSelect: !deferTerminalSelection && index === createCount - 1,
        suppressLoadingStatus: true,
        pushHistoryOnSelect: !deferTerminalSelection && index === createCount - 1,
        enableQuickStart: false,
        throwOnError: true,
        path: cwd,
        origin: options.origin || "agent",
        ownerKey: options.ownerKey || "",
        codexApiPresetId: options.codexApiPresetId || "",
      });
      createdSessions.push(created);
    }
    if (!created) {
      throw new Error("交互终端创建失败。");
    }
    for (const session of createdSessions) {
      if (typeof insertOrReplaceSession === "function" && session?.id) {
        insertOrReplaceSession(session);
      }
      if (options.autoCompact === false && session?.id && typeof disableAutoCompactForSession === "function") {
        disableAutoCompactForSession(session.id);
      }
    }
    let terminalName = String(options.terminalName || "").trim();
    const terminalNameSuffix = terminalSpecifiedTaskNormalizedSuffix(options.terminalNameSuffix);
    if (terminalNameSuffix) {
      const availableSuffixLength = Math.max(0, 120 - String(created.name || "").length - 1);
      const boundedSuffix = terminalNameSuffix.slice(0, availableSuffixLength).trim();
      terminalName = boundedSuffix ? `${created.name}_${boundedSuffix}` : "";
    }
    if (terminalName && !isSelfGroup && !isPairedSelfGroup) {
      created = await renameTerminalForTool(created.id, terminalName, cwd);
    }
    const groupId = String(options.groupId || "").trim();
    const groupRole = String(options.groupRole || "").trim();
    let createdGroupName = "";
    let deferredSessionRefresh = null;
    if (isPairedSelfGroup) {
      const baseExplicitName = String(options.terminalName || "").trim();
      const namedSessions = await Promise.all(
        createdSessions.map((session, index) => {
          let desiredName = "";
          if (terminalNameSuffix) {
            const suffixWithIndex = createCount > 1
              ? `${terminalNameSuffix}_${index + 1}`
              : terminalNameSuffix;
            const availableLength = Math.max(0, 120 - String(session.name || "").length - 1);
            const boundedSuffix = suffixWithIndex.slice(0, availableLength).trim();
            desiredName = boundedSuffix ? `${session.name}_${boundedSuffix}` : "";
          } else if (baseExplicitName) {
            desiredName = createCount > 1
              ? `${baseExplicitName.slice(0, 116)}_${index + 1}`
              : baseExplicitName.slice(0, 120);
          }
          return desiredName
            ? renameTerminalForTool(session.id, desiredName, cwd)
            : Promise.resolve(session);
        }),
      );
      createdSessions.splice(0, namedSessions.length, ...namedSessions);
      created = createdSessions[0];
      if (createdSessions.some((session) => session.id === pairSessionId)) {
        throw new Error("当前终端不存在，无法与之组成群组，请刷新后重试。");
      }
      createdGroupName = explicitGroupName
        || terminalSpecifiedTaskNormalizeGroupName(
          terminalSpecifiedTaskNewGroupName([partnerSession, ...createdSessions], "复核"),
        );
      const reviewerRole = groupRole || "reviewer";
      const partnerRole = partnerSession.group_role || "executor";
      await requestJson(`/api/terminal/sessions/${encodeURIComponent(created.id)}/group`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          member_ids: [pairSessionId, ...createdSessions.map((session) => session.id)],
          group_name: createdGroupName || undefined,
          group_roles: [
            { session_id: pairSessionId, role: partnerRole },
            ...createdSessions.map((session) => ({
              session_id: session.id,
              role: reviewerRole,
            })),
          ],
        }),
      });
      const groupToken = `new:${created.id}`;
      const updatedPartner = {
        ...partnerSession,
        group_token: groupToken,
        group_name: createdGroupName,
        group_role: partnerRole,
      };
      if (typeof insertOrReplaceSession === "function" && updatedPartner?.id) {
        insertOrReplaceSession(updatedPartner);
      }
      createdSessions.forEach((session, index) => {
        const updatedSession = {
          ...session,
          group_token: groupToken,
          group_name: createdGroupName,
          group_role: reviewerRole,
        };
        createdSessions[index] = updatedSession;
        if (typeof insertOrReplaceSession === "function" && updatedSession?.id) {
          insertOrReplaceSession(updatedSession);
        }
      });
      created = createdSessions[0];
      ensureTerminalSpecifiedPresetTargetSession(created, { insertIfMissing: true });
      deferredSessionRefresh = {
        preferredSessionId: created.id,
        preserveCurrentList: true,
        forcePreferredSession: true,
        errorLabel: "组群复核后台刷新终端列表失败",
      };
      options.onGroupProgress?.(
        `已创建复核群组「${createdGroupName}」（含原终端共 ${createdSessions.length + 1} 个终端），正在启动复核终端…`,
        "info",
      );
    } else if (isSelfGroup) {
      const explicitBaseName = String(options.terminalName || "").trim();
      const explicitHasAutoIndex = /[_#]\d+(?=$|[\s_])/.test(explicitBaseName);
      const rawUserSuffix = terminalSpecifiedTaskNormalizedSuffix(options.terminalNameSuffix);
      const fallbackUserSuffix = !rawUserSuffix && explicitHasAutoIndex
        ? terminalSpecifiedTaskNormalizedSuffix(
            terminalSpecifiedTaskExtractOriginalSuffix(explicitBaseName),
          )
        : "";
      const namedSessions = await Promise.all(
        createdSessions.map((session, index) => {
          const memberBaseName = (explicitBaseName && !explicitHasAutoIndex)
            ? explicitBaseName
            : String(session?.name || created.name || "").trim();
          const candidateUserSuffix = rawUserSuffix || fallbackUserSuffix;
          const effectiveUserSuffix = candidateUserSuffix && !memberBaseName.endsWith(`_${candidateUserSuffix}`)
            ? candidateUserSuffix
            : "";
          const roleKey = resolvedGroupRoles[index] || (index === 0 ? "manager" : "executor");
          const role = TERMINAL_SELF_GROUP_ROLE_META[roleKey]?.label || (index === 0 ? "管理者" : "执行者");
          const roleSuffix = terminalSpecifiedTaskNormalizedSuffix(`${role}_${index + 1}`);
          const fixedLength = memberBaseName.length + (memberBaseName ? 1 : 0) + roleSuffix.length;
          const maxUserSuffixLength = Math.max(0, 120 - fixedLength - 1);
          const boundedUserSuffix = effectiveUserSuffix && maxUserSuffixLength > 0
            ? effectiveUserSuffix.slice(0, maxUserSuffixLength).trim()
            : "";
          const suffix = terminalSpecifiedTaskNormalizedSuffix(
            [boundedUserSuffix, roleSuffix].filter(Boolean).join("_"),
          );
          const desiredName = [memberBaseName, suffix]
            .filter(Boolean)
            .join("_")
            .slice(0, 120);
          return renameTerminalForTool(session.id, desiredName, cwd);
        }),
      );
      createdSessions.splice(0, namedSessions.length, ...namedSessions);
      created = namedSessions[0];
      createdGroupName = explicitGroupName
        || terminalSpecifiedTaskNormalizeGroupName(
          terminalSpecifiedTaskNewGroupName(
            createdSessions,
            options.createGroupTemplateName,
          ),
        );
      await requestJson(`/api/terminal/sessions/${encodeURIComponent(created.id)}/group`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          member_ids: createdSessions.map((session) => session.id),
          group_name: createdGroupName,
          group_roles: createdSessions.map((session, index) => ({
            session_id: session.id,
            role: resolvedGroupRoles[index] || (index === 0 ? "manager" : "executor"),
          })),
        }),
      });
      const groupToken = `new:${created.id}`;
      createdSessions.forEach((session, index) => {
        const updatedSession = {
          ...session,
          group_token: groupToken,
          group_name: createdGroupName,
          group_role: resolvedGroupRoles[index] || (index === 0 ? "manager" : "executor"),
        };
        createdSessions[index] = updatedSession;
        if (typeof insertOrReplaceSession === "function" && updatedSession?.id) {
          insertOrReplaceSession(updatedSession);
        }
      });
      created = createdSessions[0];
      const keepActiveSessionId = String(state.activeSessionId || previousSessionId || "").trim();
      const shouldSelectGroupManager = !keepActiveSessionId;
      if (shouldSelectGroupManager) {
        ensureTerminalSpecifiedPresetTargetSession(created, { insertIfMissing: true });
      }
      deferredSessionRefresh = {
        preferredSessionId: shouldSelectGroupManager ? created.id : keepActiveSessionId,
        preserveCurrentList: true,
        forcePreferredSession: shouldSelectGroupManager,
        errorLabel: "自组群后台刷新终端列表失败",
      };
      options.onGroupProgress?.(
        `已创建自组群「${createdGroupName}」（${createCount} 个终端），正在后台启动所有成员…`,
        "info",
      );
    } else if (groupId) {
      if (groupId.startsWith("pair:")) {
        const partnerId = groupId.slice("pair:".length).trim();
        const partnerSession = state.sessions?.find((item) => item.id === partnerId) || null;
        if (!partnerId || !partnerSession || partnerId === created.id) {
          throw new Error("当前终端不存在，无法与之组成群组，请刷新后重试。");
        }
        await requestJson(`/api/terminal/sessions/${encodeURIComponent(created.id)}/group`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            member_ids: [partnerId, created.id],
            group_roles: [
              { session_id: partnerId, role: partnerSession.group_role || "executor" },
              { session_id: created.id, role: groupRole || "reviewer" },
            ],
          }),
        });
        created = { ...created, group_token: `new:${created.id}` };
      } else {
        const group = terminalSpecifiedTaskGroups().find((item) => item.token === groupId);
        if (!group) {
          throw new Error("所选终端群组不存在，请刷新后重试。");
        }
        const memberIds = [
          ...terminalMessageGroupMemberIds(group).filter((id) => id !== created.id),
          created.id,
        ];
        await requestJson(`/api/terminal/sessions/${encodeURIComponent(created.id)}/group`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            member_ids: memberIds,
            fixed_order: group.members[0]?.group_fixed_order === true,
            group_color: terminalSpecifiedTaskGroupColor(group),
            group_name: group.name || undefined,
            group_roles: [{ session_id: created.id, role: groupRole || "executor" }],
          }),
        });
        created = { ...created, group_token: group.token };
      }
      ensureTerminalSpecifiedPresetTargetSession(created, { insertIfMissing: true });
      deferredSessionRefresh = {
        preferredSessionId: created.id,
        preserveCurrentList: true,
        forcePreferredSession: true,
        errorLabel: "加入群组后台刷新终端列表失败",
      };
    }
    const runCommand = String(options.runCommand || "").trim();
    const memberRunCommand = String(options.memberRunCommand ?? runCommand).trim();
    const flushDeferredSessionRefresh = () => {
      if (!deferredSessionRefresh) {
        return;
      }
      const { errorLabel, ...refreshOptions } = deferredSessionRefresh;
      deferredSessionRefresh = null;
      void loadSessions(refreshOptions).catch((error) => console.warn(`${errorLabel}:`, error));
    };
    if (isSelfGroup || isPairedSelfGroup) {
      if (runCommand || memberRunCommand || !options.allowEmptyCommand) {
        const sendMemberCommand = async (session, index) => {
          const commandToSend = (isPairedSelfGroup || index === 0)
            ? runCommand
            : (memberRunCommand || runCommand);
          if (!commandToSend && options.allowEmptyCommand) {
            return;
          }
          const sent = await sendTerminalAutoTypedInput(commandToSend, {
            sessionId: session.id,
            throwOnError: true,
          });
          if (!sent) {
            throw new Error(`成员 ${session.name || session.id} 的 Agent 启动命令为空，未发送。`);
          }
        };
        const isTemporaryWebclxRun = runCommand.startsWith("webclx run ")
          || memberRunCommand.startsWith("webclx run ");
        if (isTemporaryWebclxRun) {
          const parsedStagger = Number(options.temporaryGroupLaunchStaggerMs);
          const staggerMs = Number.isFinite(parsedStagger) && parsedStagger >= 0
            ? parsedStagger
            : 7000;
          for (let index = 0; index < createdSessions.length; index += 1) {
            if (index > 0 && staggerMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, staggerMs));
            }
            await sendMemberCommand(createdSessions[index], index);
          }
        } else {
          // Keep member startup ordered.  Each auto-typed request performs
          // target resolution, model preparation, tmux input, and Enter; a
          // burst across all members can otherwise recreate the same blocking
          // pool/tmux contention that caused the initial group timeout.
          for (let index = 0; index < createdSessions.length; index += 1) {
            await sendMemberCommand(createdSessions[index], index);
          }
        }
      }
      flushDeferredSessionRefresh();
      return {
        ...created,
        groupName: createdGroupName,
        groupSessions: isPairedSelfGroup
          ? [
              {
                ...partnerSession,
                group_token: created.group_token,
                group_name: createdGroupName,
                group_role: partnerSession.group_role || "executor",
              },
              ...createdSessions,
            ]
          : createdSessions,
        createdSessions,
        startupBaselineTail: "",
        startupRunCommand: runCommand,
      };
    }
    // Grouped launches send their command through the session-targeted backend
    // API.  A browser WebSocket is only a display channel, so waiting for its
    // replay to settle here can turn a successful backend launch into the
    // 30-second "socket=none" failure seen under load.
    if (!groupId) {
      await waitForTerminalToolSessionReady(created.id);
    }
    const context = typeof ensureTerminalSessionCache === "function"
      ? ensureTerminalSessionCache().get(created.id)
      : null;
    const startupBaselineTail = context?.term && typeof readTerminalBufferTailTextFrom === "function"
      ? readTerminalBufferTailTextFrom(context.term, 80)
      : "";
    if (runCommand || !options.allowEmptyCommand) {
      const sent = await sendTerminalAutoTypedInput(runCommand, {
        sessionId: created.id,
        throwOnError: true,
      });
      if (!sent) {
        throw new Error("Agent 启动命令为空，未发送。");
      }
    }
    flushDeferredSessionRefresh();
    return {
      ...created,
      startupBaselineTail,
      startupRunCommand: runCommand,
    };
  } catch (launchError) {
    console.error("自组群/指定预设启动失败:", launchError);
    if (createdSessions.length > 1) {
      const deletedIds = new Set();
      for (const session of [...createdSessions].reverse()) {
        if (!session?.id || deletedIds.has(session.id)) continue;
        deletedIds.add(session.id);
        await requestJson(
          `/api/terminal/sessions/${encodeURIComponent(session.id)}`,
          {
            method: "DELETE",
            headers: {
              "X-WebClx-Confirm-Session": session.id,
              "X-WebClx-Delete-Source": "specified-preset-launch",
            },
          },
        ).catch(() => {});
      }
      await loadSessions({
        preferredSessionId: previousSessionId,
        forcePreferredSession: true,
      });
      const errorDetail = launchError?.message || String(launchError);
      throw new Error(`自组群启动失败（${errorDetail}），已清理 ${deletedIds.size} 个新终端。`);
    }
    if (!created?.id) {
      throw launchError;
    }
    try {
      await cleanupFailedTerminalSpecifiedPresetLaunch(created, previousSessionId, cwd);
    } catch (cleanupError) {
      throw new Error(
        `${launchError.message || launchError}；自动清理失败：${cleanupError.message || cleanupError}`,
      );
    }
    throw launchError;
  }
}

function terminalSpecifiedTaskSelectedGroup() {
  const dom = terminalSpecifiedTaskDom();
  return dom.joinGroup?.checked === true ? String(dom.group?.value || "").trim() : "";
}

function terminalSpecifiedTaskSelectedGroupRole() {
  const dom = terminalSpecifiedTaskDom();
  if (dom.joinGroup?.checked !== true) return "";
  const value = String(dom.groupRole?.value || "").trim();
  return ["super_admin", "manager", "executor", "reviewer"].includes(value) ? value : "executor";
}

function terminalSpecifiedTaskCreateGroup() {
  const dom = terminalSpecifiedTaskDom();
  return dom.joinGroup?.checked !== true && dom.newGroup?.checked === true;
}

function terminalSpecifiedTaskNormalizeGroupName(value) {
  const cleaned = String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  return cleaned ? Array.from(cleaned).slice(0, 32).join("") : "";
}

function terminalSpecifiedTaskCreateGroupName(dom = terminalSpecifiedTaskDom()) {
  if (terminalSpecifiedTaskCreateGroup() !== true) return "";
  return terminalSpecifiedTaskNormalizeGroupName(dom.newGroupName?.value);
}

function terminalSpecifiedTaskCreateGroupCount() {
  const dom = terminalSpecifiedTaskDom();
  if (terminalSpecifiedTaskCreateGroup() !== true) return 0;
  const hasRoleInputs = Boolean(
    dom.roleSuperAdmin || dom.roleManager || dom.roleExecutor || dom.roleReviewer,
  );
  if (hasRoleInputs && !terminalSpecifiedTaskIsPairedGroupReviewSelfGroup()) {
    return terminalSelfGroupRoleTotal(terminalSpecifiedTaskReadRoleCounts(dom));
  }
  const value = Number.parseInt(dom.newGroupCount?.value, 10);
  return Number.isFinite(value)
    ? Math.min(8, Math.max(2, Math.trunc(value)))
    : 2;
}

function terminalSpecifiedTaskNewGroupName(sessions, templateName = "") {
  const names = (Array.isArray(sessions) ? sessions : [])
    .map((session) => String(session?.name || "").trim())
    .filter(Boolean);
  const label = String(templateName || "").trim() || "自组群";
  if (!names.length) return String(templateName || "").trim();
  const prefixes = names.map((name) => name.split("_")[0]).filter(Boolean);
  const counts = new Map();
  prefixes.forEach((prefix) => counts.set(prefix, (counts.get(prefix) || 0) + 1));
  const base = [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
  return base ? `${base}_${label}` : label;
}

function terminalSpecifiedTaskGroupColor(group) {
  const color = String(group?.color || "").trim();
  return /^#[0-9a-fA-F]{6}$/.test(color) ? color.toLowerCase() : undefined;
}

function parseFriendlyConsultError(error) {
  const raw = String(error?.message || error || "未知错误").trim();
  if (raw.startsWith("{")) {
    try {
      const obj = JSON.parse(raw);
      if (obj?.error) return String(obj.error);
    } catch {}
  }
  return raw;
}

function toggleConsultSaveProfilePanel(open) {
  const dom = terminalSpecifiedTaskDom();
  if (!dom.saveProfilePanel) return;
  dom.saveProfilePanel.hidden = !open;
  if (!open) return;

  const currentPrompt = String(dom.task?.value || "").trim();
  const sysPrompt = String(dom.consultSystemPrompt?.value || "").trim();
  if (dom.saveProfileName && !dom.saveProfileName.value.trim()) {
    const selectedLabel = dom.consultAgent?.selectedOptions?.[0]?.textContent || "";
    const baseName = terminalSpecifiedTaskSourceName ? `${terminalSpecifiedTaskSourceName}_智能体` : "对话智能体";
    dom.saveProfileName.value = dom.consultAgent?.value && selectedLabel
      ? selectedLabel.replace(/^\[[^\]]+\]\s*/, "").slice(0, 64)
      : baseName.slice(0, 64);
  }
  if (dom.saveProfileSkill && !dom.saveProfileSkill.value.trim()) {
    dom.saveProfileSkill.value = terminalSpecifiedTaskActiveConsultSkillName || "autopilot";
  }
  if (dom.saveProfileDesc && !dom.saveProfileDesc.value.trim()) {
    const snippet = (sysPrompt || currentPrompt || "由终端对话转入的定制智能体")
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 120);
    dom.saveProfileDesc.value = snippet;
  }
  dom.saveProfileName?.focus();
}

async function saveConsultConfigAsProfile() {
  const dom = terminalSpecifiedTaskDom();
  const name = String(dom.saveProfileName?.value || "").trim();
  if (!name) {
    setTerminalSpecifiedTaskStatus("请输入要保存的智能体名称。", "warn");
    dom.saveProfileName?.focus();
    return;
  }
  const skillName = String(dom.saveProfileSkill?.value || "").trim().replace(/\s+/g, "-");
  if (!skillName) {
    setTerminalSpecifiedTaskStatus("请输入关联的 Skill 名称（如 autopilot）。", "warn");
    dom.saveProfileSkill?.focus();
    return;
  }
  const presetSelector = String(dom.preset?.value || "").trim();
  if (!presetSelector) {
    setTerminalSpecifiedTaskStatus("请先选择该智能体绑定的 API 预设账号。", "warn");
    dom.preset?.focus();
    return;
  }
  const cwd = String(
    dom.workspace?.value
    || terminalSpecifiedTaskSourcePath
    || terminalSpecifiedTaskCurrentPath()
    || "/home/codes/tools/webClx",
  ).trim();
  const description = String(dom.saveProfileDesc?.value || "").trim().slice(0, 240);
  const initialTask = String(dom.consultSystemPrompt?.value || dom.task?.value || "")
    .trim()
    .slice(0, 4096);
  const agentType = terminalSpecifiedTaskAgent() === "claude" ? "claude" : "codex";

  if (dom.saveProfileConfirm) dom.saveProfileConfirm.disabled = true;
  try {
    const saved = await requestJson("/api/agent/terminal-profiles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: "",
        name,
        agent_type: agentType,
        description: description || `${name} 技能体`,
        preset_selector: presetSelector,
        preset_match: "id",
        cwd,
        project_path: cwd,
        skill_name: skillName,
        initial_task: initialTask,
        terminal_name: name,
      }),
    });
    toggleConsultSaveProfilePanel(false);
    if (dom.saveProfileName) dom.saveProfileName.value = "";
    if (dom.saveProfileDesc) dom.saveProfileDesc.value = "";
    await loadTerminalSpecifiedTaskConsultAgents({
      preferredAgent: `profile:${saved.id}`,
      applySelection: true,
    });
    setTerminalSpecifiedTaskStatus(
      `✔ 已保存技能体「${saved.name}」（关联技能 ${saved.skill_name}），可在咨询与设置页复用。`,
      "ok",
    );
  } catch (error) {
    setTerminalSpecifiedTaskStatus(`保存智能体失败：${parseFriendlyConsultError(error)}`, "warn");
  } finally {
    if (dom.saveProfileConfirm) dom.saveProfileConfirm.disabled = false;
  }
}

async function copyConsultResultText() {
  const dom = terminalSpecifiedTaskDom();
  const text = String(dom.result?.textContent || "").trim();
  if (!text) return;
  let copied = false;
  if (typeof copyTextToClipboard === "function") {
    copied = await copyTextToClipboard(text);
  } else if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {}
  }
  setTerminalSpecifiedTaskStatus(
    copied ? "已复制咨询结果到剪贴板。" : "复制失败，请手动选中结果文本复制。",
    copied ? "ok" : "warn",
  );
}

async function sendConsultResultToCurrentTerminal() {
  const dom = terminalSpecifiedTaskDom();
  const text = String(dom.result?.textContent || "").trim();
  const targetSessionId = String(typeof state === "object" ? state?.activeSessionId || "" : "").trim();
  if (!text || !targetSessionId) {
    setTerminalSpecifiedTaskStatus("当前没有可发送的目标活动终端。", "warn");
    return;
  }
  const btn = dom.consultSendToTerminal;
  if (btn) btn.disabled = true;
  try {
    await requestJson("/api/terminal/sessions/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        target: targetSessionId,
        data: `[智能体咨询结论]\n${text}`,
        submit: true,
        submit_enters: 1,
        bracketed_paste: true,
        verify_submission: false,
      }),
    });
    setTerminalSpecifiedTaskStatus("已将咨询结果发送到当前活动终端。", "ok");
  } catch (error) {
    setTerminalSpecifiedTaskStatus(`发送到终端失败：${parseFriendlyConsultError(error)}`, "warn");
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function submitTerminalConsultTask() {
  const dom = terminalSpecifiedTaskDom();
  const task = String(dom.task?.value || "").trim();
  if (!task) {
    setTerminalSpecifiedTaskStatus("请输入需要咨询的问题、代码段或分析要求。", "warn");
    dom.task?.focus();
    return;
  }
  const presetId = String(dom.preset?.value || "").trim();
  if (!presetId) {
    setTerminalSpecifiedTaskStatus("请选择咨询所用的账号/API预设。", "warn");
    dom.preset?.focus();
    return;
  }

  const systemPrompt = String(dom.consultSystemPrompt?.value || "").trim();
  const formatInput = document.querySelector('input[name="terminal-specified-task-consult-format"]:checked');
  const outputFormat = formatInput?.value || "markdown";
  let parsedSchema;
  const schemaRaw = String(dom.consultSchema?.value || "").trim();
  if (outputFormat === "json" && schemaRaw) {
    try {
      parsedSchema = JSON.parse(schemaRaw);
      if (!parsedSchema || typeof parsedSchema !== "object" || Array.isArray(parsedSchema)) {
        throw new Error("必须为 JSON 对象");
      }
    } catch (e) {
      setTerminalSpecifiedTaskStatus(`JSON Schema 格式无效：${e.message}`, "warn");
      dom.consultSchema?.focus();
      return;
    }
  }

  const outputFile = String(dom.consultOutputFile?.value || "").trim();
  const writeModeInput = document.querySelector('input[name="terminal-specified-task-consult-write-mode"]:checked');
  const writeMode = writeModeInput?.value || "overwrite";
  const cwd = String(
    dom.workspace?.value
    || terminalSpecifiedTaskSourcePath
    || terminalSpecifiedTaskCurrentPath()
    || "",
  ).trim();

  setTerminalSpecifiedTaskBusy(true);
  setTerminalSpecifiedTaskStatus("正在向智能体发起咨询并生成结果，请稍候...", "info");
  if (dom.result) {
    dom.result.hidden = true;
    dom.result.textContent = "";
  }
  if (dom.consultResultActions) {
    dom.consultResultActions.hidden = true;
  }

  try {
    const payload = {
      preset: { id: presetId },
      prompt: task,
      system_prompt: systemPrompt || undefined,
      skill_name: terminalSpecifiedTaskActiveConsultSkillName || undefined,
      output_format: outputFormat,
      output_schema: parsedSchema || undefined,
      output_file: outputFile || undefined,
      write_mode: writeMode,
      cwd: cwd || undefined,
      mode: "direct",
    };

    const data = await requestJson("/api/agent/consult", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    if (!data?.ok) {
      throw new Error(data?.error || "咨询返回异常");
    }
    if (cwd) {
      void recordTerminalWorkspaceHistory(cwd, Date.now());
    }

    let statusMsg = `✔ 咨询成功 (${data.model || ""} · 耗时 ${(data.elapsed_ms / 1000).toFixed(1)}s)`;
    if (data.file_written && data.file_path) {
      statusMsg += `，已落盘至 ${data.file_path} (${data.bytes_written || 0} 字节)`;
    }
    setTerminalSpecifiedTaskStatus(statusMsg, "ok");
    if (dom.result) {
      dom.result.hidden = false;
      dom.result.textContent = data.output || "";
    }
    if (dom.consultResultActions) {
      dom.consultResultActions.hidden = false;
      if (dom.consultSendToTerminal) {
        const hasLiveTerminal = typeof state === "object" && Boolean(String(state?.activeSessionId || "").trim());
        dom.consultSendToTerminal.hidden = !hasLiveTerminal;
      }
    }
    if (dom.run) {
      dom.run.textContent = "再次咨询";
    }
    if (typeof reportTerminalSpecifiedTaskPageStatus === "function") {
      reportTerminalSpecifiedTaskPageStatus(statusMsg, "ok");
    }
  } catch (err) {
    setTerminalSpecifiedTaskStatus(`咨询失败: ${parseFriendlyConsultError(err)}`, "warn");
  } finally {
    setTerminalSpecifiedTaskBusy(false);
  }
}

async function submitTerminalSpecifiedTask() {
  if (terminalSpecifiedTaskFutureMode) {
    return submitTerminalSpecifiedFutureTask();
  }
  if (terminalSpecifiedTaskMode() === "consult") {
    return submitTerminalConsultTask();
  }
  const dom = terminalSpecifiedTaskDom();
  const agent = terminalSpecifiedTaskAgent();
  const mode = terminalSpecifiedTaskMode();
  const selectedPresetId = String(dom.preset?.value || "");
  const selectedPresetKind = dom.preset?.selectedOptions?.[0]?.dataset?.kind
    || (agent === "claude" ? "claude" : agent === "codex" ? "api" : agent);
  const rememberPreset = () => terminalSpecifiedTaskRememberPreset(agent, selectedPresetId, selectedPresetKind);
  const capturedPageStatus = terminalSpecifiedTaskPageStatus;
  const reportPageStatus = (message, tone = "info") => reportTerminalSpecifiedTaskPageStatus(
    message,
    tone,
    capturedPageStatus,
  );
  let task = String(dom.task?.value || "").trim();
  const rawSessionAction = terminalSpecifiedTaskSessionAction();
  const isCrossAgentResume = terminalSpecifiedTaskIsCrossAgentResume(agent);
  if (isCrossAgentResume) {
    const rawSessionId = String(dom.sessionId?.value || "").trim();
    if (!rawSessionId) {
      setTerminalSpecifiedTaskStatus("跨智能体接力恢复需要有效的 session ID。", "warn");
      return;
    }
    task = buildCrossAgentSessionResumePrompt(rawSessionId, terminalSpecifiedTaskSourceAgent, task);
  }
  if (rawSessionAction === "ask") {
    if (mode !== "fixed") {
      setTerminalSpecifiedTaskStatus("“提问”动作仅支持交互终端。", "warn");
      return;
    }
    const sourceSessionId = String(state.activeSessionId || "").trim();
    const sourceContext = typeof activeTerminalContext === "object" ? activeTerminalContext : null;
    if (typeof activeTerminalContext === "undefined" || !sourceSessionId || sourceContext?.sessionId !== sourceSessionId) {
      setTerminalSpecifiedTaskStatus("当前终端尚未连接，无法生成提问提示词。", "warn");
      return;
    }
    if (terminalSpecifiedTaskHasAccounts(agent) && !dom.preset?.value) {
      setTerminalSpecifiedTaskStatus(`请选择 ${terminalSpecifiedTaskAccountLabel(agent)}。`, "warn");
      return;
    }
    const command = terminalSpecifiedTaskAgentLaunchCommand("new", "");
    if ((agent === "other") && !command) {
      setTerminalSpecifiedTaskStatus("请输入终端命令。", "warn");
      return;
    }
    setTerminalSpecifiedTaskBusy(true);
    let closedEarly = false;
    try {
      const detected = await detectAgentResumeIdComplete(sourceSessionId, sourceContext);
      if (!detected?.resumeId) {
        throw new Error("没找到当前会话 ID，无法生成提问提示词。");
      }
      terminalSpecifiedTaskSetQuestionSessionId(detected.resumeId);
      const prompt = buildSessionQuestionPrompt(detected.resumeId, detected.program || agent);
      const questionNameSuffix = terminalSpecifiedTaskQuestionNameSuffix(
        dom.terminalName?.value || terminalSpecifiedTaskSourceName,
        dom.terminalNameSuffix?.value,
      );
      let launchResult;
      const targetCwd = terminalSpecifiedTaskSourcePath || terminalSpecifiedTaskCurrentPath();
      if (agent === "codex" || agent === "claude") {
        const result = await executeSpecifiedPreset({
          action: "launch",
          agent,
          presetKind: terminalSpecifiedTaskSelectedPresetKind(),
          presetId: dom.preset.value,
          cwd: targetCwd,
          temporary: terminalSpecifiedTaskTemporary(),
          sessionAction: "new",
          task: "",
          terminalName: terminalSpecifiedTaskQuestionTerminalName(),
          terminalNameSuffix: questionNameSuffix,
          origin: "agent",
          ownerKey: "manual-question-terminal",
          quickStart: false,
          autoCompact: dom.autoCompact?.checked !== false,
          groupId: sessionAction === "new" ? terminalSpecifiedTaskSelectedGroup() : "",
          groupRole: sessionAction === "new" ? terminalSpecifiedTaskSelectedGroupRole() : "",
          launchTerminal: terminalSpecifiedTaskLaunchTerminal || launchTerminalSpecifiedPreset,
        });
        launchResult = result.launchResult;
        if (launchResult) {
          rememberPreset();
          void recordTerminalWorkspaceHistory(
            launchResult.display_path || launchResult.path || targetCwd,
            Date.now(),
          );
        }
        setTerminalSpecifiedTaskBusy(false);
        closeTerminalSpecifiedTaskDialog();
        closedEarly = true;
        reportPageStatus(`已发起终端启动：${launchResult?.name || "新终端"}。`, "info");
      } else {
        let shouldRestore = false;
        let previousActiveId = "";
        let accountSwitched = false;
        if (terminalSpecifiedTaskHasAccounts(agent) && dom.preset?.value) {
          const selectedAccountId = dom.preset.value;
          const temporary = terminalSpecifiedTaskTemporary();
          previousActiveId = dom.preset.dataset.activeId || "";
          const needsSwitch = Boolean(selectedAccountId && selectedAccountId !== previousActiveId);
          if (needsSwitch) {
            accountSwitched = true;
            shouldRestore = agent !== "agy" && temporary && previousActiveId;
            await applyTerminalSpecifiedAgentAccount(
              agent,
              selectedAccountId,
              dom.preset.selectedOptions?.[0]?.dataset?.kind,
            );
          }
        }
        launchResult = await (terminalSpecifiedTaskLaunchTerminal || launchTerminalSpecifiedPreset)(
          targetCwd,
          {
            runCommand: command,
            quickStart: false,
            origin: "agent",
            ownerKey: "manual-question-terminal",
            terminalName: terminalSpecifiedTaskQuestionTerminalName(),
            terminalNameSuffix: questionNameSuffix,
            groupId: sessionAction === "new" ? terminalSpecifiedTaskSelectedGroup() : "",
            groupRole: sessionAction === "new" ? terminalSpecifiedTaskSelectedGroupRole() : "",
          },
        );
        if (launchResult) {
          rememberPreset();
          void recordTerminalWorkspaceHistory(
            launchResult.display_path || launchResult.path || targetCwd,
            Date.now(),
          );
        }
        // 启动请求完成后立即关闭对话框，等待就绪与自动输入在后台继续。
        setTerminalSpecifiedTaskBusy(false);
        closeTerminalSpecifiedTaskDialog();
        closedEarly = true;
        reportPageStatus(`已发起终端启动：${launchResult?.name || "新终端"}。`, "info");
        if (shouldRestore && previousActiveId) {
          setTimeout(async () => {
            try {
              await applyTerminalSpecifiedAgentAccount(agent, previousActiveId);
            } catch (error) {
              console.warn("Failed to restore agent account:", error);
            }
          }, 3000);
        }
      }
      await waitForTerminalAgentReady(launchResult.id, {
        agent,
        command: launchResult?.startupRunCommand || terminalSpecifiedTaskAgentLaunchCommand("new", ""),
        baselineTail: launchResult?.startupBaselineTail,
      });
      if (!await sendTerminalPromptInput(prompt, { sessionId: launchResult.id, throwOnError: true })) {
        throw new Error("终端已启动，但提问提示词发送失败。");
      }
      setTerminalSpecifiedTaskStatus(`已启动并提问 ${launchResult?.name || "新终端"}。`, "ok");
      reportPageStatus("已启动新终端并发送提问提示词。", "ok");
      closeTerminalSpecifiedTaskDialog();
    } catch (error) {
      setTerminalSpecifiedTaskStatus(error.message || "新终端提问失败。", "warn");
      if (closedEarly) {
        reportPageStatus(error.message || "新终端提问失败。", "warn");
      }
    } finally {
      setTerminalSpecifiedTaskBusy(false);
    }
    return;
  }
  if (terminalSpecifiedTaskIsExternalAgent(agent)) {
    if (terminalSpecifiedTaskHasAccounts(agent) && !dom.preset?.value) {
      setTerminalSpecifiedTaskStatus(`请选择 ${terminalSpecifiedTaskAccountLabel(agent)}。`, "warn");
      return;
    }
    const sessionAction = isCrossAgentResume ? "new" : rawSessionAction;
    const useMessageDelivery = Boolean(agent === "agy" && dom.useMessageDelivery?.checked);
    const command = terminalSpecifiedTaskAgentLaunchCommand(
      sessionAction,
      isCrossAgentResume ? "" : dom.sessionId?.value,
      task,
      !useMessageDelivery,
    );
    const createGroup = sessionAction === "new" && terminalSpecifiedTaskCreateGroup();
    const pairedGroupReviewSession = createGroup
      ? terminalSpecifiedTaskGroupReviewPairSession()
      : null;
    const createGroupPairSessionId = String(pairedGroupReviewSession?.id || "").trim();
    const createGroupName = createGroup ? terminalSpecifiedTaskCreateGroupName(dom) : "";
    const createGroupRoles = createGroup && !createGroupPairSessionId
      ? terminalSpecifiedTaskCreateGroupRoles(dom)
      : [];
    const createGroupCount = createGroup
      ? (createGroupRoles.length || terminalSpecifiedTaskCreateGroupCount())
      : 0;
    const createGroupTemplateName = createGroup && !createGroupPairSessionId
      ? (terminalSpecifiedTaskSelectedGroupTemplate(dom)?.name || "")
      : "";
    if (createGroup && (createGroupCount < 2 || createGroupCount > 8)) {
      setTerminalSpecifiedTaskStatus(
        createGroupCount < 2
          ? "自组群至少需要 2 个终端，请调整各角色数量。"
          : "自组群最多支持 8 个终端，请调整各角色数量。",
        "warn",
      );
      return;
    }
    const memberCommand = createGroup && !createGroupPairSessionId && task && !useMessageDelivery
      ? terminalSpecifiedTaskAgentLaunchCommand(
          sessionAction,
          isCrossAgentResume ? "" : dom.sessionId?.value,
          "",
          false,
        )
      : command;
    if (!command && (sessionAction !== "new" || isCrossAgentResume)) {
      const command_ = terminalSpecifiedTaskAgentCommand(agent);
      setTerminalSpecifiedTaskStatus(
        command_?.resume_command || command_?.new_command
          ? `恢复 ${command_.label || command_.key} 会话需要有效的 session ID。`
          : "请输入终端命令。",
        "warn",
      );
      return;
    }
    const needsPrompt = rawSessionAction === "ask";
    if (needsPrompt && typeof activeTerminalContext === "undefined") {
      setTerminalSpecifiedTaskStatus("请从终端管理页使用“提问”动作。", "warn");
      return;
    }
    const sourceSessionId = String(state.activeSessionId || "").trim();
    const sourceContext = typeof activeTerminalContext === "object" ? activeTerminalContext : null;
    if (needsPrompt && (!sourceSessionId || sourceContext?.sessionId !== sourceSessionId)) {
      setTerminalSpecifiedTaskStatus("当前终端尚未连接，无法生成 Session 提示词。", "warn");
      return;
    }
    const hasAccounts = terminalSpecifiedTaskHasAccounts(agent);
    const selectedAccountId = hasAccounts ? String(dom.preset?.value || "") : "";
    const selectedAccountKind = dom.preset?.selectedOptions?.[0]?.dataset?.kind || "";
    const previousActiveId = dom.preset?.dataset?.activeId || "";
    const temporary = terminalSpecifiedTaskTemporary();
    const accountLabel = hasAccounts ? terminalSpecifiedTaskAccountLabel(agent) : "";
    const agentDisplayLabel = agent === "cdx"
      ? "cdx"
      : (terminalSpecifiedTaskAgentCommand(agent)?.label || terminalSpecifiedTaskCurrentAgentLabel(agent));
    const targetCwd = terminalSpecifiedTaskSourcePath || terminalSpecifiedTaskCurrentPath();
    const alreadyInjectedInCommand = command.includes("-i ")
      || command.includes("--prompt-interactive");
    const groupId = rawSessionAction === "new" ? terminalSpecifiedTaskSelectedGroup() : "";
    const groupRole = rawSessionAction === "new" ? terminalSpecifiedTaskSelectedGroupRole() : "";
    const finalTerminalName = rawSessionAction === "ask"
      ? terminalSpecifiedTaskQuestionTerminalName()
      : terminalSpecifiedTaskFinalTerminalName();
    const finalTerminalNameSuffix = rawSessionAction === "ask"
      ? terminalSpecifiedTaskQuestionNameSuffix(
          dom.terminalName?.value || terminalSpecifiedTaskSourceName,
          dom.terminalNameSuffix?.value,
        )
      : terminalSpecifiedTaskNewSessionSuffix();
    const autoCompact = dom.autoCompact?.checked !== false;
    const selectedLaunchTerminal = terminalSpecifiedTaskLaunchTerminal || launchTerminalSpecifiedPreset;
    let closedEarly = false;
    if (createGroup) {
      closeTerminalSpecifiedTaskDialog();
      closedEarly = true;
      const newCreateCount = createGroupPairSessionId
        ? Math.max(1, createGroupCount - 1)
        : createGroupCount;
      reportPageStatus(
        createGroupPairSessionId
          ? `正在后台创建 ${newCreateCount} 个 ${agentDisplayLabel} 复核终端并与原终端组群…`
          : `正在后台创建 ${createGroupCount} 个 ${agentDisplayLabel} 自组群终端…`,
        "info",
      );
    } else {
      setTerminalSpecifiedTaskBusy(true);
    }
    try {
      let prompt = "";
      if (needsPrompt) {
        const detected = await detectAgentResumeIdComplete(sourceSessionId, sourceContext);
        if (!detected?.resumeId) {
          throw new Error("没找到当前会话 ID，无法生成提问提示词。");
        }
        terminalSpecifiedTaskSetQuestionSessionId(detected.resumeId);
        prompt = buildSessionQuestionPrompt(detected.resumeId, detected.program || agent);
      }
      let shouldRestore = false;
      let accountSwitched = false;
      if (hasAccounts && selectedAccountId) {
        const needsSwitch = Boolean(selectedAccountId && selectedAccountId !== previousActiveId);
        if (needsSwitch) {
          accountSwitched = true;
          shouldRestore = agent !== "agy" && temporary && previousActiveId;
          await applyTerminalSpecifiedAgentAccount(
            agent,
            selectedAccountId,
            selectedAccountKind,
          );
        }
      }
      const launchResult = await selectedLaunchTerminal(
        targetCwd,
        {
          runCommand: command,
          memberRunCommand: memberCommand,
          allowEmptyCommand: agent === "other" && sessionAction === "new",
          quickStart: false,
          origin: "agent",
          ownerKey: "manual-other-terminal",
          autoCompact,
          groupId,
          groupRole: groupRole || (createGroupPairSessionId ? "reviewer" : ""),
          createGroup,
          createGroupCount,
          createGroupRoles,
          createGroupTemplateName,
          createGroupName,
          createGroupPairSessionId,
          onGroupProgress: reportPageStatus,
          terminalName: finalTerminalName,
          terminalNameSuffix: finalTerminalNameSuffix,
          initialPrompt: sessionAction === "new" && task && !alreadyInjectedInCommand ? task : "",
          initialPromptAgent: agent,
          initialPromptUseMessage: agent === "agy" || useMessageDelivery,
        },
      );
      if (launchResult) {
        rememberPreset();
        void recordTerminalWorkspaceHistory(
          launchResult.display_path || launchResult.path || targetCwd,
          Date.now(),
        );
      }
      if (!closedEarly) {
        // 终端创建请求已发出后立即关闭对话框并恢复表单可用状态，后续启动/提问进度通过页面状态提示。
        setTerminalSpecifiedTaskBusy(false);
        closeTerminalSpecifiedTaskDialog();
        closedEarly = true;
        reportPageStatus(`已发起终端启动：${launchResult?.name || "新终端"}。`, "info");
      }
      if (shouldRestore && previousActiveId) {
        setTimeout(async () => {
          try {
            await applyTerminalSpecifiedAgentAccount(agent, previousActiveId);
          } catch (error) {
            console.warn("Failed to restore agent account:", error);
          }
        }, 3000);
      }
      if (task) {
        recordTerminalInputHistory(launchResult.id, task).catch(() => {});
      }
      if (needsPrompt) {
        await waitForTerminalAgentReady(launchResult.id, {
          agent,
          command: launchResult?.startupRunCommand || command,
          baselineTail: launchResult?.startupBaselineTail,
        });
        const sent = await sendTerminalPromptInput(prompt, {
          sessionId: launchResult.id,
          throwOnError: true,
        });
        if (!sent) {
          throw new Error("终端已启动，但提问提示词发送失败。");
        }
      } else if (task && sessionAction === "new") {
        if (!alreadyInjectedInCommand && typeof waitForTerminalToolSessionReady === "function") {
          if (createGroup || groupId) {
            // The grouped command was sent through the backend target session;
            // allow the Agent a short startup window, but never make the UI
            // wait for a display socket/replay that may be intentionally
            // backgrounded or evicted.
            await new Promise((resolve) => setTimeout(resolve, 2500));
          } else {
            await waitForTerminalAgentReady(launchResult.id, {
              agent,
              command: launchResult?.startupRunCommand || command,
              baselineTail: launchResult?.startupBaselineTail,
            });
          }
          const promptTargets = createGroupPairSessionId
            && Array.isArray(launchResult?.createdSessions)
            && launchResult.createdSessions.length > 0
            ? launchResult.createdSessions
            : [launchResult];
          for (const targetSession of promptTargets) {
            if (!targetSession?.id) continue;
            await sendTerminalPromptInput(task, {
              sessionId: targetSession.id,
              throwOnError: false,
              useTerminalMessage: agent === "agy" || useMessageDelivery,
            });
          }
        }
      }
      if (createGroup) {
        const groupLabel = launchResult?.groupName ? `「${launchResult.groupName}」` : "";
        const memberCount = launchResult?.groupSessions?.length || createGroupCount;
        const accountSuffix = hasAccounts
          ? (accountSwitched
              ? (temporary ? `（已复用临时 ${accountLabel}）` : `（已切换 ${accountLabel}）`)
              : `（已复用当前 ${accountLabel}）`)
          : "";
        reportPageStatus(
          createGroupPairSessionId
            ? `已创建复核群组${groupLabel}（含原终端共 ${memberCount} 个成员）并启动复核终端${accountSuffix}。`
            : `已创建自组群${groupLabel}（${memberCount} 个 ${agentDisplayLabel} 终端）并全部启动${accountSuffix}。`,
          "ok",
        );
      } else if (hasAccounts) {
        const label = accountLabel;
        setTerminalSpecifiedTaskStatus(`已启动 ${label.replace("账号", "").trim()} 终端 ${launchResult?.name || ""}。`, "ok");
        const statusMessage = accountSwitched
          ? (temporary
              ? `已在本终端使用指定 ${label}；全局账号未改变。`
              : `已切换到指定 ${label} 并启动终端。`)
          : `已使用当前 ${label} 启动终端。`;
        reportPageStatus(statusMessage, "ok");
      } else {
        setTerminalSpecifiedTaskStatus(`已启动 ${agentDisplayLabel} 终端 ${launchResult?.name || ""}。`, "ok");
        reportPageStatus(
          needsPrompt ? `已启动 ${agentDisplayLabel} 终端：${command}，已发送提问提示词。` : `已启动 ${agentDisplayLabel} 终端：${command}`,
          "ok",
        );
      }
      closeTerminalSpecifiedTaskDialog();
    } catch (error) {
      setTerminalSpecifiedTaskStatus(error.message || "其它终端启动失败。", "warn");
      if (closedEarly) {
        reportPageStatus(error.message || "其它终端启动失败。", "warn");
      }
    } finally {
      setTerminalSpecifiedTaskBusy(false);
    }
    return;
  }
  if (!dom.preset?.value) {
    setTerminalSpecifiedTaskStatus(`请选择 ${terminalSpecifiedTaskAccountLabel(agent)}。`, "warn");
    return;
  }
  if (agent === "codex" && mode !== "fixed" && terminalSpecifiedTaskSelectedPresetKind() === "oauth") {
    setTerminalSpecifiedTaskStatus("Codex OAuth 账号当前仅支持交互终端。", "warn");
    return;
  }
  if (mode !== "fixed" && !task) {
    setTerminalSpecifiedTaskStatus("请输入交给 Codex 的任务。", "warn");
    return;
  }
  if (agent === "claude" && mode !== "fixed") {
    setTerminalSpecifiedTaskStatus("Claude API 预设当前仅支持交互终端。", "warn");
    return;
  }

  const timeoutSecs = Number(dom.timeout?.value || 1800);
  if (mode !== "fixed" && (!Number.isFinite(timeoutSecs) || timeoutSecs < 1 || timeoutSecs > 7200)) {
    setTerminalSpecifiedTaskStatus("超时时间必须在 1 到 7200 秒之间。", "warn");
    return;
  }
  const createGroupFixed = mode === "fixed"
    && (isCrossAgentResume ? "new" : rawSessionAction) === "new"
    && terminalSpecifiedTaskCreateGroup();
  if (!createGroupFixed) {
    setTerminalSpecifiedTaskBusy(true);
  }
  if (dom.result) {
    dom.result.hidden = true;
    dom.result.textContent = "";
  }
  let closedEarlyFixed = false;
  try {
    if (mode === "fixed") {
      const sessionAction = isCrossAgentResume ? "new" : rawSessionAction;
      const temporary = terminalSpecifiedTaskTemporary();
      const terminalNameSuffix = rawSessionAction === "new"
        ? terminalSpecifiedTaskNewSessionSuffix()
        : rawSessionAction === "ask"
          ? terminalSpecifiedTaskQuestionNameSuffix(
              dom.terminalName?.value || terminalSpecifiedTaskSourceName,
              dom.terminalNameSuffix?.value,
            )
          : "";
      const createGroup = sessionAction === "new" && terminalSpecifiedTaskCreateGroup();
      const pairedGroupReviewSession = createGroup
        ? terminalSpecifiedTaskGroupReviewPairSession()
        : null;
      const createGroupPairSessionId = String(pairedGroupReviewSession?.id || "").trim();
      const createGroupName = createGroup ? terminalSpecifiedTaskCreateGroupName(dom) : "";
      const createGroupRoles = createGroup && !createGroupPairSessionId
        ? terminalSpecifiedTaskCreateGroupRoles(dom)
        : [];
      const createGroupCount = createGroup
        ? (createGroupRoles.length || terminalSpecifiedTaskCreateGroupCount())
        : 0;
      const createGroupTemplateName = createGroup && !createGroupPairSessionId
        ? (terminalSpecifiedTaskSelectedGroupTemplate(dom)?.name || "")
        : "";
      if (createGroup && (createGroupCount < 2 || createGroupCount > 8)) {
        setTerminalSpecifiedTaskStatus(
          createGroupCount < 2
            ? "自组群至少需要 2 个终端，请调整各角色数量。"
            : "自组群最多支持 8 个终端，请调整各角色数量。",
          "warn",
        );
        return;
      }
      const targetCwd = terminalSpecifiedTaskSourcePath || terminalSpecifiedTaskCurrentPath();
      const agentLabel = agent === "claude" ? "Claude" : "Codex";
      const selectedGroupRole = rawSessionAction === "new" ? terminalSpecifiedTaskSelectedGroupRole() : "";
      const launchPromise = executeSpecifiedPreset({
        action: "launch",
        agent,
        presetKind: terminalSpecifiedTaskSelectedPresetKind(),
        presetId: dom.preset.value,
        cwd: targetCwd,
        temporary,
        sessionAction,
        sessionId: isCrossAgentResume ? "" : dom.sessionId?.value,
        terminalName: terminalSpecifiedTaskFinalTerminalName(),
        terminalNameSuffix,
        sourceTerminalName: dom.terminalName?.value || terminalSpecifiedTaskSourceName,
        task,
        origin: "agent",
        ownerKey: "manual-specified-preset",
        quickStart: false,
        autoCompact: dom.autoCompact?.checked !== false,
        groupId: rawSessionAction === "new" ? terminalSpecifiedTaskSelectedGroup() : "",
        groupRole: selectedGroupRole || (createGroupPairSessionId ? "reviewer" : ""),
        createGroup,
        createGroupCount,
        createGroupRoles,
        createGroupTemplateName,
        createGroupName,
        createGroupPairSessionId,
        onGroupProgress: reportPageStatus,
        launchTerminal: terminalSpecifiedTaskLaunchTerminal || launchTerminalSpecifiedPreset,
      });
      if (createGroup) {
        closeTerminalSpecifiedTaskDialog();
        closedEarlyFixed = true;
        const newCreateCount = createGroupPairSessionId
          ? Math.max(1, createGroupCount - 1)
          : createGroupCount;
        reportPageStatus(
          createGroupPairSessionId
            ? `正在后台创建 ${newCreateCount} 个 ${agentLabel} 复核终端并与原终端组群…`
            : `正在后台创建 ${createGroupCount} 个 ${agentLabel} 自组群终端…`,
          "info",
        );
      }
      const result = await launchPromise;
      const launched = result.launchResult;
      // 已拿到新终端后立即关闭对话框，预设应用与后续状态通过 toast/页面状态反馈。
      if (launched) {
        if (task && sessionAction === "new") {
          recordTerminalInputHistory(launched.id, task).catch(() => {});
        }
        rememberPreset();
        void recordTerminalWorkspaceHistory(
          launched.display_path || launched.path || targetCwd,
          Date.now(),
        );
        if (!closedEarlyFixed) {
          closeTerminalSpecifiedTaskDialog();
          closedEarlyFixed = true;
          reportPageStatus(`已发起终端启动：${launched.name || launched.id || "新终端"}。`, "info");
        }
      }
      const deferred = Boolean(result.applied?.deferred);
      if (deferred) {
        setTerminalSpecifiedTaskStatus(
          "永久切换已排队；当前临时任务结束并应用目标预设后，再启动新终端。",
          "info",
        );
        reportPageStatus("永久切换已排队，未使用旧配置启动 Agent。", "info");
        return;
      }
      const groupLabel = launched?.groupName ? `「${launched.groupName}」` : "";
      const memberCount = launched?.groupSessions?.length || createGroupCount;
      setTerminalSpecifiedTaskStatus(
        createGroup
          ? (createGroupPairSessionId
              ? `已启动复核终端并与原终端组成群组（共 ${memberCount} 个成员）。`
              : `已启动 ${memberCount} 个终端并组成自组群。`)
          : `已启动交互终端 ${launched?.name || launched?.id || ""}。`,
        "ok",
      );
      reportTerminalSpecifiedTaskPageStatus(
        createGroup
          ? (createGroupPairSessionId
              ? `已创建复核群组${groupLabel}（含原终端共 ${memberCount} 个成员，复核终端已使用所选 ${agentLabel} 账号启动${temporary ? "，临时预设" : ""}）。`
              : `已创建自组群${groupLabel}（${memberCount} 个 ${agentLabel} 终端，均已复用所选账号启动${temporary ? "，临时预设" : ""}）。`)
          : (temporary
              ? `已在本终端使用指定 ${agentLabel} 预设；全局预设未改变。`
              : `已全局切换到指定 ${agentLabel} 预设并启动交互终端。`),
        "ok",
        capturedPageStatus,
      );
      closeTerminalSpecifiedTaskDialog();
      return;
    }

    const targetCwd = terminalSpecifiedTaskSourcePath || terminalSpecifiedTaskCurrentPath();
    const record = await executeSpecifiedPreset({
      action: "task",
      agent,
      presetKind: terminalSpecifiedTaskSelectedPresetKind(),
      mode,
      presetId: dom.preset.value,
      cwd: targetCwd,
      task,
      timeoutSecs,
      onCreated(created) {
        terminalSpecifiedTaskId = created.id;
        rememberPreset();
        void recordTerminalWorkspaceHistory(targetCwd, Date.now());
      },
      onProgress: renderTerminalSpecifiedTaskRecord,
    });
    reportPageStatus(
      record.status === "succeeded"
        ? `指定任务已完成：${record.preset?.name || record.preset?.id || "Codex"}`
        : `指定任务${terminalCodexTaskStatusLabel(record.status)}：${record.error || "请查看结果"}`,
      record.status === "succeeded" ? "ok" : "warn",
    );
  } catch (error) {
    setTerminalSpecifiedTaskStatus(`执行失败：${error.message}`, "warn");
    if (closedEarlyFixed || createGroupFixed) {
      reportPageStatus(`执行失败：${error.message}`, "warn");
    }
  } finally {
    terminalSpecifiedTaskId = "";
    setTerminalSpecifiedTaskBusy(false);
  }
}

async function cancelTerminalSpecifiedTask() {
  if (!terminalSpecifiedTaskId) {
    return;
  }
  const { cancelTask } = terminalSpecifiedTaskDom();
  if (cancelTask) {
    cancelTask.disabled = true;
  }
  try {
    const record = await requestJson(
      `/api/codex/tasks/${encodeURIComponent(terminalSpecifiedTaskId)}`,
      { method: "DELETE" },
    );
    renderTerminalSpecifiedTaskRecord(record);
    setTerminalSpecifiedTaskStatus("已请求取消，正在关闭任务进程和任务终端。", "info");
  } catch (error) {
    setTerminalSpecifiedTaskStatus(`取消失败：${error.message}`, "warn");
    if (cancelTask) {
      cancelTask.disabled = false;
    }
  }
}

function bindTerminalSpecifiedTaskDialog() {
  renderTerminalSpecifiedTaskAgents();
  terminalSpecifiedTaskSelectAgent(terminalSpecifiedTaskAgent());
  const dom = terminalSpecifiedTaskDom();
  if (!dom.dialog || !dom.form || dom.dialog.dataset.bound === "true") {
    return;
  }
  dom.dialog.dataset.bound = "true";
  ensureTerminalSpecifiedTaskPresetPicker();
  dom.form.addEventListener("submit", (event) => {
    event.preventDefault();
    submitTerminalSpecifiedTask();
  });
  dom.form.addEventListener("change", async (event) => {
    if (event.target?.name === "terminal-specified-task-agent") {
      closeTerminalSpecifiedTaskPresetMenu();
      syncTerminalSpecifiedTaskForm();
      await loadTerminalSpecifiedTaskPresets();
    }
  });
  dom.refreshQuotas?.addEventListener("click", () => {
    void refreshAllTerminalSpecifiedTaskQuotas();
  });
  dom.preset?.addEventListener("change", () => {
    if (dom.preset) {
      dom.preset.title = dom.preset.selectedOptions?.[0]?.title || dom.preset.selectedOptions?.[0]?.textContent || "";
      syncTerminalSpecifiedTaskPresetPicker();
      renderTerminalSpecifiedTaskNewGroupSummary();
    }
  });
  dom.consultAgent?.addEventListener("change", () => {
    applyConsultAgentSelection(dom.consultAgent.value);
  });
  dom.form.querySelectorAll('input[name="terminal-specified-task-consult-format"]').forEach((input) => {
    input.addEventListener("change", () => {
      if (dom.consultSchemaField) {
        dom.consultSchemaField.hidden = input.value !== "json" || !input.checked;
      }
    });
  });
  dom.saveProfileBtn?.addEventListener("click", () => {
    const isHidden = dom.saveProfilePanel?.hidden !== false;
    toggleConsultSaveProfilePanel(isHidden);
  });
  dom.saveProfileCancel?.addEventListener("click", () => {
    toggleConsultSaveProfilePanel(false);
  });
  dom.saveProfileConfirm?.addEventListener("click", () => {
    void saveConsultConfigAsProfile();
  });
  dom.consultCopyResult?.addEventListener("click", () => {
    void copyConsultResultText();
  });
  dom.consultSendToTerminal?.addEventListener("click", () => {
    void sendConsultResultToCurrentTerminal();
  });
  dom.sessionOnly?.addEventListener("change", () => {
    const scopeVal = dom.sessionOnly.checked ? "terminal" : "global";
    const scopeInput = dom.form?.querySelector(
      `input[name="terminal-specified-task-preset-scope"][value="${scopeVal}"]`,
    );
    if (scopeInput) {
      scopeInput.checked = true;
    }
  });
  dom.agyContinue?.addEventListener("change", () => {
    syncTerminalSpecifiedTaskForm();
    if (!dom.agyContinue.checked) {
      dom.sessionId?.focus();
    }
  });
  dom.form.querySelectorAll('input[name="terminal-specified-task-preset-scope"]').forEach((input) => {
    input.addEventListener("change", () => {
      if (dom.sessionOnly) {
        dom.sessionOnly.checked = input.value === "terminal";
      }
    });
  });
  dom.form.querySelectorAll(
    'input[name="terminal-specified-task-mode"], input[name="terminal-specified-task-session-action"]',
  ).forEach((input) => input.addEventListener("change", async () => {
    if (input.name === "terminal-specified-task-session-action") {
      terminalSpecifiedTaskSyncReviewSelection();
    }
    syncTerminalSpecifiedTaskForm();
    syncTerminalSpecifiedTaskImportedTitle();
    if (
      input.name === "terminal-specified-task-session-action"
      && input.value === "group_review"
      && !terminalSpecifiedTaskReviewGroupToken()
    ) {
      setTerminalSpecifiedTaskStatus("当前没有可组群的被复核终端。", "warn");
      return;
    }
    if (input.name !== "terminal-specified-task-session-action" || input.value !== "ask" || terminalSpecifiedTaskQuestionSessionId) {
      return;
    }
    const sourceSessionId = String(state.activeSessionId || "").trim();
    const sourceContext = typeof activeTerminalContext === "object" ? activeTerminalContext : null;
    if (!sourceSessionId || sourceContext?.sessionId !== sourceSessionId) {
      setTerminalSpecifiedTaskStatus("当前终端尚未连接，无法提问。", "warn");
      return;
    }
    setTerminalSpecifiedTaskStatus("正在读取当前 Session…", "info");
    try {
      const detected = await detectAgentResumeIdComplete(sourceSessionId, sourceContext);
      if (!detected?.resumeId) {
        throw new Error("没找到当前会话 ID，无法提问。");
      }
      terminalSpecifiedTaskSetQuestionSessionId(detected.resumeId);
      syncTerminalSpecifiedTaskForm();
      setTerminalSpecifiedTaskStatus(`已读取 Session：${detected.resumeId}`, "ok");
    } catch (error) {
      setTerminalSpecifiedTaskStatus(error.message || "读取 Session 失败。", "warn");
    }
  }));
  dom.workspace?.addEventListener("change", () => {
    void setTerminalSpecifiedTaskSourcePath(dom.workspace.value);
  });
  dom.favorite?.addEventListener("change", () => {
    if (dom.favorite.value) {
      void setTerminalSpecifiedTaskSourcePath(dom.favorite.value);
    }
    dom.favorite.value = "";
  });
  dom.joinGroup?.addEventListener("change", () => {
    terminalSpecifiedTaskGroupReviewAutoJoined = false;
    terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
    if (dom.joinGroup.checked) {
      renderTerminalSpecifiedTaskGroupChoices();
    }
    if (dom.joinGroup.checked && dom.newGroup?.checked) {
      dom.newGroup.checked = false;
    }
    syncTerminalSpecifiedTaskForm();
  });
  dom.newGroup?.addEventListener("change", () => {
    terminalSpecifiedTaskGroupReviewAutoJoined = false;
    terminalSpecifiedTaskGroupReviewAutoNewGroup = false;
    if (dom.newGroup.checked && dom.joinGroup?.checked) {
      dom.joinGroup.checked = false;
      if (dom.group) dom.group.disabled = true;
    }
    syncTerminalSpecifiedTaskForm();
  });
  const handleNewGroupCountChange = () => {
    const rawCount = Number.parseInt(dom.newGroupCount?.value, 10);
    if (
      !terminalSpecifiedTaskIsPairedGroupReviewSelfGroup()
      && Number.isFinite(rawCount)
      && (dom.roleSuperAdmin || dom.roleManager || dom.roleExecutor || dom.roleReviewer)
    ) {
      const distributed = terminalSpecifiedTaskDistributeTotalToRoleCounts(
        rawCount,
        terminalSpecifiedTaskReadRoleCounts(dom),
      );
      terminalSpecifiedTaskApplyRoleCountsToDom(distributed, { syncCount: false, matchTemplate: true });
      return;
    }
    renderTerminalSpecifiedTaskTerminalNamePreview();
    renderTerminalSpecifiedTaskNewGroupPairHint(dom);
    renderTerminalSpecifiedTaskNewGroupSummary();
  };
  dom.newGroupCount?.addEventListener("input", handleNewGroupCountChange);
  dom.newGroupCount?.addEventListener("change", handleNewGroupCountChange);
  dom.newGroupName?.addEventListener("input", () => {
    renderTerminalSpecifiedTaskNewGroupSummary();
  });
  dom.newGroupTemplate?.addEventListener("change", () => {
    const selected = terminalSpecifiedTaskSelectedGroupTemplate(dom);
    if (selected) {
      terminalSpecifiedTaskApplyRoleCountsToDom(selected.counts, {
        syncCount: true,
        matchTemplate: false,
        preferredTemplateId: selected.id,
      });
    } else {
      terminalSpecifiedTaskSyncTemplateButtons(dom);
      renderTerminalSpecifiedTaskNewGroupSummary();
    }
    setTerminalSpecifiedTaskTemplateEditor("");
  });
  [dom.roleSuperAdmin, dom.roleManager, dom.roleExecutor, dom.roleReviewer].forEach((input) => {
    const onRoleCountChange = () => {
      terminalSpecifiedTaskApplyRoleCountsToDom(terminalSpecifiedTaskReadRoleCounts(dom), {
        syncCount: true,
        matchTemplate: true,
      });
    };
    input?.addEventListener("input", onRoleCountChange);
    input?.addEventListener("change", onRoleCountChange);
  });
  dom.newGroupSave?.addEventListener("click", () => {
    const counts = terminalSpecifiedTaskReadRoleCounts(dom);
    const total = terminalSelfGroupRoleTotal(counts);
    if (total < 2 || total > 8) {
      setTerminalSpecifiedTaskStatus("自组群成员总数必须在 2 到 8 个之间才能保存模式。", "warn");
      return;
    }
    const currentTpl = terminalSpecifiedTaskSelectedGroupTemplate(dom);
    const suggested = currentTpl ? `${currentTpl.name} 副本` : terminalSelfGroupRoleCountsSummary(counts);
    setTerminalSpecifiedTaskTemplateEditor("save", suggested);
  });
  dom.newGroupRename?.addEventListener("click", () => {
    const selected = terminalSpecifiedTaskSelectedGroupTemplate(dom);
    if (!selected) {
      setTerminalSpecifiedTaskStatus("请先选择一个模式再更名。", "warn");
      return;
    }
    setTerminalSpecifiedTaskTemplateEditor("rename", selected.name);
  });
  dom.newGroupDelete?.addEventListener("click", () => {
    const selected = terminalSpecifiedTaskSelectedGroupTemplate(dom);
    if (!selected || selected.builtin) {
      return;
    }
    if (deleteTerminalSelfGroupTemplate(selected.id)) {
      renderTerminalSpecifiedTaskSelfGroupTemplates("", dom);
      terminalSpecifiedTaskApplyRoleCountsToDom(terminalSpecifiedTaskReadRoleCounts(dom), {
        syncCount: true,
        matchTemplate: true,
      });
      setTerminalSpecifiedTaskStatus(`已删除模式「${selected.name}」。`, "ok");
    }
  });
  dom.newGroupNameConfirm?.addEventListener("click", commitTerminalSpecifiedTaskTemplateEditor);
  dom.newGroupNameCancel?.addEventListener("click", () => setTerminalSpecifiedTaskTemplateEditor(""));
  dom.newGroupTemplateName?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      commitTerminalSpecifiedTaskTemplateEditor();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      setTerminalSpecifiedTaskTemplateEditor("");
    }
  });
  dom.workspaceBrowse?.addEventListener("click", openTerminalSpecifiedTaskPathDialog);
  dom.pathForm?.addEventListener("submit", (event) => {
    event.preventDefault();
    if (terminalSpecifiedTaskBrowseDisplayPath) {
      void setTerminalSpecifiedTaskSourcePath(terminalSpecifiedTaskBrowseDisplayPath);
    }
    closeTerminalSpecifiedTaskPathDialog();
  });
  dom.pathInput?.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      loadTerminalSpecifiedTaskBrowsePath(dom.pathInput.value.trim());
    }
  });
  dom.pathCancel?.addEventListener("click", closeTerminalSpecifiedTaskPathDialog);
  dom.pathDialog?.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeTerminalSpecifiedTaskPathDialog();
  });
  dom.terminalNameSuffix?.addEventListener("input", () => {
    renderTerminalSpecifiedTaskTerminalNamePreview();
    syncTerminalSpecifiedTaskImportedTitle();
  });
  dom.importTitle?.addEventListener("change", syncTerminalSpecifiedTaskImportedTitle);
  dom.useOriginalSuffix?.addEventListener("click", () => {
    const suffix = terminalSpecifiedTaskExtractOriginalSuffix(terminalSpecifiedTaskSourceName);
    if (!suffix) {
      setTerminalSpecifiedTaskStatus("原终端名没有可沿用的后缀。", "warn");
      dom.terminalNameSuffix?.focus();
      return;
    }
    if (dom.terminalNameSuffix) {
      dom.terminalNameSuffix.value = suffix;
      dom.terminalNameSuffix.focus();
      dom.terminalNameSuffix.setSelectionRange?.(suffix.length, suffix.length);
    }
    setTerminalSpecifiedTaskStatus("已提取原终端后缀，可继续输入。", "ok");
    renderTerminalSpecifiedTaskTerminalNamePreview();
    syncTerminalSpecifiedTaskImportedTitle();
  });
  dom.close?.addEventListener("click", closeTerminalSpecifiedTaskDialog);
  dom.dialog.addEventListener("close", () => {
    terminalSpecifiedTaskRefreshAllToken++;
    closeTerminalSpecifiedTaskPresetMenu();
    if (typeof restoreTerminalFocusAfterDialogClose === "function") {
      restoreTerminalFocusAfterDialogClose({ desktopInput: true });
    }
  });
  dom.cancelTask?.addEventListener("click", cancelTerminalSpecifiedTask);
  dom.dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeTerminalSpecifiedTaskDialog();
  });
  syncTerminalSpecifiedTaskForm();
}
