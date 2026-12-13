// webClx terminal output queue, backlog replay, page scroll, and scroll rail helpers.
// Extracted from terminal.js as global function declarations.
// Contains no top-level setup.

let terminalPageResumeToken = 0;
let terminalPageResumeTimers = [];

function cancelTerminalPageResumeTimers() {
  terminalPageResumeToken += 1;
  while (terminalPageResumeTimers.length > 0) {
    window.clearTimeout(terminalPageResumeTimers.pop());
  }
}

function terminalViewportGeometrySignature() {
  const vv = typeof window !== "undefined" ? window.visualViewport : null;
  const vw = Math.round(vv?.width || (typeof window !== "undefined" ? window.innerWidth : 0) || 0);
  const vh = Math.round(vv?.height || (typeof window !== "undefined" ? window.innerHeight : 0) || 0);
  const hostRect =
    typeof terminalHost !== "undefined" && terminalHost && typeof terminalHost.getBoundingClientRect === "function"
      ? terminalHost.getBoundingClientRect()
      : null;
  const hw = Math.round(hostRect?.width || 0);
  const hh = Math.round(hostRect?.height || 0);
  const controlHeight =
    typeof terminalControlBarEl !== "undefined" &&
    terminalControlBarEl &&
    typeof terminalControlBarEl.getBoundingClientRect === "function"
      ? Math.round(terminalControlBarEl.getBoundingClientRect().height || 0)
      : 0;
  const mobileKeysHeight =
    typeof mobileKeysEl !== "undefined" &&
    mobileKeysEl &&
    typeof mobileKeysEl.getBoundingClientRect === "function"
      ? Math.round(mobileKeysEl.getBoundingClientRect().height || 0)
      : 0;
  return `${vw}x${vh}|${hw}x${hh}|${controlHeight}|${mobileKeysHeight}`;
}

function refreshTerminalInputVisibilityAfterPageResume() {
  const sessionId = state.activeSessionId;
  if (!sessionId || terminalSessionInitializing() || shouldDeferSessionListRender()) {
    return;
  }

  // Returning from another app and closing/opening the IME both emit focus and
  // visibility events. Preserve the user's current terminal position across
  // the resulting layout refresh instead of treating every resume as a request
  // to follow the live output at the bottom.
  const scrollSnapshot = captureTerminalScrollSnapshotForSession(sessionId)
    || terminalScrollPositions.get(sessionId)
    || null;

  cancelTerminalPageResumeTimers();
  const resumeToken = terminalPageResumeToken;
  const followUpDelays =
    typeof hasPrimaryTouchInput === "function" && hasPrimaryTouchInput()
      ? [0, 180, 480]
      : [0, 200];
  let appliedOnce = false;
  let lastAppliedGeometry = "";

  followUpDelays.forEach((delay) => {
    const timerId = window.setTimeout(() => {
      if (
        resumeToken !== terminalPageResumeToken ||
        sessionId !== state.activeSessionId ||
        document.visibilityState === "hidden" ||
        shouldDeferSessionListRender()
      ) {
        return;
      }

      const currentGeometry = terminalViewportGeometrySignature();
      if (appliedOnce && currentGeometry === lastAppliedGeometry) {
        return;
      }

      const context = typeof activeTerminalContext !== "undefined" ? activeTerminalContext : null;
      const connected = typeof isTerminalConnected === "function" ? isTerminalConnected() : false;
      if (
        !appliedOnce &&
        connected &&
        context?.localTerminalFitSize &&
        context?.lastTerminalSize &&
        !context?.backlogReplayActive &&
        context.lastAppliedGeometrySignature === currentGeometry
      ) {
        appliedOnce = true;
        lastAppliedGeometry = currentGeometry;
        syncTerminalCursorCorrection();
        return;
      }

      preservePageScrollDuringLayout(() => {
        refreshTerminalViewportLayout({ requireConnected: true });
      });
      restoreTerminalScrollSnapshot(scrollSnapshot);
      syncTerminalCursorCorrection();

      const updatedContext = typeof activeTerminalContext !== "undefined" ? activeTerminalContext : null;
      const updatedConnected = typeof isTerminalConnected === "function" ? isTerminalConnected() : false;
      if (updatedConnected) {
        appliedOnce = true;
        lastAppliedGeometry = terminalViewportGeometrySignature();
        if (updatedContext) {
          updatedContext.lastAppliedGeometrySignature = lastAppliedGeometry;
        }
      }
    }, delay);
    terminalPageResumeTimers.push(timerId);
  });
}

function terminalShouldStickToBottomForOutput(context = activeTerminalContext) {
  if (!context) {
    return true;
  }
  if (context.backlogReplayActive) {
    return true;
  }
  return context.followOutput !== false;
}

function followBackgroundTerminalOutput(context) {
  if (!context || context.disposed || context === activeTerminalContext) {
    return;
  }
  // Background output follows even when this session was left reading history.
  // Use its own xterm: the foreground viewport and reading intent stay intact.
  context.followOutput = true;
  const buffer = context.term?.buffer?.active;
  if (buffer && (buffer.viewportY !== buffer.baseY || context.term?._core?._bufferService?.isUserScrolling)) {
    context.term.scrollToBottom();
  }
  const rowHeight = context.term?._core?.viewport?._currentRowHeight
    || context.term?._core?._renderService?.dimensions?.actualCellHeight
    || 0;
  const maxScroll = buffer && rowHeight ? buffer.baseY * rowHeight : 0;
  const session = typeof state !== "undefined"
    ? state.sessions?.find((item) => item.id === context.sessionId)
    : null;
  terminalScrollPositions.set(context.sessionId, {
    scrollTop: maxScroll,
    maxScroll,
    atBottom: true,
    scrollIntentRevision: context.scrollIntentRevision,
    savedOutputSeq: Number(context.lastOutputSeq || 0),
    savedSeqFraming: Boolean(context.seqFramingActive),
    savedBufferLength: buffer?.length || 0,
    savedLastOutputAt: Number(session?.last_output_at ?? session?.lastOutputAt ?? 0),
    savedAt: Date.now(),
  });
}

function beginTerminalBacklogReplay(context = activeTerminalContext, message = null) {
  if (!context || context.disposed) {
    return;
  }
  context.initialReplayPending = false;
  const resumeAttempted = context.pendingDeltaReplay === true;
  context.pendingDeltaReplay = false;
  const deltaReplay = resumeAttempted && message?.delta === true;
  if (resumeAttempted && !deltaReplay) {
    // 客户端请求了 seq 水位续传但服务端拒绝（实例重建、backlog 缺口或
    // 旧服务端不理解续传参数）：此刻才重建终端，旧画面保留到全量回放
    // 结束时一次性切换，与 connectTerminal 直接重置的效果一致。
    resetTerminalContextInstance(context);
  }
  // 回放 start 携带的实例标识是当前会话输出流的权威值，必须晚于上面的
  // 重建步骤写入（重建会清空实例记录）。
  if (message && message.instance !== undefined && message.instance !== null) {
    context.outputInstanceId = String(message.instance);
  }
  context.deltaReplayActive = deltaReplay;
  if (deltaReplay) {
    // 增量续传只补发断线期间缺失的 chunk：缓冲区和滚动位置原样保留，
    // 缺失字节按 live 输出路径追加，不进入隐藏式全量回放流程。
    // 此前若因用户输入把回放打断置位，必须清除——delta chunk 是缺失
    // 输出的唯一副本，queueTerminalOutput 的打断丢弃会永久丢内容。
    context.backlogReplayInterrupted = false;
    context.backlogReplayEndQueued = false;
    syncActiveTerminalContextAliases(context);
    return;
  }
  if (context.backlogReplayInterrupted) {
    syncActiveTerminalContextAliases(context);
    return;
  }

  context.backlogReplayActive = true;
  context.backlogReplayEndQueued = false;
  context.backlogReplayInterrupted = false;
  syncActiveTerminalContextAliases(context);
  if (context !== activeTerminalContext) {
    return;
  }
  if (context.retainedTerm) {
    terminalHost?.classList.remove("terminal-host-replaying");
    updateTerminalScrollBottomButton();
    return;
  }
  hideTerminalCursorCorrection();
  terminalHost?.classList.add("terminal-host-replaying");
  updateTerminalScrollBottomButton();
}

