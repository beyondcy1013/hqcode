let terminalDesignateForkRunning = false;

async function openTerminalNewSessionDialog(trigger = null, sourcePath = undefined, options = {}) {
  const sessionAction = options.sessionAction || "new";
  const sessionId = String(options.sessionId || "").trim();
  let questionSessionId = String(options.questionSessionId || "").trim();
  const titleBySessionAction = {
    fork: "Fork 会话",
    resume: "进入会话",
    new: "新开终端",
    ask: "临时/新终端/提问",
    review: "新开复核",
    group_review: "组群复核",
  };
  await openTerminalSpecifiedTaskDialog(trigger, {
    agent: options.agent || "codex",
    sourceAgent: String(options.sourceAgent || (sessionId ? (options.agent || "codex") : "")).trim(),
    launchTerminal: options.launchTerminal,
    lockAgent: Boolean(sessionId) && sessionAction !== "resume",
    mode: "fixed",
    resetPreset: true,
    resetTask: true,
    sessionAction,
    sessionId,
    terminalName: options.terminalName,
    questionSessionId,
    showSessionField: Boolean(sessionId),
    temporary: options.temporary === undefined ? false : options.temporary,
    sourceTerminalName: options.sourceTerminalName,
    sourcePath,
    title: options.title || titleBySessionAction[sessionAction] || "新开终端",
    initialTask: options.initialTask,
    terminalNameSuffix: options.terminalNameSuffix,
    defaultGroupToken: options.defaultGroupToken,
    defaultGroupRole: options.defaultGroupRole,
    updatePageStatus: options.updatePageStatus,
  });

  // 先显示对话框，再读取 Session。读取链可能需要等待终端输出，不能阻塞对话框打开。
  if (sessionAction === "ask" && !questionSessionId) {
    const sourceSessionId = String(state.activeSessionId || "").trim();
    const sourceContext = typeof activeTerminalContext === "object" ? activeTerminalContext : null;
    if (!sourceSessionId || sourceContext?.sessionId !== sourceSessionId) {
      updateStatus("当前终端尚未连接，无法提问。", "warn");
      return;
    }
    updateStatus("正在读取当前 Session…", "info");
    try {
      const detected = await detectAgentResumeIdComplete(sourceSessionId, sourceContext);
      questionSessionId = String(detected?.resumeId || "").trim();
      if (!questionSessionId) {
        throw new Error("没找到当前会话 ID，无法提问。");
      }
      terminalSpecifiedTaskSetQuestionSessionId(questionSessionId);
      syncTerminalSpecifiedTaskImportedTitle();
      updateStatus(`已读取 Session：${questionSessionId}`, "ok");
    } catch (error) {
      updateStatus(error?.message || "读取当前 Session 失败。", "warn");
    }
  }
}

// 指定预设与“高级复制”共用屏幕 -> /status -> 后端完整探测链。
async function detectTerminalDesignateResumeId(sourceSessionId, sourceContext) {
  return detectAgentResumeIdComplete(sourceSessionId, sourceContext);
}

async function openTerminalDesignatePresetDialog({
  cwd = state.currentPath,
  program = "codex",
  sessionId = "",
  sourceTerminalName,
  terminalName = "",
  namingAction = "",
  trigger = null,
} = {}) {
  const normalizedSessionId = String(sessionId || "").trim();
  const requestedAction = String(
    namingAction || (normalizedSessionId ? "resume" : "new"),
  ).trim().toLowerCase();
  const resolvedNamingAction = ["new", "resume", "fork"].includes(requestedAction)
    ? requestedAction
    : "new";
  // 对话框标题跟随实际命名动作，避免 resume 入口被显示为 fork。
  const titleByNamingAction = {
    fork: "指定预设+fork",
    resume: "指定预设+resume",
    new: "指定预设终端",
  };
  const dialogOptions = {
    agent: specifiedPresetAgent(program),
    lockAgent: Boolean(normalizedSessionId),
    mode: "fixed",
    resetTask: true,
    temporary: true,
    sessionAction: resolvedNamingAction,
    sessionId: normalizedSessionId,
    showSessionField: true,
    sourcePath: String(cwd ?? state.currentPath),
    title: titleByNamingAction[resolvedNamingAction] || "指定预设终端",
  };
  if (sourceTerminalName !== undefined) {
    dialogOptions.sourceTerminalName = sourceTerminalName;
  }
  if (terminalName) {
    dialogOptions.terminalName = terminalName;
  }
  if (namingAction) {
    dialogOptions.namingAction = namingAction;
  }
  await openTerminalSpecifiedTaskDialog(trigger, dialogOptions);
}