function endTerminalBacklogReplay(
  { preserveInterrupted = false } = {},
  context = activeTerminalContext,
) {
  if (!context || context.disposed) {
    return;
  }
  context.initialReplayPending = false;
  context.hasLoadedOutput = true;
  const wasDeltaReplay = Boolean(context.deltaReplayActive);
  context.deltaReplayActive = false;
  const swappedRebuiltTerm = completeTerminalContextReconnect(context);
  if (!context.backlogReplayActive) {
    if (!preserveInterrupted) {
      context.backlogReplayEndQueued = false;
      context.backlogReplayInterrupted = false;
      // 增量续传（delta）或干净的空回放结束后缓冲区与服务端一致。
      context.outputStreamGap = false;
      // A cleanly finished replay is the real proof the connection is
      // healthy again: only here do we reset reconnect backoff counters.
      context.reconnectAttempts = 0;
      if (typeof resetTerminalReconnectFailures === "function") {
        resetTerminalReconnectFailures();
      }
      if (typeof trimTerminalSessionCache === "function") {
        trimTerminalSessionCache();
      }
    }
    syncActiveTerminalContextAliases(context);
    if (context === activeTerminalContext) {
      if (!preserveInterrupted && wasDeltaReplay) {
        if (typeof suppressTerminalScrollSaveForLayout === "function") {
          suppressTerminalScrollSaveForLayout();
        }
        restoreTerminalScrollPositionForSession(context.sessionId, { defaultToBottom: true });
      }
      terminalHost?.classList.remove("terminal-host-replaying");
      if (typeof hideTerminalSwitchPlaceholder === "function") {
        hideTerminalSwitchPlaceholder();
      }
      maybeRunTerminalStartupActions();
    } else if (typeof followBackgroundTerminalOutput === "function") {
      followBackgroundTerminalOutput(context);
    }
    return;
  }

  const keepEndQueued = preserveInterrupted && context.backlogReplayEndQueued;
  context.backlogReplayActive = false;
  context.backlogReplayEndQueued = keepEndQueued;
  context.backlogReplayInterrupted = preserveInterrupted && context.backlogReplayInterrupted;
  // 一次未被打断的回放结束后，缓冲区重新与服务端输出流一致，可以再次
  // 作为 seq 水位续传的基线。
  if (!context.backlogReplayInterrupted) {
    context.outputStreamGap = false;
    context.reconnectAttempts = 0;
    if (typeof resetTerminalReconnectFailures === "function") {
      resetTerminalReconnectFailures();
    }
  }
  syncActiveTerminalContextAliases(context);
  if (context !== activeTerminalContext) {
    if (typeof followBackgroundTerminalOutput === "function") {
      followBackgroundTerminalOutput(context);
    }
    return;
  }

  if (typeof suppressTerminalScrollSaveForLayout === "function") {
    suppressTerminalScrollSaveForLayout();
  }
  restoreTerminalScrollPositionForSession(context.sessionId, { defaultToBottom: true });
  if ((swappedRebuiltTerm || !context.localTerminalFitSize) && !preserveInterrupted) {
    if (typeof fitTerminal === "function") {
      fitTerminal({ force: true });
    }
    if (typeof scheduleTerminalSizeSettle === "function") {
      scheduleTerminalSizeSettle();
    }
    if (context.followOutput !== false) {
      scrollTerminalToBottom();
    }
  }
  if (!preserveInterrupted) {
    scheduleTerminalBottomAnchorAfterReplay(context.sessionId);
  }
  if (activeSessionPageScrollRestore?.sessionId === context.sessionId) {
    activeSessionPageScrollRestore.startedAt = Date.now();
  }
  scheduleTerminalRenderRefresh(context, { full: true });
  terminalHost?.classList.remove("terminal-host-replaying");
  hideTerminalSwitchPlaceholder();
  restoreSessionPageScrollIfActive();
  scheduleSessionPageScrollRestore();
  updateTerminalScrollBottomButton();
  syncTerminalCursorCorrection();
  maybeRunTerminalStartupActions();
}


// After backlog replay ends, fitAddon.fit() (called during size-settle) can
// reflow the xterm buffer when rows/cols change and reset the viewport to the
// top. Re-anchor the terminal viewport across that short window. Explicit
// user scroll intent cancels this via cancelTerminalBottomAnchor().
let terminalBottomAnchorToken = 0;
let terminalBottomAnchorSessionId = null;

function scheduleTerminalBottomAnchorAfterReplay(sessionId) {
  if (!sessionId || terminalBacklogReplayInterrupted || activeTerminalContext?.followOutput === false) {
    return;
  }

  terminalBottomAnchorToken += 1;
  const token = terminalBottomAnchorToken;
  terminalBottomAnchorSessionId = sessionId;

  const delays = [0, 80, 180, 360, 720, 1200];
  delays.forEach((delay) => {
    window.setTimeout(() => {
      if (
        token !== terminalBottomAnchorToken ||
        sessionId !== state.activeSessionId ||
        sessionId !== terminalBottomAnchorSessionId ||
        activeTerminalContext?.followOutput === false
      ) {
        return;
      }
      suppressTerminalScrollSaveUntilNextFrame();
      scrollTerminalToBottom();
      saveTerminalScrollPositionForSession(sessionId);
    }, delay);
  });
}

function cancelTerminalBottomAnchor() {
  terminalBottomAnchorToken += 1;
  terminalBottomAnchorSessionId = null;
}

function resetTerminalBacklogReplay(context = activeTerminalContext) {
  if (!context) {
    return;
  }
  context.initialReplayPending = false;
  context.backlogReplayActive = false;
  context.backlogReplayEndQueued = false;
  context.backlogReplayInterrupted = false;
  syncActiveTerminalContextAliases(context);
  if (context === activeTerminalContext) {
    terminalHost?.classList.remove("terminal-host-replaying");
    hideTerminalSwitchPlaceholder();
    updateTerminalScrollBottomButton();
  }
}

function resetTerminalOutputQueue(context = activeTerminalContext) {
  if (!context) {
    return;
  }
  clearTerminalOutputDrainTimer(context);
  context.codexStatusOutputTransformer?.reset?.();
  context.codexStatusOutputTransformer = null;
  context.synchronizedOutputTransformer?.reset?.();
  context.synchronizedOutputTransformer = null;
  context.outputQueue = [];
  context.outputWriteInFlight = false;
  context.outputReplayWriteInFlight = false;
  context.outputWriteId += 1;
  syncActiveTerminalContextAliases(context);
}