async function openTerminalDesignatePresetForkDialog(trigger = null) {
  if (terminalDesignateForkRunning) {
    updateStatus("正在等待 /fork 生成新的 Session…", "info");
    return;
  }
  const sourceSessionId = String(state.activeSessionId || "").trim();
  const sourceSession = state.sessions.find((session) => session.id === sourceSessionId);
  if (!sourceSessionId || !sourceSession) {
    updateStatus("当前没有可 fork 的活动终端。", "warn");
    return;
  }
  const sourcePath = String(sessionPath(sourceSession) ?? state.currentPath);
  const sourceTerminalName = String(sourceSession.name || "").trim();
  terminalDesignateForkRunning = true;
  updateStatus("正在读取当前 Session 并执行 /fork…", "info");
  try {
    await waitForTerminalToolSessionReady(sourceSessionId);
    const sourceContext = ensureTerminalSessionCache().get(sourceSessionId);
    if (!sourceContext) {
      throw new Error("无法监听原终端的 /fork 输出。");
    }
    // 只读取当前 Session。真正的 fork 在新终端执行，源终端保持不变。
    const baseline = await detectTerminalDesignateResumeId(sourceSessionId, sourceContext);
    if (!baseline?.resumeId) {
      throw new Error("无法提取当前 Session，未启动 fork。");
    }
    updateStatus(
      `fork 已就绪：新终端将复制 ${shortResumeId(baseline.resumeId)}`,
      "ok",
    );
    await openTerminalDesignatePresetDialog({
      cwd: sourcePath,
      program: baseline.program,
      sessionId: baseline.resumeId,
      sourceTerminalName,
      namingAction: "fork",
      trigger,
    });
  } catch (error) {
    updateStatus(error?.message || "指定预设 fork 失败。", "warn");
  } finally {
    terminalDesignateForkRunning = false;
  }
}


// 指定预设+resume：通过统一完整链检测当前 Session 后在当前项目目录
// 新建终端并以 codex resume / claude --resume 恢复原会话，不改名原终端。
// 命名动作为 resume，预览/实际名称都使用 <原终端名>_resume。
async function openTerminalDesignatePresetResumeDialog(trigger = null) {
  const sourceSessionId = String(state.activeSessionId || "").trim();
  const sourceSession = state.sessions.find((session) => session.id === sourceSessionId);
  if (!sourceSessionId || !sourceSession) {
    updateStatus("当前没有可恢复的活动终端。", "warn");
    return;
  }
  const sourcePath = String(sessionPath(sourceSession) ?? state.currentPath);
  const sourceTerminalName = String(sourceSession.name || "").trim();
  updateStatus("正在读取当前 Session…", "info");
  try {
    await waitForTerminalToolSessionReady(sourceSessionId);
    const sourceContext = ensureTerminalSessionCache().get(sourceSessionId) || null;
    const detected = await detectTerminalDesignateResumeId(sourceSessionId, sourceContext);
    if (!detected?.resumeId) {
      throw new Error("无法提取当前 Session，请确认 codex/claude 已显示 Session。");
    }
    updateStatus(
      `resume 已就绪：新终端将恢复 ${shortResumeId(detected.resumeId)}`,
      "ok",
    );
    await openTerminalDesignatePresetDialog({
      cwd: sourcePath,
      program: detected.program,
      sessionId: detected.resumeId,
      sourceTerminalName,
      namingAction: "resume",
      trigger,
    });
  } catch (error) {
    updateStatus(error?.message || "指定预设 resume 失败。", "warn");
  }
}

// 项目管理 -> 对话转智能体：
// 自动提取当前终端选区或最近对话输出，并异步探测 Native Session ID，
// 打开「指定预设执行」并切换到智能体咨询模式，支持直接切换技能体、
// 咨询落盘、保存为新技能体或切换为交互终端接力。
async function openTerminalConversationToAgentDialog(trigger = null) {
  const sourceSessionId = String(state?.activeSessionId || "").trim();
  const sourceSession = Array.isArray(state?.sessions)
    ? state.sessions.find((session) => session.id === sourceSessionId)
    : null;
  const sourceContext = typeof activeTerminalContext === "object" && activeTerminalContext?.sessionId === sourceSessionId
    ? activeTerminalContext
    : (typeof ensureTerminalSessionCache === "function" && sourceSessionId
        ? ensureTerminalSessionCache().get(sourceSessionId) || null
        : null);
  const sourcePath = sourceSession && typeof sessionPath === "function"
    ? String(sessionPath(sourceSession) ?? state.currentPath ?? "")
    : String(state?.currentPath || "");
  const sourceTerminalName = String(sourceSession?.name || "").trim();

  let excerpt = "";
  let excerptSource = "";
  if (typeof term?.getSelection === "function") {
    const sel = String(term.getSelection() || "").trim();
    if (sel) {
      excerpt = sel;
      excerptSource = "当前选中文本";
    }
  }
  if (!excerpt && sourceContext?.term && typeof readTerminalBufferTailTextFrom === "function") {
    const tail = String(readTerminalBufferTailTextFrom(sourceContext.term, 120) || "")
      .replace(/[\t ]+$/gm, "")
      .trim();
    if (tail) {
      excerpt = tail.length > 3600 ? `...\n${tail.slice(-3600)}` : tail;
      excerptSource = "终端最近对话输出";
    }
  }
  if (!excerpt && typeof readTerminalVisibleText === "function") {
    const visible = String(readTerminalVisibleText() || "").trim();
    if (visible) {
      excerpt = visible.length > 3600 ? `...\n${visible.slice(-3600)}` : visible;
      excerptSource = "终端可见窗口";
    }
  }

  const initialPrompt = excerpt
    ? `以下是来自${sourceTerminalName ? `终端「${sourceTerminalName}」` : "当前终端"}的${excerptSource}上下文：\n\n\`\`\`\n${excerpt}\n\`\`\`\n\n请基于以上对话上下文进行分析、给出方案或继续执行：`
    : "";

  await openTerminalSpecifiedTaskDialog(trigger, {
    mode: "consult",
    conversationTransfer: true,
    temporary: true,
    resetTask: !initialPrompt,
    initialTask: initialPrompt,
    sourcePath,
    sourceTerminalName,
    title: "对话转智能体",
    updatePageStatus: typeof updateStatus === "function" ? updateStatus : undefined,
  });

  if (typeof setTerminalSpecifiedTaskStatus === "function") {
    setTerminalSpecifiedTaskStatus(
      excerpt
        ? `已提取${excerptSource}（${excerpt.length} 字符），请选择或新建智能体后发起咨询、落盘或切交互终端接力。`
        : "已进入对话转智能体面板，请选择智能体并输入问题或指令。",
      "info",
    );
  }

  if (sourceSessionId && typeof detectAgentResumeIdComplete === "function") {
    detectAgentResumeIdComplete(sourceSessionId, sourceContext)
      .then((detected) => {
        const resumeId = String(detected?.resumeId || "").trim();
        if (!resumeId) return;
        const dom = typeof terminalSpecifiedTaskDom === "function" ? terminalSpecifiedTaskDom() : null;
        if (!dom?.dialog?.open) return;
        const program = String(detected?.program || "codex").trim();
        if (typeof terminalSpecifiedTaskSetQuestionSessionId === "function") {
          terminalSpecifiedTaskSetQuestionSessionId(resumeId);
        }
        if (typeof setTerminalSpecifiedTaskStatus === "function") {
          const shortId = typeof shortResumeId === "function" ? shortResumeId(resumeId) : resumeId;
          setTerminalSpecifiedTaskStatus(
            `已识别来源会话 (${program}: ${shortId})，可随时切换智能体咨询或切交互终端接力。`,
            "ok",
          );
        }
      })
      .catch(() => {});
  }
}

function buildTerminalReviewPrompt(sourceTerminalName = "", sourceSessionId = "") {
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

async function openTerminalNewReviewDialog(trigger = null) {
  const sourceSessionId = String(state?.activeSessionId || "").trim();
  const sourceSession = Array.isArray(state?.sessions)
    ? state.sessions.find((session) => session.id === sourceSessionId)
    : null;
  const sourcePath = sourceSession && typeof sessionPath === "function"
    ? String(sessionPath(sourceSession) ?? state.currentPath ?? "")
    : String(state?.currentPath || "");
  const sourceTerminalName = String(sourceSession?.name || "").trim();
  const sourceGroupToken = String(sourceSession?.group_token || "").trim();
  const defaultGroupToken = sourceGroupToken || (sourceSessionId ? `pair:${sourceSessionId}` : "");

  await openTerminalNewSessionDialog(trigger, sourcePath, {
    sessionAction: "review",
    temporary: false,
    title: "新开复核",
    sourceTerminalName,
    terminalNameSuffix: "",
    initialTask: buildTerminalReviewPrompt(sourceTerminalName, sourceSessionId),
    defaultGroupToken,
    defaultGroupRole: "reviewer",
    updatePageStatus: typeof updateStatus === "function" ? updateStatus : undefined,
  });
}