function ensureSynchronizedOutputTransformer(context = activeTerminalContext) {
  if (!context || context.disposed) {
    return null;
  }
  if (!context.synchronizedOutputTransformer) {
    const createSynchronizedOutputTransformer =
      globalThis.WebClxTerminalSynchronizedOutput?.createSynchronizedOutputTransformer;
    if (typeof createSynchronizedOutputTransformer === "function") {
      context.synchronizedOutputTransformer = createSynchronizedOutputTransformer();
    }
  }
  return context.synchronizedOutputTransformer || null;
}

function transformTerminalSynchronizedOutput(bytes, context = activeTerminalContext) {
  const transformer = ensureSynchronizedOutputTransformer(context);
  return transformer ? transformer.transform(bytes) : bytes;
}

function flushTerminalSynchronizedOutput(context = activeTerminalContext) {
  return context?.synchronizedOutputTransformer?.flush?.() || new Uint8Array();
}

function ensureCodexStatusOutputTransformer(context = activeTerminalContext) {
  if (!context || context.disposed) {
    return null;
  }
  if (!context.codexStatusOutputTransformer) {
    const createCodexStatusOutputTransformer =
      globalThis.WebClxCodexStatusOutput?.createCodexStatusOutputTransformer;
    if (typeof createCodexStatusOutputTransformer === "function") {
      context.codexStatusOutputTransformer = createCodexStatusOutputTransformer();
    }
  }
  return context.codexStatusOutputTransformer || null;
}

function transformTerminalCodexStatusOutput(bytes, context = activeTerminalContext) {
  const transformer = ensureCodexStatusOutputTransformer(context);
  return transformer ? transformer.transform(bytes) : bytes;
}

function flushCodexStatusOutputTransformer(context = activeTerminalContext) {
  return context?.codexStatusOutputTransformer?.flush?.() || new Uint8Array();
}

function clearTerminalOutputDrainTimer(context) {
  if (!context || context.outputDrainTimer === null) {
    return;
  }
  window.clearTimeout(context.outputDrainTimer);
  context.outputDrainTimer = null;
}

function mergeTerminalRenderRefreshRange(existingRange, nextRange) {
  if (!nextRange) {
    return existingRange || null;
  }
  if (!existingRange) {
    return nextRange;
  }
  if (existingRange.full || nextRange.full) {
    return {
      full: true,
      start: 0,
      end: Math.max(existingRange.end, nextRange.end),
    };
  }
  return {
    full: false,
    start: Math.min(existingRange.start, nextRange.start),
    end: Math.max(existingRange.end, nextRange.end),
  };
}

function scheduleTerminalRenderRefresh(context = activeTerminalContext, options = {}) {
  if (!context || context.disposed || context !== activeTerminalContext) {
    return;
  }

  const rows = Math.max(Number(context.term?.rows) || 0, 1);
  const full = Boolean(options?.full);
  let nextRange;
  if (full) {
    nextRange = { full: true, start: 0, end: rows - 1 };
  } else {
    const buffer = context.term?.buffer?.active;
    const fallbackRow = Number.isFinite(buffer?.cursorY)
      ? Math.min(Math.max(Math.trunc(buffer.cursorY), 0), rows - 1)
      : rows - 1;
    const rawStart = Number.isFinite(options?.startRow) ? Math.trunc(options.startRow) : fallbackRow;
    const rawEnd = Number.isFinite(options?.endRow) ? Math.trunc(options.endRow) : rawStart;
    const start = Math.min(Math.max(Math.min(rawStart, rawEnd), 0), rows - 1);
    const end = Math.min(Math.max(Math.max(rawStart, rawEnd), 0), rows - 1);
    nextRange = { full: false, start, end };
  }

  context.pendingRenderRefreshRange = mergeTerminalRenderRefreshRange(
    context.pendingRenderRefreshRange,
    nextRange,
  );
  if (context.renderRefreshFrame !== null) {
    return;
  }

  context.renderRefreshFrame = window.requestAnimationFrame(() => {
    context.renderRefreshFrame = null;
    const range = context.pendingRenderRefreshRange;
    context.pendingRenderRefreshRange = null;
    if (context.disposed || context !== activeTerminalContext) {
      return;
    }
    const maxRow = Math.max((Number(context.term?.rows) || 0) - 1, 0);
    if (!range || range.full) {
      context.term.refresh(0, maxRow);
      return;
    }
    const start = Math.min(Math.max(range.start, 0), maxRow);
    const end = Math.min(Math.max(range.end, start), maxRow);
    context.term.refresh(start, end);
  });
}

function scheduleTerminalOutputDrain(context) {
  if (
    !context ||
    context.disposed ||
    context.outputWriteInFlight ||
    context.outputDrainTimer !== null
  ) {
    return;
  }

  context.outputDrainTimer = window.setTimeout(() => {
    context.outputDrainTimer = null;
    drainTerminalOutputQueue(context);
  }, TERMINAL_LIVE_OUTPUT_COALESCE_MS);
}

function mergeQueuedTerminalOutputItem(firstItem, context = activeTerminalContext) {
  if (!firstItem || firstItem.kind !== "output") {
    return firstItem;
  }

  const chunks = [firstItem.bytes];
  let totalBytes = firstItem.bytes.length;
  const maxBytes = firstItem.replay
    ? TERMINAL_REPLAY_OUTPUT_MERGE_MAX_BYTES
    : TERMINAL_LIVE_OUTPUT_MERGE_MAX_BYTES;
  while (context.outputQueue.length > 0) {
    const candidate = context.outputQueue[0];
    if (
      candidate.kind !== "output" ||
      candidate.token !== firstItem.token ||
      candidate.replay !== firstItem.replay ||
      totalBytes + candidate.bytes.length > maxBytes
    ) {
      break;
    }
    context.outputQueue.shift();
    chunks.push(candidate.bytes);
    totalBytes += candidate.bytes.length;
  }

  if (chunks.length === 1) {
    return firstItem;
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  chunks.forEach((chunk) => {
    bytes.set(chunk, offset);
    offset += chunk.length;
  });

  return { ...firstItem, bytes };
}

function drainTerminalOutputQueue(context = activeTerminalContext) {
  if (!context || context.disposed || context.outputWriteInFlight) {
    return;
  }

  clearTerminalOutputDrainTimer(context);

  let nextItem = context.outputQueue.shift();
  if (!nextItem) {
    if (typeof trimTerminalSessionCache === "function") {
      trimTerminalSessionCache();
    }
    return;
  }

  if (nextItem.token !== context.connectionToken) {
    drainTerminalOutputQueue(context);
    return;
  }

  if (nextItem.kind === "backlog_replay_end") {
    endTerminalBacklogReplay({}, context);
    drainTerminalOutputQueue(context);
    return;
  }

  if (nextItem.kind === "viewport_size") {
    applyTerminalCanonicalViewportSize(nextItem.size, context);
    drainTerminalOutputQueue(context);
    return;
  }

  nextItem = mergeQueuedTerminalOutputItem(nextItem, context);
  context.outputWriteInFlight = true;
  // Only replay writes gate startup; live output may never become idle.
  context.outputReplayWriteInFlight = Boolean(nextItem.replay);
  const writeId = ++context.outputWriteId;
  const startedInBackground = context !== activeTerminalContext;
  context.hasLoadedOutput = true;
  syncActiveTerminalContextAliases(context);
  const beforeBuffer = context.term?.buffer?.active;
  const prevCursorY = Number.isFinite(beforeBuffer?.cursorY)
    ? Math.trunc(beforeBuffer.cursorY)
    : null;
  const prevBufferLength = beforeBuffer?.length ?? -1;
  const prevBaseY = beforeBuffer?.baseY ?? -1;
  const prevViewportY = beforeBuffer?.viewportY ?? -1;
  if (context === activeTerminalContext) {
    noteTerminalAutoResponseQueries(nextItem.bytes);
  }
  context.term.write(nextItem.bytes, () => {
    if (
      context.disposed ||
      writeId !== context.outputWriteId ||
      nextItem.token !== context.connectionToken
    ) {
      return;
    }

    context.outputWriteInFlight = false;
    context.outputReplayWriteInFlight = false;
    if (!nextItem.replay) {
      context.lastLiveOutputAt = Date.now();
    }
    // If live output arrived while this context was in the background and the
    // user switched to it before xterm's async write callback fired, still
    // treat it as new background output and follow the bottom.
    if (startedInBackground && !nextItem.replay && context === activeTerminalContext) {
      context.followOutput = true;
    }
    // User input/scroll and dropdown switches can happen while xterm parses.
    // Use the latest session intent instead of a pre-write viewport snapshot.
    const stickToBottom = terminalShouldStickToBottomForOutput(context);
    syncActiveTerminalContextAliases(context);
    const afterBuffer = context.term?.buffer?.active;
    if (!context.backlogReplayActive) {
      const afterCursorY = Number.isFinite(afterBuffer?.cursorY)
        ? Math.trunc(afterBuffer.cursorY)
        : prevCursorY;
      const baseChanged = Boolean(afterBuffer && afterBuffer.baseY !== prevBaseY);
      const minCursorY =
        prevCursorY !== null && afterCursorY !== null
          ? Math.min(prevCursorY, afterCursorY)
          : afterCursorY;
      const maxCursorY =
        prevCursorY !== null && afterCursorY !== null
          ? Math.max(prevCursorY, afterCursorY)
          : afterCursorY;
      const startRow = minCursorY !== null ? Math.max(0, minCursorY - (baseChanged ? 2 : 0)) : null;
      const endRow = maxCursorY;
      scheduleTerminalRenderRefresh(context, { startRow, endRow });
    }
    if (context === activeTerminalContext) {
      if (!nextItem.replay && !context.backlogReplayActive && context.initialReplayPending) {
        context.initialReplayPending = false;
        syncActiveTerminalContextAliases(context);
        terminalHost?.classList.remove("terminal-host-replaying");
        if (typeof hideTerminalSwitchPlaceholder === "function") {
          hideTerminalSwitchPlaceholder();
        }
      }
      if (context.backlogReplayActive || stickToBottom) {
        const coreViewport = context.term?._core?.viewport;
        const isUserScrolling = Boolean(context.term?._core?._bufferService?.isUserScrolling);
        const unchangedAtBottom = Boolean(
          !context.backlogReplayActive &&
          afterBuffer &&
          afterBuffer.length === prevBufferLength &&
          afterBuffer.baseY === prevBaseY &&
          afterBuffer.viewportY === prevViewportY &&
          afterBuffer.viewportY >= afterBuffer.baseY &&
          !isUserScrolling &&
          (!coreViewport || coreViewport._lastRecordedBufferLength === afterBuffer.length)
        );
        if (unchangedAtBottom) {
          if (context.followOutput !== false) {
            context.followOutput = true;
          }
        } else {
          if (typeof suppressTerminalScrollSaveUntilNextFrame === "function") {
            suppressTerminalScrollSaveUntilNextFrame();
          }
          scrollTerminalToBottom();
          if (context.followOutput !== false) {
            context.followOutput = true;
            const metrics = terminalScrollMetrics();
            const session = typeof state !== "undefined"
              ? state.sessions?.find((item) => item.id === context.sessionId)
              : null;
            terminalScrollPositions.set(context.sessionId, {
              scrollTop: metrics?.maxScroll ?? 0,
              maxScroll: metrics?.maxScroll ?? 0,
              atBottom: true,
              scrollIntentRevision: context.scrollIntentRevision,
              savedOutputSeq: Number(context.lastOutputSeq || 0),
              savedSeqFraming: Boolean(context.seqFramingActive),
              savedBufferLength: afterBuffer?.length || 0,
              savedLastOutputAt: Number(session?.last_output_at ?? session?.lastOutputAt ?? 0),
              savedAt: Date.now(),
            });
          }
        }
      } else {
        updateTerminalScrollBottomButton();
      }
      if (!context.backlogReplayActive) {
        syncTerminalCursorCorrection();
      }
    } else {
      followBackgroundTerminalOutput(context);
    }
    const followingItem = context.outputQueue[0];
    if (followingItem?.kind === "output" && !followingItem.replay) {
      scheduleTerminalOutputDrain(context);
    } else {
      drainTerminalOutputQueue(context);
    }
  });
}

function queueTerminalOutput(bytes, token, context = activeTerminalContext) {
  if (!context || context.disposed || !(bytes instanceof Uint8Array) || bytes.length === 0) {
    return;
  }
  if (context.backlogReplayInterrupted && !context.backlogReplayEndQueued) {
    return;
  }

  const synchronizedBytes = transformTerminalSynchronizedOutput(bytes, context);
  if (synchronizedBytes.length === 0) {
    return;
  }
  const replay = context.backlogReplayActive && !context.backlogReplayEndQueued;
  if (!replay) {
    context.lastLiveOutputAt = Date.now();
  }
  const transformedBytes = replay
    ? transformTerminalCodexStatusOutput(synchronizedBytes, context)
    : synchronizedBytes;
  if (transformedBytes.length === 0) {
    return;
  }

  context.outputQueue.push({ kind: "output", bytes: transformedBytes, token, replay });
  syncActiveTerminalContextAliases(context);
  if (
    replay ||
    context !== activeTerminalContext ||
    document.visibilityState === "hidden"
  ) {
    drainTerminalOutputQueue(context);
  } else {
    scheduleTerminalOutputDrain(context);
  }
}

function queueTerminalViewportSize(size, token, context = activeTerminalContext) {
  const cols = Math.trunc(Number(size?.cols));
  const rows = Math.trunc(Number(size?.rows));
  if (
    !context ||
    context.disposed ||
    token !== context.connectionToken ||
    !Number.isFinite(cols) ||
    !Number.isFinite(rows) ||
    cols < 2 ||
    rows < 2
  ) {
    return;
  }

  const previous = context.outputQueue[context.outputQueue.length - 1];
  if (previous?.kind === "viewport_size" && previous.token === token) {
    previous.size = { cols, rows };
  } else {
    context.outputQueue.push({ kind: "viewport_size", size: { cols, rows }, token });
  }
  syncActiveTerminalContextAliases(context);
  drainTerminalOutputQueue(context);
}

function queueTerminalBacklogReplayEnd(token, context = activeTerminalContext) {
  if (!context || context.disposed) {
    return;
  }
  const synchronizedPendingBytes = flushTerminalSynchronizedOutput(context);
  const transformedSynchronizedPendingBytes =
    synchronizedPendingBytes.length > 0
      ? transformTerminalCodexStatusOutput(synchronizedPendingBytes, context)
      : new Uint8Array();
  if (transformedSynchronizedPendingBytes.length > 0) {
    context.outputQueue.push({
      kind: "output",
      bytes: transformedSynchronizedPendingBytes,
      token,
      replay: context.backlogReplayActive && !context.backlogReplayEndQueued,
    });
  }
  const pendingBytes = flushCodexStatusOutputTransformer(context);
  if (pendingBytes.length > 0) {
    context.outputQueue.push({
      kind: "output",
      bytes: pendingBytes,
      token,
      replay: context.backlogReplayActive && !context.backlogReplayEndQueued,
    });
  }
  context.backlogReplayEndQueued = true;
  context.outputQueue.push({ kind: "backlog_replay_end", token });
  syncActiveTerminalContextAliases(context);
  drainTerminalOutputQueue(context);
}

function interruptTerminalBacklogReplayForInput() {
  const context = activeTerminalContext;
  if (!context) {
    return;
  }
  // 被打断的回放会丢弃队列中的回放字节，缓冲区自此与服务端输出流不再
  // 一致；在下一次完整回放重建缓冲前，禁止用它做 seq 水位续传的基线。
  if (!context.backlogReplayActive) {
    if (context.initialReplayPending) {
      context.initialReplayPending = false;
      context.backlogReplayInterrupted = true;
      context.outputStreamGap = true;
      context.outputQueue = context.outputQueue.filter((item) => !item.replay);
      syncActiveTerminalContextAliases(context);
      terminalHost?.classList.remove("terminal-host-replaying");
      if (typeof hideTerminalSwitchPlaceholder === "function") {
        hideTerminalSwitchPlaceholder();
      }
    }
    return;
  }

  context.backlogReplayInterrupted = true;
  context.outputStreamGap = true;
  context.outputQueue = context.outputQueue.filter((item) => !item.replay);
  syncActiveTerminalContextAliases(context);
  endTerminalBacklogReplay({ preserveInterrupted: true }, context);
}

function handleTerminalBacklogReplayControl(
  message,
  token = activeTerminalContext?.connectionToken,
  context = activeTerminalContext,
) {
  if (message?.type !== "terminal_backlog_replay") {
    return false;
  }

  if (message.action === "start") {
    beginTerminalBacklogReplay(context, message);
  } else if (message.action === "end") {
    queueTerminalBacklogReplayEnd(token, context);
  }
  return true;
}

function scrollTerminalToTop() {
  if (typeof term.scrollToTop === "function") {
    term.scrollToTop();
  } else {
    const metrics = terminalScrollMetrics();
    if (metrics) {
      metrics.viewport.scrollTop = 0;
    }
  }

  scheduleTerminalViewportDomSync();
  updateTerminalScrollBottomButton();
}

// xterm.js treats buffer viewportY/ydisp as the logical scroll position, then
// mirrors it to DOM scrollTop from Viewport._refresh in requestAnimationFrame.
// webClx calls scrollToBottom()/scrollToTop() in several programmatic paths
// (session replay, output writes, layout fixes). Those calls update viewportY
// immediately but leave scrollTop and sometimes _scrollArea height stale until
// the next frame. Use the buffer position as the canonical value and keep the
// DOM projection synchronized before xterm interprets more scroll input.
function syncTerminalViewportScrollBeforeWheel(event) {
  // Real wheel input targets the canvas inside .xterm-screen; .xterm-viewport
  // is a sibling, so a viewport-level wheel listener never fires. Guard at
  // document level and only act when the wheel is over the terminal.
  if (!isTerminalEventTarget(event?.target)) {
    return;
  }
  const pendingProgrammaticRefresh = Boolean(term?._core?.viewport?._refreshAnimationFrame);
  const synced = syncTerminalViewportDomToBuffer({ syncScrollTop: pendingProgrammaticRefresh });
  if (
    Number(event.deltaY) &&
    term?.buffer?.active?.type !== "alternate" &&
    !term?._core?.coreMouseService?.areMouseEventsActive
  ) {
    clearTerminalViewportPendingScrollIgnore();
    noteTerminalUserScrollIntent();
    if (typeof noteTerminalManualScrollGesture === "function") {
      noteTerminalManualScrollGesture(activeTerminalContext);
    }
    const context = activeTerminalContext;
    const scrollIntentRevision = context?.scrollIntentRevision;
    const scrollingUp = Number(event.deltaY) < 0 && !terminalScrollMetrics()?.atTop;
    if (context && scrollingUp) {
      context.followOutput = false;
      if (term?._core?._bufferService) {
        term._core._bufferService.isUserScrolling = true;
      }
    }
    // xterm's wheel handler runs after this capture listener. Save after it
    // scrolls, even within the layout suppression window of a fresh switch.
    window.requestAnimationFrame(() => {
      if (context === activeTerminalContext && scrollIntentRevision === context?.scrollIntentRevision) {
        const currentMetrics = terminalScrollMetrics();
        if (scrollingUp && context.followOutput === false && currentMetrics?.atBottom) {
          return;
        }
        if (!scrollingUp && currentMetrics?.atBottom && term?._core?._bufferService?.isUserScrolling) {
          term._core._bufferService.isUserScrolling = false;
        }
        saveTerminalScrollPositionForSession(context?.sessionId, { userIntent: true });
      }
    });
  }

  // xterm scrolls by mutating scrollTop itself and never preventDefaults, so
  // on a page with scrollable overflow below the terminal every wheel step
  // also chained into the page scroll, sliding the terminal out of view. The
  // terminal consumes the gesture entirely; page scrolling happens outside the
  // terminal (page scroll rail, non-terminal areas, touch outside term).
  // Consume the gesture only when the terminal can actually move in this
  // direction. Letting boundary wheel events pass restores scrolling to the
  // rest of the page, which had become unreachable in common terminal views.
  // In headless Chrome, canceling the untrusted-looking terminal wheel still
  // suppresses synthetic wheel chaining even when defaultPrevented reads false.
  // Keep an explicit browser-side page scroll for valid upward boundary input.
  if (
    synced &&
    Number(event?.deltaY) < 0 &&
    terminalScrollMetrics()?.atTop &&
    window.scrollY > 0
  ) {
    event.preventDefault();
    window.scrollBy({ top: Number(event.deltaY), behavior: "auto" });
    return;
  }
  if (
    synced &&
    Number(event?.deltaY) > 0 &&
    terminalScrollMetrics()?.atBottom
  ) {
    event.preventDefault();
  }
}

// xterm.js translates wheel input into up/down arrow key sequences whenever
// the active buffer has no scrollback — that is the alternate buffer used by
// Codex/Claude TUIs. Their input box then interprets those injected arrow keys
// as history navigation. Only real arrow keys may navigate history, so block
// the event before it reaches xterm's screen-level handler. Mouse tracking
// stays untouched so apps like htop keep receiving wheel events.
function blockTerminalAlternateBufferWheelHistory(event) {
  const buffer = term?.buffer?.active;
  if (!buffer || buffer.type !== "alternate") {
    return;
  }
  if (term?._core?.coreMouseService?.areMouseEventsActive) {
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
}

let terminalProgrammaticViewportScroll = null;
const TERMINAL_PROGRAMMATIC_SCROLL_ECHO_MS = 250;
let terminalViewportDomSyncFrame = null;
let terminalViewportDomSyncImmediateTimer = null;
let terminalViewportDomSyncTimeout = null;

function clearTerminalViewportPendingScrollIgnore(instance = term) {
  const coreViewport = instance?._core?.viewport;
  if (coreViewport && coreViewport._ignoreNextScrollEvent) {
    coreViewport._ignoreNextScrollEvent = false;
  }
  terminalProgrammaticViewportScroll = null;
}

function recordProgrammaticTerminalViewportScroll(viewport, targetTop, appliedTop) {
  terminalProgrammaticViewportScroll = {
    viewport,
    targetTop,
    appliedTop,
    at: Date.now(),
  };
}

function consumeProgrammaticTerminalViewportScrollEcho(viewport) {
  const record = terminalProgrammaticViewportScroll;
  if (!record || record.viewport !== viewport) {
    return false;
  }
  terminalProgrammaticViewportScroll = null;
  if (Date.now() - record.at > TERMINAL_PROGRAMMATIC_SCROLL_ECHO_MS) {
    return false;
  }
  return Math.abs((viewport?.scrollTop ?? 0) - record.appliedTop) <= 1;
}

function syncTerminalViewportDomToBuffer({ syncScrollTop = true } = {}) {
  if (!term) {
    return false;
  }
  const viewport = terminalViewportElement() || terminalViewportScrollEl;
  const coreViewport = term?._core?.viewport;
  if (!viewport || !coreViewport) {
    return false;
  }
  if (viewport.offsetHeight === 0) {
    return false;
  }

  const buffer = term.buffer?.active;
  if (!buffer) {
    return false;
  }
  if (
    syncScrollTop &&
    typeof coreViewport.syncScrollArea === "function" &&
    (coreViewport._lastRecordedBufferLength !== buffer.length ||
      coreViewport._lastRecordedViewportHeight !== viewport.offsetHeight)
  ) {
    const hadIgnore = Boolean(coreViewport._ignoreNextScrollEvent);
    const prevScrollTop = viewport.scrollTop;
    coreViewport.syncScrollArea(true);
    if (!hadIgnore && coreViewport._ignoreNextScrollEvent && viewport.scrollTop === prevScrollTop) {
      coreViewport._ignoreNextScrollEvent = false;
    }
  }
  const rowHeight = terminalViewportRowHeight();
  if (!rowHeight) {
    return false;
  }

  const expectedTop = buffer.viewportY * rowHeight;

  const dimensions = term?._core?._renderService?.dimensions;
  const canvasHeight = dimensions?.canvasHeight;
  if (Number.isFinite(canvasHeight) && canvasHeight > 0) {
    const viewportHeight = viewport.offsetHeight;
    // The canonical shared viewport can have more rows than this browser's
    // visible host (for example, a desktop and a phone viewing one session).
    // In that case the canvas is taller than the DOM viewport, but it must not
    // reduce the scroll area: doing so makes the lower buffer rows unreachable
    // until a later input/layout pass happens to refit xterm.
    const viewportCanvasDifference = Math.max(viewportHeight - canvasHeight, 0);
    const desiredBufferHeight =
      Math.round(rowHeight * buffer.length) + viewportCanvasDifference;
    if (Number.isFinite(desiredBufferHeight) && desiredBufferHeight > 0) {
      const scrollArea = coreViewport._scrollArea;
      if (
        scrollArea instanceof HTMLElement &&
        Math.abs(scrollArea.offsetHeight - desiredBufferHeight) > 1
      ) {
        scrollArea.style.height = `${desiredBufferHeight}px`;
        coreViewport._lastRecordedBufferHeight = desiredBufferHeight;
      }
    }
  }

  const domMax = Math.max(viewport.scrollHeight - viewport.clientHeight, 0);
  const atBufferBottom = buffer.viewportY >= buffer.baseY;
  const targetTop = atBufferBottom ? Math.max(expectedTop, domMax) : expectedTop;
  const tolerance = atBufferBottom ? 0.5 : 1;

  if (syncScrollTop && Math.abs(viewport.scrollTop - targetTop) > tolerance) {
    viewport.scrollTop = targetTop;
    recordProgrammaticTerminalViewportScroll(viewport, targetTop, viewport.scrollTop);
  }
  return true;
}

function terminalViewportRowHeight() {
  const dimensions = term?._core?._renderService?.dimensions;
  const fromViewport = term?._core?.viewport?._currentRowHeight;
  const candidate = Number.isFinite(fromViewport) && fromViewport > 0
    ? fromViewport
    : dimensions?.actualCellHeight;
  return Number.isFinite(candidate) && candidate > 0 ? candidate : 0;
}

function scrollTerminalToDomScrollTop(scrollTop, maxScroll = null) {
  const rowHeight = terminalViewportRowHeight();
  const viewport = terminalViewportScrollEl || terminalViewportElement();
  if (!viewport || !rowHeight) {
    return false;
  }

  const effectiveMaxScroll = Number.isFinite(maxScroll)
    ? Math.max(maxScroll, 0)
    : Math.max(viewport.scrollHeight - viewport.clientHeight, 0);
  const targetScrollTop = clampNumber(Number(scrollTop) || 0, 0, effectiveMaxScroll);
  const targetLine = Math.max(Math.round(targetScrollTop / rowHeight), 0);

  if (typeof term.scrollToLine === "function") {
    term.scrollToLine(targetLine);
  } else {
    viewport.scrollTop = targetScrollTop;
  }

  scheduleTerminalViewportDomSync();
  return true;
}

function scheduleTerminalViewportDomSync() {
  syncTerminalViewportDomToBuffer();
  const capturedContext = typeof activeTerminalContext !== "undefined" ? activeTerminalContext : null;
  const capturedRevision = capturedContext?.scrollIntentRevision;
  const sync = () => {
    const currentContext = typeof activeTerminalContext !== "undefined" ? activeTerminalContext : null;
    if (
      currentContext !== capturedContext ||
      currentContext?.scrollIntentRevision !== capturedRevision
    ) {
      return;
    }
    syncTerminalViewportDomToBuffer();
    updateTerminalScrollBottomButton();
  };
  if (terminalViewportDomSyncFrame !== null && typeof window.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(terminalViewportDomSyncFrame);
    terminalViewportDomSyncFrame = null;
  }
  if (terminalViewportDomSyncImmediateTimer !== null && typeof window.clearTimeout === "function") {
    window.clearTimeout(terminalViewportDomSyncImmediateTimer);
    terminalViewportDomSyncImmediateTimer = null;
  }
  if (terminalViewportDomSyncTimeout !== null && typeof window.clearTimeout === "function") {
    window.clearTimeout(terminalViewportDomSyncTimeout);
    terminalViewportDomSyncTimeout = null;
  }
  if (typeof window.requestAnimationFrame === "function") {
    terminalViewportDomSyncFrame = window.requestAnimationFrame(() => {
      terminalViewportDomSyncFrame = null;
      sync();
    });
  } else {
    terminalViewportDomSyncImmediateTimer = window.setTimeout(() => {
      terminalViewportDomSyncImmediateTimer = null;
      sync();
    }, 0);
  }
  terminalViewportDomSyncTimeout = window.setTimeout(() => {
    terminalViewportDomSyncTimeout = null;
    sync();
  }, 80);
}

let terminalViewportVisibilityObserver = null;
let terminalViewportLastOffsetHeight = 0;

function bindTerminalViewportScroll() {
  const viewport = terminalViewportElement();
  if (!viewport || viewport === terminalViewportScrollEl) {
    return;
  }

  terminalViewportVisibilityObserver?.disconnect?.();
  terminalViewportVisibilityObserver = null;
  terminalViewportScrollEl?.removeEventListener("scroll", repairTerminalViewportScrollArea, true);
  terminalViewportScrollEl?.removeEventListener("scroll", handleTerminalViewportScroll);
  terminalViewportScrollEl?.removeEventListener("pointerdown", handleTerminalViewportPointerIntent, true);
  terminalViewportScrollEl?.removeEventListener("mousedown", handleTerminalViewportPointerIntent, true);
  terminalViewportScrollEl?.removeEventListener("wheel", syncTerminalViewportScrollBeforeWheel, true);
  // addEventListener dedupes identical (type, listener, capture) pairs, so
  // rebinding per terminal element does not stack document-level listeners.
  document.addEventListener("wheel", syncTerminalViewportScrollBeforeWheel, {
    passive: false,
    capture: true,
  });
  terminalViewportScrollEl = viewport;
  terminalViewportLastOffsetHeight = Number(viewport.offsetHeight) || 0;
  if (typeof ResizeObserver === "function") {
    terminalViewportVisibilityObserver = new ResizeObserver(() => {
      if (viewport !== terminalViewportScrollEl || viewport !== terminalViewportElement()) {
        return;
      }
      const nextHeight = Number(viewport.offsetHeight) || 0;
      const wasHidden = terminalViewportLastOffsetHeight <= 0;
      terminalViewportLastOffsetHeight = nextHeight;
      if (wasHidden && nextHeight > 0) {
        if (typeof suppressTerminalScrollSaveUntilNextFrame === "function") {
          suppressTerminalScrollSaveUntilNextFrame();
        }
        if (
          activeTerminalContext?.followOutput !== false &&
          typeof scrollTerminalToBottom === "function"
        ) {
          scrollTerminalToBottom();
        } else {
          syncTerminalViewportDomToBuffer();
        }
      }
    });
    terminalViewportVisibilityObserver.observe(viewport);
  }
  terminalViewportScrollEl.addEventListener("pointerdown", handleTerminalViewportPointerIntent, {
    passive: true,
    capture: true,
  });
  terminalViewportScrollEl.addEventListener("mousedown", handleTerminalViewportPointerIntent, {
    passive: true,
    capture: true,
  });
  terminalViewportScrollEl.addEventListener("scroll", repairTerminalViewportScrollArea, {
    passive: true,
    capture: true,
  });
  terminalViewportScrollEl.addEventListener("scroll", handleTerminalViewportScroll, {
    passive: true,
  });
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function pageScrollMetrics() {
  if (!pageScrollRailEl) {
    return null;
  }

  const scrollingEl = document.scrollingElement || document.documentElement;
  const scrollHeight = Math.max(scrollingEl.scrollHeight, window.innerHeight);
  const maxScroll = Math.max(scrollHeight - window.innerHeight, 0);
  const trackHeight = pageScrollRailEl.clientHeight || 0;
  const usableHeight = Math.max(trackHeight - PAGE_SCROLL_RAIL_PADDING * 2, 0);
  const thumbHeight =
    usableHeight > 0
      ? clampNumber(
          Math.round((window.innerHeight / scrollHeight) * usableHeight),
          Math.min(PAGE_SCROLL_RAIL_MIN_THUMB_SIZE, usableHeight),
          usableHeight,
        )
      : 0;
  const travel = Math.max(usableHeight - thumbHeight, 0);
  const scrollTop = window.scrollY || scrollingEl.scrollTop || 0;
  const ratio = maxScroll > 0 ? clampNumber(scrollTop / maxScroll, 0, 1) : 0;

  return {
    maxScroll,
    thumbHeight,
    trackHeight,
    travel,
    ratio,
    usableHeight,
  };
}

function capturePageScrollSnapshotForLayout() {
  const scrollingEl = document.scrollingElement || document.documentElement;
  if (!scrollingEl) {
    return null;
  }

  const scrollHeight = Math.max(scrollingEl.scrollHeight, window.innerHeight);
  const maxScroll = Math.max(scrollHeight - window.innerHeight, 0);
  const scrollTop = window.scrollY || scrollingEl.scrollTop || 0;
  return {
    atBottom: maxScroll <= 0 || maxScroll - scrollTop <= TERMINAL_PAGE_SCROLL_BOTTOM_TOLERANCE_PX,
  };
}

function restorePageScrollSnapshotForLayout(snapshot) {
  if (!snapshot?.atBottom) {
    return;
  }

  const scrollingEl = document.scrollingElement || document.documentElement;
  if (!scrollingEl) {
    return;
  }

  const scrollHeight = Math.max(scrollingEl.scrollHeight, window.innerHeight);
  const maxScroll = Math.max(scrollHeight - window.innerHeight, 0);
  const currentScrollTop = window.scrollY || scrollingEl.scrollTop || 0;
  if (maxScroll - currentScrollTop <= TERMINAL_PAGE_SCROLL_BOTTOM_TOLERANCE_PX) {
    updatePageScrollRail();
    return;
  }
  window.scrollTo({
    top: maxScroll,
    behavior: "auto",
  });
  updatePageScrollRail();
}

function pageIsAtBottomForLayout() {
  return Boolean(capturePageScrollSnapshotForLayout()?.atBottom);
}

function schedulePageScrollSnapshotRestore(snapshot) {
  if (!snapshot?.atBottom) {
    return;
  }

  const token = ++pageScrollLayoutRestoreToken;
  const restore = () => {
    if (token !== pageScrollLayoutRestoreToken) {
      return;
    }
    restorePageScrollSnapshotForLayout(snapshot);
  };

  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(restore);
  } else {
    window.setTimeout(restore, 0);
  }
  window.setTimeout(restore, 80);
  window.setTimeout(restore, TERMINAL_LAYOUT_SCROLL_SUPPRESSION_MS);
}

function preservePageScrollDuringLayout(layoutCallback) {
  const snapshot = capturePageScrollSnapshotForLayout();
  try {
    layoutCallback();
  } finally {
    restorePageScrollSnapshotForLayout(snapshot);
    schedulePageScrollSnapshotRestore(snapshot);
  }
}

function beginSessionPageScrollRestore(sessionId, connectionId = null) {
  if (!sessionId) {
    activeSessionPageScrollRestore = null;
    return null;
  }

  // Always restore to page bottom on session switch, regardless of where the
  // page was before. term.reset() collapses document height and the browser
  // moves scrollTop toward 0; without an active restore state the page stays
  // stranded at the top. The user expects the new terminal to appear at the
  // bottom after switching.
  const restoreState = {
    token: ++sessionPageScrollRestoreToken,
    sessionId,
    connectionId: Number.isInteger(connectionId) ? connectionId : null,
    snapshot: { atBottom: true },
    startedAt: Date.now(),
    lastRestoredAt: 0,
  };
  activeSessionPageScrollRestore = restoreState;
  return restoreState;
}

function sessionPageScrollRestoreStillActive(restoreState) {
  if (!restoreState || restoreState !== activeSessionPageScrollRestore) {
    return false;
  }
  if (restoreState.token !== sessionPageScrollRestoreToken) {
    return false;
  }
  if (restoreState.sessionId !== state.activeSessionId) {
    return false;
  }
  if (restoreState.connectionId !== null && restoreState.connectionId !== connectionToken) {
    return false;
  }
  return (
    terminalBacklogReplayActive ||
    Date.now() - restoreState.startedAt <= TERMINAL_SESSION_PAGE_SCROLL_RESTORE_MS
  );
}

function bindSessionPageScrollRestoreToConnection(sessionId, connectionId) {
  if (
    activeSessionPageScrollRestore?.sessionId === sessionId &&
    activeSessionPageScrollRestore.connectionId === null
  ) {
    activeSessionPageScrollRestore.connectionId = connectionId;
    scheduleSessionPageScrollRestore(activeSessionPageScrollRestore);
  }
}

function restoreSessionPageScrollIfActive(restoreState = activeSessionPageScrollRestore) {
  if (terminalBacklogReplayActive) {
    return;
  }

  if (!sessionPageScrollRestoreStillActive(restoreState)) {
    if (restoreState === activeSessionPageScrollRestore) {
      activeSessionPageScrollRestore = null;
    }
    return;
  }

  sessionPageScrollProgrammaticUntil = Date.now() + 120;
  restorePageScrollSnapshotForLayout(restoreState.snapshot);
  restoreState.lastRestoredAt = Date.now();
}

function cancelSessionPageScrollRestore() {
  if (!activeSessionPageScrollRestore) {
    return;
  }

  activeSessionPageScrollRestore = null;
  sessionPageScrollRestoreToken += 1;
}

function cancelSessionPageScrollRestoreForUserScrollIntent() {
  cancelTerminalBottomAnchor();
  if (!activeSessionPageScrollRestore || Date.now() <= sessionPageScrollProgrammaticUntil) {
    return;
  }
  cancelSessionPageScrollRestore();
}

function scheduleSessionPageScrollRestore(restoreState = activeSessionPageScrollRestore) {
  if (!restoreState?.snapshot?.atBottom) {
    return;
  }

  const restore = () => {
    restoreSessionPageScrollIfActive(restoreState);
  };

  restore();
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(restore);
  } else {
    window.setTimeout(restore, 0);
  }
  window.setTimeout(restore, 80);
  window.setTimeout(restore, TERMINAL_LAYOUT_SCROLL_SUPPRESSION_MS);
  window.setTimeout(restore, TERMINAL_SESSION_PAGE_SCROLL_RESTORE_MS);
}

function updatePageScrollRail() {
  if (!pageScrollRailEl || !pageScrollThumbEl) {
    return;
  }

  const metrics = pageScrollMetrics();
  const shouldHide = !metrics || metrics.trackHeight <= 0 || metrics.maxScroll <= 0;
  pageScrollRailEl.hidden = shouldHide;
  if (shouldHide) {
    return;
  }

  const offset = PAGE_SCROLL_RAIL_PADDING + metrics.travel * metrics.ratio;
  pageScrollThumbEl.style.height = `${Math.round(metrics.thumbHeight)}px`;
  pageScrollThumbEl.style.transform = `translateY(${Math.round(offset)}px)`;

  const percent = Math.round(metrics.ratio * 100);
  pageScrollRailEl.setAttribute("aria-valuenow", String(percent));
  if (percent <= 0) {
    pageScrollRailEl.setAttribute("aria-valuetext", "页面顶部");
  } else if (percent >= 100) {
    pageScrollRailEl.setAttribute("aria-valuetext", "页面底部");
  } else {
    pageScrollRailEl.setAttribute("aria-valuetext", `页面位置 ${percent}%`);
  }
}

function scrollPageToRatio(ratio) {
  const metrics = pageScrollMetrics();
  if (!metrics) {
    return;
  }

  window.scrollTo({
    top: Math.round(clampNumber(ratio, 0, 1) * metrics.maxScroll),
    behavior: "auto",
  });
}

function scrollPageByAmount(delta) {
  if (!delta) {
    return;
  }

  window.scrollBy({
    top: delta,
    behavior: "auto",
  });
}

function railRatioFromClientY(clientY) {
  const metrics = pageScrollMetrics();
  if (!metrics || !pageScrollRailEl) {
    return 0;
  }

  const rect = pageScrollRailEl.getBoundingClientRect();
  if (metrics.travel <= 0) {
    return clientY < rect.top + rect.height / 2 ? 0 : 1;
  }

  const offset = clientY - rect.top - PAGE_SCROLL_RAIL_PADDING - metrics.thumbHeight / 2;
  return clampNumber(offset / metrics.travel, 0, 1);
}

function handlePageScrollRailPointerDown(event) {
  if (!pageScrollRailEl || (event.pointerType !== "touch" && event.button !== 0)) {
    return;
  }

  event.preventDefault();
  pageScrollRailEl.classList.add("dragging");
  pageScrollRailDrag = {
    pointerId: event.pointerId,
  };
  if (typeof pageScrollRailEl.setPointerCapture === "function") {
    pageScrollRailEl.setPointerCapture(event.pointerId);
  }
  scrollPageToRatio(railRatioFromClientY(event.clientY));
}

function handlePageScrollRailPointerMove(event) {
  if (!pageScrollRailDrag || event.pointerId !== pageScrollRailDrag.pointerId) {
    return;
  }

  event.preventDefault();
  scrollPageToRatio(railRatioFromClientY(event.clientY));
}

function clearPageScrollRailDrag(pointerId = null) {
  if (!pageScrollRailDrag || (pointerId !== null && pointerId !== pageScrollRailDrag.pointerId)) {
    return;
  }

  if (
    pageScrollRailEl &&
    typeof pageScrollRailEl.hasPointerCapture === "function" &&
    pageScrollRailEl.hasPointerCapture(pageScrollRailDrag.pointerId)
  ) {
    pageScrollRailEl.releasePointerCapture(pageScrollRailDrag.pointerId);
  }
  pageScrollRailEl?.classList.remove("dragging");
  pageScrollRailDrag = null;
  focusTerminalAfterTransientControl();
}

function handlePageScrollRailWheel(event) {
  event.preventDefault();
  scrollPageByAmount(event.deltaY);
}

function handlePageScrollRailKeydown(event) {
  switch (event.key) {
    case "Home":
      event.preventDefault();
      scrollPageToTop();
      break;
    case "End":
      event.preventDefault();
      scrollPageToRatio(1);
      break;
    case "PageUp":
      event.preventDefault();
      scrollPageByAmount(-window.innerHeight * 0.8);
      break;
    case "PageDown":
    case " ":
      event.preventDefault();
      scrollPageByAmount(window.innerHeight * 0.8);
      break;
    case "ArrowUp":
      event.preventDefault();
      scrollPageByAmount(-120);
      break;
    case "ArrowDown":
      event.preventDefault();
      scrollPageByAmount(120);
      break;
  }
}

function handleTerminalNavScrollPointerDown(event) {
  if (!terminalNavScrollEl || (event.pointerType === "mouse" && event.button !== 0)) {
    return;
  }

  event.preventDefault();
  if (terminalNavScrollEl.scrollWidth <= terminalNavScrollEl.clientWidth + 1) {
    focusTerminalAfterTransientControl();
    return;
  }

  terminalNavScrollDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startScrollLeft: terminalNavScrollEl.scrollLeft,
  };
  terminalNavScrollEl.classList.add("dragging");
  if (typeof terminalNavScrollEl.setPointerCapture === "function") {
    terminalNavScrollEl.setPointerCapture(event.pointerId);
  }
}

function handleTerminalNavScrollPointerMove(event) {
  if (!terminalNavScrollEl || !terminalNavScrollDrag || event.pointerId !== terminalNavScrollDrag.pointerId) {
    return;
  }

  terminalNavScrollEl.scrollLeft =
    terminalNavScrollDrag.startScrollLeft - (event.clientX - terminalNavScrollDrag.startX);
  event.preventDefault();
}

function clearTerminalNavScrollDrag(pointerId = null) {
  if (
    !terminalNavScrollDrag ||
    (pointerId !== null && pointerId !== terminalNavScrollDrag.pointerId)
  ) {
    return;
  }

  if (
    terminalNavScrollEl &&
    typeof terminalNavScrollEl.hasPointerCapture === "function" &&
    terminalNavScrollEl.hasPointerCapture(terminalNavScrollDrag.pointerId)
  ) {
    terminalNavScrollEl.releasePointerCapture(terminalNavScrollDrag.pointerId);
  }
  terminalNavScrollEl?.classList.remove("dragging");
  terminalNavScrollDrag = null;
  focusTerminalAfterTransientControl();
}
