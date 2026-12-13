// webClx terminal navigation, viewport geometry, and terminal-scroll layout helpers.
// Extracted from terminal.js as global declarations; no top-level DOM setup.

function toggleTerminalSoftKeyboard() {
  if (terminalSoftKeyboardAutoVisible()) {
    return;
  }

  state.temporaryDesktopTerminalSoftKeyboardVisible =
    !state.temporaryDesktopTerminalSoftKeyboardVisible;
  syncTerminalSoftKeyboardVisibility();
  fitTerminal({ force: true });
  scheduleTerminalSizeSettle();
  syncTerminalStickyOffsets();
  syncTerminalNavScroll({ forceEnd: true });
  syncScrollTopButtonOffset();
  updateScrollTopButton();
  updateTerminalScrollBottomButton();
  updatePageScrollRail();
  updateStatus(
    state.temporaryDesktopTerminalSoftKeyboardVisible ? "已显示软键盘。" : "已收起软键盘。",
    "muted",
  );
}

function buildTerminalUrl(sessionId, pathValue = state.currentPath) {
  const nextParams = new URLSearchParams();
  const normalizedPath = normalizeTerminalPath(pathValue);
  if (normalizedPath) {
    nextParams.set("path", normalizedPath);
  }
  if (sessionId) {
    nextParams.set("session", sessionId);
  }
  const query = nextParams.toString();
  return query ? `/terminal?${query}` : "/terminal";
}

function buildWorkspaceUrl(homePath = "/workspace") {
  const rawHomePath = String(homePath || "/");
  const hashIndex = rawHomePath.indexOf("#");
  const basePath = (hashIndex >= 0 ? rawHomePath.slice(0, hashIndex) : rawHomePath) || "/";
  const hashSuffix = hashIndex >= 0 ? rawHomePath.slice(hashIndex) : "";
  const nextParams = new URLSearchParams();
  const normalizedPath = normalizeTerminalPath(state.currentPath);
  if (normalizedPath) {
    nextParams.set("path", normalizedPath);
  }
  if (state.activeSessionId) {
    nextParams.set("terminal_session", state.activeSessionId);
  }
  const query = nextParams.toString();
  return `${basePath}${query ? `?${query}` : ""}${hashSuffix}`;
}

// The floating schedule counter opens a compact task editor for this terminal.
function openScheduledTaskManagement() {
  // 定时任务管理器是页面内对话框，不打开真实浏览器窗口。
  const dialog = document.getElementById("terminal-scheduled-tasks-dialog");
  if (dialog && typeof openScheduledTasksDialog === "function") {
    openScheduledTasksDialog();
    return;
  }
  dialog?.showModal();
}

// Opens the unified task manager with an initial message draft (e.g. handed off from Ctrl+V paste dialog).
function openScheduledTaskManagementWithDraft(draft = {}) {
  const dialog = document.getElementById("terminal-scheduled-tasks-dialog");
  if (dialog && typeof openScheduledTasksDialogWithDraft === "function") {
    openScheduledTasksDialogWithDraft(draft);
    return;
  }
  openScheduledTaskManagement();
}

function currentLocationSessionId() {
  return readLocationState().sessionId;
}

function shouldCreateInitialTerminalSession() {
  if (initialLocation.sessionId) {
    return false;
  }
  return Boolean(initialLocation.fresh || initialLocation.runCommand);
}

function syncTopNavigation() {
  topNavLinks.forEach((link) => {
    link.href = buildWorkspaceUrl(link.dataset.homePath || "/workspace");
  });
}

function updateNavigationButtons() {
  if (navigateBackButton) {
    navigateBackButton.disabled = window.history.length <= 1 && state.historyIndex <= 0;
  }
  if (navigateForwardButton) {
    navigateForwardButton.disabled = state.historyIndex >= state.historyMaxIndex;
  }
}

function syncTerminalStickyOffsets() {
  const height = terminalPageNavEl?.getBoundingClientRect().height || 0;
  document.documentElement.style.setProperty("--terminal-page-nav-height", `${Math.ceil(height)}px`);
}

function readCssPixels(value) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function currentViewportBounds() {
  const visualViewport = window.visualViewport;
  const visualViewportHeight = visualViewport?.height;
  if (Number.isFinite(visualViewportHeight) && visualViewportHeight > 0) {
    const visualViewportTop = Number.isFinite(visualViewport.offsetTop) ? Math.max(visualViewport.offsetTop, 0) : 0;
    const top = Math.round(visualViewportTop);
    const height = Math.round(visualViewportHeight);
    return {
      top,
      bottom: top + height,
      height,
    };
  }

  return {
    top: 0,
    bottom: window.innerHeight,
    height: window.innerHeight,
  };
}

function visibleViewportOverlap(rect, viewportBounds = currentViewportBounds()) {
  if (!rect || viewportBounds.height <= 0) {
    return 0;
  }

  const top = Math.max(rect.top, viewportBounds.top);
  const bottom = Math.min(rect.bottom, viewportBounds.bottom);
  return Math.max(bottom - top, 0);
}

function currentMobileKeyboardReserve(viewportBounds = currentViewportBounds()) {
  if (!mobileKeysEl) {
    return 0;
  }

  const styles = window.getComputedStyle(mobileKeysEl);
  if (styles.display === "none" || styles.visibility === "hidden") {
    return 0;
  }

  const rect = mobileKeysEl.getBoundingClientRect();
  if (rect.height <= 0) {
    return 0;
  }

  if (styles.position === "fixed") {
    return visibleViewportOverlap(rect, viewportBounds);
  }

  return rect.height + readCssPixels(styles.marginTop);
}

function syncTerminalFloatingButtonRight() {
  document.documentElement.style.setProperty(
    "--terminal-floating-right-offset",
    "0px",
  );
}

function syncTerminalHostHeight() {
  if (!terminalHost) {
    return;
  }

  const rect = terminalHost.getBoundingClientRect();
  const viewportBounds = currentViewportBounds();
  let visibleTop = viewportBounds.top;
  if (
    typeof terminalControlBarEl !== "undefined" &&
    terminalControlBarEl instanceof HTMLElement
  ) {
    const controlStyles = window.getComputedStyle(terminalControlBarEl);
    if (controlStyles.position === "sticky" || controlStyles.position === "fixed") {
      const controlRect = terminalControlBarEl.getBoundingClientRect();
      if (
        controlRect.height > 0 &&
        controlRect.bottom > visibleTop &&
        controlRect.bottom < viewportBounds.bottom - 120
      ) {
        visibleTop = Math.ceil(controlRect.bottom);
      }
    }
  }
  const hostTop = Math.max(rect.top, visibleTop);
  const pageStyles = terminalPageEl ? window.getComputedStyle(terminalPageEl) : null;
  const panelStyles = terminalPanelEl ? window.getComputedStyle(terminalPanelEl) : null;
  const mobileKeyboardStyles = mobileKeysEl ? window.getComputedStyle(mobileKeysEl) : null;
  const mobileKeyboardReserve = currentMobileKeyboardReserve(viewportBounds);
  const mobileKeyboardFixed =
    mobileKeyboardStyles &&
    mobileKeyboardStyles.display !== "none" &&
    mobileKeyboardStyles.visibility !== "hidden" &&
    mobileKeyboardStyles.position === "fixed" &&
    mobileKeyboardReserve > 0;

  let reserve = mobileKeyboardReserve;
  if (mobileKeyboardFixed) {
    reserve += 2;
  } else {
    reserve += 8;
    if (pageStyles) {
      reserve += readCssPixels(pageStyles.marginBottom);
    }
    if (panelStyles) {
      reserve += readCssPixels(panelStyles.paddingBottom);
    }
  }

  document.documentElement.style.setProperty(
    "--terminal-mobile-keys-height",
    `${Math.ceil(mobileKeyboardReserve)}px`,
  );

  const availableHeight = Math.max(viewportBounds.bottom - hostTop - reserve, 0);
  // Keep a usable terminal viewport, but never collapse page scrolling to zero.
  // Runtime height otherwise equalled the remaining visible space on phones,
  // leaving users no way to scroll back to navigation or history. When the
  // mobile system keyboard is visible, adapt directly to the visible space
  // instead of enforcing the 60% viewport floor, which pushes terminal rows
  // out and leaves empty trailing rows in TUIs like CodeBuddy.
  const keyboardActive =
    (typeof terminalNativeKeyboardVisible === "function" && terminalNativeKeyboardVisible()) ||
    (Boolean(window.visualViewport) &&
      Number.isFinite(window.visualViewport.height) &&
      window.visualViewport.height > 0 &&
      window.visualViewport.height < window.innerHeight * 0.85);
  const minimumHeight = keyboardActive
    ? 0
    : Math.round(Math.max(140, window.innerHeight * 0.60));
  const heightScale = 1;
  const nextHeight = Math.max(
    Math.round(availableHeight * heightScale),
    minimumHeight,
    0,
  );
  if (terminalHost) {
    terminalHost.style.minHeight = keyboardActive ? "0px" : "";
  }
  const nextValue = `${nextHeight}px`;
  if (nextValue === lastTerminalHostHeight) {
    return;
  }

  document.documentElement.style.setProperty("--terminal-host-height", nextValue);
  lastTerminalHostHeight = nextValue;
}

function syncScrollTopButtonOffset() {
  syncTerminalFloatingButtonRight();

  const viewportBounds = currentViewportBounds();
  document.documentElement.style.setProperty(
    "--terminal-visible-viewport-top",
    `${Math.ceil(viewportBounds.top)}px`,
  );
  document.documentElement.style.setProperty(
    "--terminal-visible-viewport-height",
    `${Math.ceil(viewportBounds.height)}px`,
  );
  const terminalOutputTop = Math.max(
    terminalHost?.getBoundingClientRect().top ?? viewportBounds.top,
    viewportBounds.top,
  );
  document.documentElement.style.setProperty(
    "--terminal-output-visible-top",
    `${Math.ceil(terminalOutputTop)}px`,
  );

  let offset = 0;
  if (mobileKeysEl) {
    const styles = window.getComputedStyle(mobileKeysEl);
    if (styles.display !== "none" && styles.visibility !== "hidden") {
      const rect = mobileKeysEl.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom > viewportBounds.bottom - 24) {
        offset = Math.max(viewportBounds.bottom - Math.max(rect.top, viewportBounds.top) + 12, 0);
      }
    }
  }
  document.documentElement.style.setProperty("--terminal-scroll-top-offset", `${Math.ceil(offset)}px`);

  // FAB mode: no per-button stacking needed, all buttons live inside the FAB menu.
  // Set all stack-height vars to 0 so legacy CSS references resolve cleanly.
  document.documentElement.style.setProperty("--terminal-floating-toggle-stack-height", "0px");
  document.documentElement.style.setProperty("--terminal-input-history-stack-height", "0px");
  document.documentElement.style.setProperty("--terminal-scroll-bottom-stack-height", "0px");
  document.documentElement.style.setProperty("--terminal-scroll-terminal-top-stack-height", "0px");
  document.documentElement.style.setProperty("--terminal-scroll-terminal-stack-height", "0px");
}

function updateScrollTopButton() {
  if (!scrollPageTopButton) {
    return;
  }

  const scrollTop = window.scrollY || document.documentElement.scrollTop || 0;
  scrollPageTopButton.hidden = scrollTop < PAGE_SCROLL_TOP_THRESHOLD;
}

function scrollPageToTop() {
  const prefersReducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  window.scrollTo({
    top: 0,
    behavior: prefersReducedMotion ? "auto" : "smooth",
  });
}

function terminalViewportElement() {
  const viewport = term?.element?.querySelector(".xterm-viewport");
  return viewport instanceof HTMLElement ? viewport : null;
}

function terminalScrollMetrics() {
  const viewport = terminalViewportElement();
  if (!viewport) {
    return null;
  }

  const rowHeight = typeof terminalViewportRowHeight === "function"
    ? terminalViewportRowHeight()
    : 0;
  const buffer = term?.buffer?.active;
  const logicalScrollTop = buffer && rowHeight
    ? buffer.viewportY * rowHeight
    : null;
  const logicalMaxScroll = buffer && rowHeight
    ? buffer.baseY * rowHeight
    : null;
  const maxScroll = Number.isFinite(logicalMaxScroll)
    ? Math.max(logicalMaxScroll, 0)
    : Math.max(viewport.scrollHeight - viewport.clientHeight, 0);
  const scrollTop = Number.isFinite(logicalScrollTop)
    ? clampNumber(logicalScrollTop, 0, maxScroll)
    : Math.max(viewport.scrollTop, 0);
  const bottomTolerance = rowHeight > 0
    ? Math.min(8, Math.max(2, rowHeight * 0.4))
    : 6;
  return {
    viewport,
    maxScroll,
    scrollTop,
    atTop: scrollTop <= 6,
    atBottom: maxScroll <= 0 || maxScroll - scrollTop <= bottomTolerance,
  };
}

function syncTerminalScrollButtonState(button, hasScrollableContent, enabledTitle) {
  if (!button) {
    return false;
  }
  const nextDisabled = !hasScrollableContent;
  const nextAriaDisabled = hasScrollableContent ? "false" : "true";
  const nextTitle = hasScrollableContent ? enabledTitle : "终端内容暂时无需滚动";
  const layoutChanged = button.hidden || button.disabled !== nextDisabled;
  if (button.hidden !== false) {
    button.hidden = false;
  }
  if (button.disabled !== nextDisabled) {
    button.disabled = nextDisabled;
  }
  if (button.getAttribute?.("aria-disabled") !== nextAriaDisabled) {
    button.setAttribute?.("aria-disabled", nextAriaDisabled);
  }
  if (button.title !== nextTitle) {
    button.title = nextTitle;
  }
  return Boolean(layoutChanged);
}

function updateTerminalScrollBottomButton() {
  if (!scrollTerminalBottomButton && !scrollTerminalTopButton) {
    return;
  }

  const metrics = terminalScrollMetrics();
  const hasScrollableContent = Boolean(metrics && metrics.maxScroll > 0);
  const bottomChanged = syncTerminalScrollButtonState(
    scrollTerminalBottomButton,
    hasScrollableContent,
    "跳底部",
  );
  const topChanged = syncTerminalScrollButtonState(
    scrollTerminalTopButton,
    hasScrollableContent,
    "跳顶部",
  );

  if (bottomChanged || topChanged) {
    syncScrollTopButtonOffset();
  }
}

let terminalScrollbarPointerActive = false;
let terminalScrollbarPointerListenersInstalled = false;
const TERMINAL_MANUAL_SCROLL_GESTURE_WINDOW_MS = 450;
const TERMINAL_LIVE_OUTPUT_SPURIOUS_SCROLL_WINDOW_MS = 350;

function noteTerminalManualScrollGesture(context = activeTerminalContext) {
  if (context) {
    context.userScrollGestureAt = Date.now();
  }
}

function clearTerminalScrollbarPointerActive() {
  if (!terminalScrollbarPointerActive) {
    return;
  }
  terminalScrollbarPointerActive = false;
  noteTerminalManualScrollGesture(activeTerminalContext);
}

function ensureTerminalScrollbarPointerListeners() {
  if (terminalScrollbarPointerListenersInstalled || typeof window?.addEventListener !== "function") {
    return;
  }
  terminalScrollbarPointerListenersInstalled = true;
  window.addEventListener("pointerup", clearTerminalScrollbarPointerActive, true);
  window.addEventListener("mouseup", clearTerminalScrollbarPointerActive, true);
  window.addEventListener("pointercancel", clearTerminalScrollbarPointerActive, true);
  window.addEventListener("blur", clearTerminalScrollbarPointerActive);
}

ensureTerminalScrollbarPointerListeners();

function hasRecentTerminalManualScrollGesture(context = activeTerminalContext) {
  if (terminalScrollbarPointerActive) {
    return true;
  }
  const gestureAt = Number(context?.userScrollGestureAt || 0);
  return gestureAt > 0 && Date.now() - gestureAt <= TERMINAL_MANUAL_SCROLL_GESTURE_WINDOW_MS;
}

function guardTerminalFollowOutputFromSpuriousScroll(context = activeTerminalContext) {
  if (!context || context.disposed || context !== activeTerminalContext || context.followOutput === false) {
    return false;
  }
  if (hasRecentTerminalManualScrollGesture(context)) {
    return false;
  }
  const buffer = context.term?.buffer?.active;
  if (!buffer) {
    return false;
  }
  const isUserScrolling = Boolean(context.term?._core?._bufferService?.isUserScrolling);
  const rowGap = buffer.baseY - buffer.viewportY;
  const liveOutputRecent =
    Boolean(context.outputWriteInFlight) ||
    (Number(context.lastLiveOutputAt || 0) > 0 &&
      Date.now() - Number(context.lastLiveOutputAt) <= TERMINAL_LIVE_OUTPUT_SPURIOUS_SCROLL_WINDOW_MS);
  const spuriousDetach =
    (rowGap === 0 && isUserScrolling) ||
    (rowGap > 0 && (liveOutputRecent || rowGap <= 2));
  if (!spuriousDetach) {
    return false;
  }
  if (typeof suppressTerminalScrollSaveUntilNextFrame === "function") {
    suppressTerminalScrollSaveUntilNextFrame();
  }
  if (typeof scrollTerminalToBottom === "function") {
    scrollTerminalToBottom();
  } else {
    context.term.scrollToBottom?.();
  }
  return true;
}

function repairTerminalViewportScrollArea(event) {
  const viewport = terminalViewportElement();
  if (event?.currentTarget && event.currentTarget !== viewport) {
    return;
  }
  const manualGesture = hasRecentTerminalManualScrollGesture(activeTerminalContext);
  if (
    !manualGesture &&
    viewport &&
    typeof consumeProgrammaticTerminalViewportScrollEcho === "function" &&
    consumeProgrammaticTerminalViewportScrollEcho(viewport)
  ) {
    event?.stopImmediatePropagation?.();
    if (term?._core?.viewport?._ignoreNextScrollEvent) {
      term._core.viewport._ignoreNextScrollEvent = false;
    }
    if (activeTerminalContext?.followOutput !== false) {
      const buffer = term?.buffer?.active;
      const isUserScrolling = Boolean(term?._core?._bufferService?.isUserScrolling);
      if (buffer && (buffer.viewportY !== buffer.baseY || isUserScrolling)) {
        if (typeof suppressTerminalScrollSaveUntilNextFrame === "function") {
          suppressTerminalScrollSaveUntilNextFrame();
        }
        if (typeof scrollTerminalToBottom === "function") {
          scrollTerminalToBottom();
        } else {
          term.scrollToBottom?.();
        }
      }
    }
    return;
  }
  const metrics = terminalScrollMetrics();
  if (metrics && metrics.maxScroll > Math.max(
    metrics.viewport.scrollHeight - metrics.viewport.clientHeight, 0,
  ) + 1) {
    if (manualGesture) {
      // Live output can extend the buffer just before a user wheel/scrollbar
      // scroll event arrives. Grow _scrollArea without resetting scrollTop or
      // swallowing the user's scroll event.
      syncTerminalViewportDomToBuffer({ syncScrollTop: false });
      return;
    }
    // The browser clamps scrollTop when xterm's asynchronous scroll-area
    // refresh temporarily shrinks it. Repair the projection in capture phase
    // before xterm reads that clamp as a request to scroll its buffer upward.
    if (typeof suppressTerminalScrollSaveUntilNextFrame === "function") {
      suppressTerminalScrollSaveUntilNextFrame();
    }
    syncTerminalViewportDomToBuffer();
    event?.stopImmediatePropagation?.();
    if (term?._core?.viewport?._ignoreNextScrollEvent) {
      term._core.viewport._ignoreNextScrollEvent = false;
    }
  }
}

function handleTerminalViewportPointerIntent(event) {
  const viewport = terminalViewportElement();
  if (!viewport || (event?.currentTarget && event.currentTarget !== viewport)) {
    return;
  }
  if (event?.target === viewport) {
    ensureTerminalScrollbarPointerListeners();
    terminalScrollbarPointerActive = true;
    noteTerminalManualScrollGesture(activeTerminalContext);
    noteTerminalUserScrollIntent();
    terminalScrollSaveSuppressedUntil = 0;
    terminalScrollSaveSuppressionDepth = 0;
    if (typeof clearTerminalViewportPendingScrollIgnore === "function") {
      clearTerminalViewportPendingScrollIgnore();
    } else if (term?._core?.viewport?._ignoreNextScrollEvent) {
      term._core.viewport._ignoreNextScrollEvent = false;
    }
  }
}

function handleTerminalViewportScroll(event) {
  if (event?.currentTarget && event.currentTarget !== terminalViewportElement()) {
    return;
  }
  const guarded =
    (typeof guardTerminalBottomAfterSwitch === "function" &&
      guardTerminalBottomAfterSwitch(activeTerminalContext)) ||
    guardTerminalFollowOutputFromSpuriousScroll(activeTerminalContext);
  const manualGesture = hasRecentTerminalManualScrollGesture(activeTerminalContext);
  if (!guarded && !terminalBacklogReplayActive && manualGesture) {
    saveTerminalScrollPositionForSession(state.activeSessionId, { userIntent: true });
  } else if (!guarded && !terminalBacklogReplayActive && !terminalScrollSaveSuppressed()) {
    saveTerminalScrollPositionForSession(state.activeSessionId);
  }
  updateTerminalScrollBottomButton();
  syncTerminalSelectionHandles();
}

function noteTerminalUserScrollIntent({ manualScroll = true } = {}) {
  if (!activeTerminalContext) {
    return;
  }
  activeTerminalContext.scrollIntentRevision = (activeTerminalContext.scrollIntentRevision || 0) + 1;
  if (manualScroll) {
    noteTerminalManualScrollGesture(activeTerminalContext);
  }
  terminalScrollLayoutRestoreToken += 1;
  cancelTerminalBottomAnchor();
}

function saveTerminalScrollPositionForSession(
  sessionId,
  { userIntent = false, switchingSession = false } = {},
) {
  if (!sessionId || sessionId !== state.activeSessionId || activeTerminalContext?.sessionId !== sessionId) {
    return;
  }

  const metrics = terminalScrollMetrics();
  if (!metrics) {
    return;
  }

  const context = terminalSessionCache?.get(sessionId);
  const session = state.sessions?.find((item) => item.id === sessionId);
  const saved = terminalScrollPositions.get(sessionId);
  // Layout and an unfinished write can temporarily move the viewport away
  // from the bottom. A dropdown switch must save the intent, not that frame.
  const preserveIntent = (!userIntent && context && (
    terminalScrollSaveSuppressed() || context.outputWriteInFlight || context.backlogReplayActive
  )) || (switchingSession && context?.followOutput !== false);
  const atBottom = preserveIntent ? context.followOutput !== false : metrics.atBottom;
  const preserveReadingPosition = preserveIntent && saved?.atBottom === false &&
    saved.scrollIntentRevision === context.scrollIntentRevision;
  terminalScrollPositions.set(sessionId, {
    scrollTop: atBottom ? metrics.maxScroll : preserveReadingPosition ? saved.scrollTop : metrics.scrollTop,
    maxScroll: metrics.maxScroll,
    atBottom,
    scrollIntentRevision: context?.scrollIntentRevision,
    savedOutputSeq: context ? Number(context.lastOutputSeq || 0) : 0,
    savedSeqFraming: Boolean(context?.seqFramingActive),
    savedBufferLength: context?.term?.buffer?.active?.length || 0,
    savedLastOutputAt: Number(session?.last_output_at ?? session?.lastOutputAt ?? 0),
    savedAt: Date.now(),
  });
  if (context) {
    context.followOutput = atBottom;
  }
}

function captureTerminalScrollSnapshotForSession(sessionId) {
  if (
    !sessionId || terminalBacklogReplayActive ||
    activeTerminalContext?.sessionId !== sessionId
  ) {
    return null;
  }

  const metrics = terminalScrollMetrics();
  if (!metrics) {
    return null;
  }

  // A recreated/evicted xterm is still empty before replay starts. Layout
  // callbacks captured now may run after replay and must not restore row 0
  // over the reading position saved from the previous instance.
  const saved = activeTerminalContext?.hasLoadedOutput === false
    ? terminalScrollPositions.get(sessionId)
    : null;
  const following = activeTerminalContext?.followOutput;
  return {
    sessionId,
    scrollTop: saved?.scrollTop ?? metrics.scrollTop,
    atBottom: saved?.atBottom ?? (following !== undefined ? following : metrics.atBottom),
    scrollIntentRevision: activeTerminalContext?.scrollIntentRevision,
  };
}

function sessionHasUnreadOrNewOutput(session, saved = null) {
  if (!session) {
    return false;
  }
  const activityState = String(session.activity_state || session.activityState || "").trim();
  if (
    activityState === "completed" ||
    activityState === "compacted" ||
    activityState === "recent_output"
  ) {
    return true;
  }
  const lastOutputAt = Number(session.last_output_at ?? session.lastOutputAt ?? 0);
  const savedLastOutputAt = Number(saved?.savedLastOutputAt || 0);
  if (lastOutputAt > 0 && savedLastOutputAt > 0 && lastOutputAt > savedLastOutputAt) {
    return true;
  }
  return Boolean(session.has_unread_output);
}

function restoreTerminalScrollPositionForSession(sessionId, { defaultToBottom = false } = {}) {
  const metrics = terminalScrollMetrics();
  if (!metrics) {
    return;
  }

  const context = terminalSessionCache?.get(sessionId);
  const session = state.sessions?.find((item) => item.id === sessionId);
  const saved = sessionId ? terminalScrollPositions.get(sessionId) : null;
  if (!saved) {
    if (defaultToBottom) {
      if (context) {
        context.followOutput = true;
      }
      scrollTerminalToBottom();
    } else {
      updateTerminalScrollBottomButton();
    }
    return;
  }

  // 严格区分前台手动阅读与后台/切换：
  // 如果当前是前台活动终端且用户此前明确在前台手动翻阅历史（context.followOutput === false），
  // 则前台的断线重连、回放或排版更新必须尊重用户的阅读意图，不得把前台视口拽回底部。
  // 但如果该终端在离开期间产生了未读/新输出（activity_state 或 last_output_at 推进），则说明这是切回有新进展的终端，应当更新到底部。
  const hasUnread = sessionHasUnreadOrNewOutput(session, saved);
  const savedSeq = Number(saved.savedOutputSeq || 0);
  const currentSeq = Number(context?.lastOutputSeq || 0);
  const hasSeqBaseline = savedSeq > 0 || Boolean(saved.savedSeqFraming || context?.seqFramingActive);
  const outputAdvanced = Boolean(
    context &&
    hasSeqBaseline &&
    currentSeq > savedSeq
  );
  const isForegroundManualReading = !hasUnread && !outputAdvanced &&
    context === activeTerminalContext && context?.followOutput === false && saved.atBottom === false;
  if (isForegroundManualReading) {
    scrollTerminalToDomScrollTop(saved.scrollTop, metrics.maxScroll);
    updateTerminalScrollBottomButton();
    return;
  }

  const checkNewOutput = arguments[1]?.checkNewOutput !== false;
  const hasNewOutput = checkNewOutput && (hasUnread || outputAdvanced);

  if (hasNewOutput || saved.atBottom || context?.followOutput === true) {
    if (context) {
      context.followOutput = true;
    }
    terminalScrollPositions.set(sessionId, {
      scrollTop: metrics.maxScroll,
      maxScroll: metrics.maxScroll,
      atBottom: true,
      scrollIntentRevision: context?.scrollIntentRevision,
      savedOutputSeq: context ? Number(context.lastOutputSeq || 0) : 0,
      savedSeqFraming: Boolean(context?.seqFramingActive),
      savedBufferLength: context?.term?.buffer?.active?.length || 0,
      savedLastOutputAt: Number(session?.last_output_at ?? session?.lastOutputAt ?? 0),
      savedAt: Date.now(),
    });
    scrollTerminalToBottom();
    return;
  }

  scrollTerminalToDomScrollTop(saved.scrollTop, metrics.maxScroll);
  updateTerminalScrollBottomButton();
}

function suppressTerminalScrollSaveUntilNextFrame() {
  terminalScrollSaveSuppressionDepth += 1;
  const release = () => {
    terminalScrollSaveSuppressionDepth = Math.max(terminalScrollSaveSuppressionDepth - 1, 0);
  };
  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(release);
  } else {
    window.setTimeout(release, 0);
  }
}

function terminalScrollSaveSuppressed() {
  return terminalScrollSaveSuppressionDepth > 0 || Date.now() < terminalScrollSaveSuppressedUntil;
}

function suppressTerminalScrollSaveForLayout(ms = TERMINAL_LAYOUT_SCROLL_SUPPRESSION_MS) {
  const until = Date.now() + Math.max(Number(ms) || 0, 0);
  terminalScrollSaveSuppressedUntil = Math.max(terminalScrollSaveSuppressedUntil, until);
  if (terminalScrollSaveSuppressionTimer !== null) {
    window.clearTimeout(terminalScrollSaveSuppressionTimer);
  }
  terminalScrollSaveSuppressionTimer = window.setTimeout(() => {
    terminalScrollSaveSuppressionTimer = null;
    if (Date.now() >= terminalScrollSaveSuppressedUntil) {
      terminalScrollSaveSuppressedUntil = 0;
    }
  }, Math.max(terminalScrollSaveSuppressedUntil - Date.now(), 0) + 16);
}

function restoreTerminalScrollSnapshot(snapshot) {
  if (!snapshot || snapshot.sessionId !== state.activeSessionId || terminalBacklogReplayActive) {
    return;
  }
  // A snapshot taken before the first user scroll has no revision. Treat it as
  // revision 0 so a wheel/touch that arrives during page-resume or resize
  // layout settling still invalidates the stale snapshot instead of being
  // snapped back to the captured bottom position.
  if (
    (snapshot.scrollIntentRevision ?? 0) !==
    (activeTerminalContext?.scrollIntentRevision ?? 0)
  ) {
    return;
  }

  const metrics = terminalScrollMetrics();
  if (!metrics) {
    return;
  }

  suppressTerminalScrollSaveUntilNextFrame();
  if (snapshot.atBottom) {
    scrollTerminalToBottom();
  } else {
    scrollTerminalToDomScrollTop(snapshot.scrollTop, metrics.maxScroll);
    updateTerminalScrollBottomButton();
  }
  saveTerminalScrollPositionForSession(snapshot.sessionId);
}

function scheduleTerminalScrollSnapshotRestore(snapshot) {
  if (!snapshot) {
    return;
  }

  const token = ++terminalScrollLayoutRestoreToken;
  const restore = () => {
    if (token !== terminalScrollLayoutRestoreToken) {
      return;
    }
    restoreTerminalScrollSnapshot(snapshot);
  };

  if (typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(restore);
  } else {
    window.setTimeout(restore, 0);
  }
}

function preserveTerminalScrollDuringLayout(layoutCallback) {
  const snapshot = captureTerminalScrollSnapshotForSession(state.activeSessionId);
  suppressTerminalScrollSaveUntilNextFrame();
  suppressTerminalScrollSaveForLayout();
  try {
    layoutCallback();
  } finally {
    restoreTerminalScrollSnapshot(snapshot);
    scheduleTerminalScrollSnapshotRestore(snapshot);
  }
}

function scrollTerminalToBottom() {
  const metrics = terminalScrollMetrics();
  if (!metrics?.atBottom) {
    if (typeof term.scrollToBottom === "function") {
      term.scrollToBottom();
    } else if (metrics) {
      metrics.viewport.scrollTop = metrics.maxScroll;
    }
  } else if (term?._core?._bufferService?.isUserScrolling && typeof term.scrollToBottom === "function") {
    term.scrollToBottom();
  }

  scheduleTerminalViewportDomSync();
  updateTerminalScrollBottomButton();
}

function jumpTerminalToBottom() {
  const context = typeof activeTerminalContext !== "undefined" ? activeTerminalContext : null;
  if (context) {
    context.userScrollGestureAt = 0;
    context.followOutput = true;
  }
  terminalScrollbarPointerActive = false;
  if (typeof clearTerminalViewportPendingScrollIgnore === "function") {
    clearTerminalViewportPendingScrollIgnore();
  }
  noteTerminalUserScrollIntent({ manualScroll: false });
  suppressTerminalScrollSaveUntilNextFrame();
  if (typeof term?.scrollToBottom === "function") {
    term.scrollToBottom();
  } else {
    const viewport = terminalViewportElement();
    if (viewport) {
      viewport.scrollTop = Math.max(viewport.scrollHeight - viewport.clientHeight, 0);
    }
  }
  scheduleTerminalViewportDomSync();
  const refresh = () => {
    if (term && typeof term.refresh === "function") {
      term.refresh(0, Math.max((Number(term.rows) || 1) - 1, 0));
    }
  };
  refresh();
  if (typeof window?.requestAnimationFrame === "function") {
    window.requestAnimationFrame(refresh);
  }
  updateTerminalScrollBottomButton();
  saveTerminalScrollPositionForSession(state.activeSessionId, { userIntent: true });
  if (typeof restorePageScrollSnapshotForLayout === "function") {
    restorePageScrollSnapshotForLayout({ atBottom: true });
  }
}

let terminalPasteVisibilityFrame = null;
let terminalPasteVisibilityTimers = [];
let terminalUserInputVisibilityFrame = null;
let terminalUserInputVisibilityTimers = [];

function cancelTerminalPasteVisibilityTimers() {
  if (terminalPasteVisibilityFrame !== null && typeof window?.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(terminalPasteVisibilityFrame);
  }
  terminalPasteVisibilityFrame = null;
  while (terminalPasteVisibilityTimers.length > 0) {
    const timerId = terminalPasteVisibilityTimers.pop();
    window?.clearTimeout?.(timerId);
  }
}

function cancelTerminalUserInputVisibilityTimers() {
  if (terminalUserInputVisibilityFrame !== null && typeof window?.cancelAnimationFrame === "function") {
    window.cancelAnimationFrame(terminalUserInputVisibilityFrame);
  }
  terminalUserInputVisibilityFrame = null;
  while (terminalUserInputVisibilityTimers.length > 0) {
    const timerId = terminalUserInputVisibilityTimers.pop();
    window?.clearTimeout?.(timerId);
  }
}

function refreshTerminalInputVisibilityAfterPaste() {
  const sessionId = state.activeSessionId;
  if (!sessionId) {
    return;
  }
  noteTerminalUserScrollIntent({ manualScroll: false });
  const context = activeTerminalContext;
  if (context) context.followOutput = true;
  const scrollIntentRevision = context?.scrollIntentRevision;
  const startedAt = Date.now();
  const followUpDelays = [80, 180, 360, 720, 1200, 1800];
  cancelTerminalPasteVisibilityTimers();

  const refresh = () => {
    if (
      sessionId !== state.activeSessionId || context !== activeTerminalContext ||
      scrollIntentRevision !== context?.scrollIntentRevision
    ) {
      return;
    }
    scheduleTerminalRenderRefresh();
    suppressTerminalScrollSaveUntilNextFrame();
    scrollTerminalToBottom();
    saveTerminalScrollPositionForSession(sessionId);
    syncTerminalCursorCorrection();
  };

  refresh();
  if (typeof window?.requestAnimationFrame === "function") {
    terminalPasteVisibilityFrame = window.requestAnimationFrame(() => {
      terminalPasteVisibilityFrame = null;
      refresh();
    });
  }
  followUpDelays.forEach((delay) => {
    const timerId = window.setTimeout(() => {
      if (Date.now() - startedAt <= delay + 250) {
        refresh();
      }
    }, delay);
    terminalPasteVisibilityTimers.push(timerId);
  });
}

function terminalContextSettledAtBottom(context) {
  const buffer = context?.term?.buffer?.active;
  const isUserScrolling = Boolean(context?.term?._core?._bufferService?.isUserScrolling);
  return Boolean(
    context &&
    context.followOutput !== false &&
    buffer &&
    buffer.viewportY >= buffer.baseY &&
    !isUserScrolling
  );
}

function refreshTerminalInputVisibilityAfterUserInput() {
  const sessionId = state.activeSessionId;
  if (!sessionId) {
    return;
  }
  noteTerminalUserScrollIntent({ manualScroll: false });
  const context = activeTerminalContext;
  if (context) context.followOutput = true;
  const scrollIntentRevision = context?.scrollIntentRevision;
  cancelTerminalUserInputVisibilityTimers();

  const startedAt = Date.now();
  const followUpDelays = [60, 140, 280, 560];
  const isTouchInput = typeof hasPrimaryTouchInput === "function" && hasPrimaryTouchInput();

  const refresh = () => {
    if (
      sessionId !== state.activeSessionId || context !== activeTerminalContext ||
      scrollIntentRevision !== context?.scrollIntentRevision
    ) {
      return;
    }
    scheduleTerminalRenderRefresh();
    suppressTerminalScrollSaveUntilNextFrame();
    scrollTerminalToBottom();
    saveTerminalScrollPositionForSession(sessionId);
    syncTerminalCursorCorrection();
  };

  if (terminalContextSettledAtBottom(context)) {
    if (isTouchInput && typeof window?.setTimeout === "function") {
      const timerId = window.setTimeout(() => {
        if (
          sessionId !== state.activeSessionId ||
          context !== activeTerminalContext ||
          scrollIntentRevision !== context?.scrollIntentRevision ||
          terminalContextSettledAtBottom(context)
        ) {
          return;
        }
        refresh();
      }, 140);
      terminalUserInputVisibilityTimers.push(timerId);
    }
    return;
  }

  refresh();
  if (typeof window?.requestAnimationFrame === "function") {
    terminalUserInputVisibilityFrame = window.requestAnimationFrame(() => {
      terminalUserInputVisibilityFrame = null;
      if (
        sessionId !== state.activeSessionId ||
        context !== activeTerminalContext ||
        scrollIntentRevision !== context?.scrollIntentRevision
      ) {
        return;
      }
      if (!isTouchInput && terminalContextSettledAtBottom(context)) {
        return;
      }
      refresh();
    });
  }
  followUpDelays.forEach((delay) => {
    const timerId = window.setTimeout(() => {
      if (Date.now() - startedAt <= delay + 160) {
        if (!isTouchInput && terminalContextSettledAtBottom(context)) {
          return;
        }
        refresh();
      }
    }, delay);
    terminalUserInputVisibilityTimers.push(timerId);
  });
}

// ===== FAB menu toggle =====
let terminalFabInitialized = false;
function initTerminalFab() {
  if (terminalFabInitialized) return;
  const fabToggle = document.getElementById("terminal-fab-toggle");
  const fabMenu = document.getElementById("terminal-fab-menu");
  const fabTopMenu = document.getElementById("terminal-fab-top-menu");
  const fab = document.getElementById("terminal-fab");
  if (!fabToggle || !fabMenu || !fabTopMenu || !fab) return;
  const fabMenus = [fabTopMenu, fabMenu];
  terminalFabInitialized = true;

  // Backdrop element for closing on outside tap
  const backdrop = document.createElement("div");
  backdrop.className = "terminal-fab-backdrop";
  backdrop.setAttribute("aria-hidden", "true");
  fab.parentElement.insertBefore(backdrop, fab);

  let expanded = false;
  // When true the blocking backdrop is permanently disabled: the FAB menu
  // can toggle open/closed while the rest of the UI stays fully interactive
  // on every cycle, not just the initial auto-expand. Set by the
  // "auto-expand FAB" setting.
  let backdropDisabled = false;

  function setExpanded(value, { auto = false } = {}) {
    expanded = value;
    fabToggle.setAttribute("aria-expanded", String(expanded));
    fabMenus.forEach((menu) => {
      menu.hidden = !expanded;
    });
    // Show the click-to-close backdrop only when it is not permanently
    // disabled by the auto-expand setting.
    backdrop.classList.toggle("is-visible", expanded && !backdropDisabled);
  }

 fabToggle.addEventListener("click", (e) => {
   e.stopPropagation();
    // When the backdrop is disabled (auto-expand on), never collapse the FAB
    // on toggle click: keep the menu always open. Otherwise behave as a
    // normal expand/collapse toggle.
    if (!backdropDisabled) {
      setExpanded(!expanded, { auto: false });
    }
 });

  backdrop.addEventListener("click", () => setExpanded(false));

 // Close menu when any menu item is clicked (scroll/history actions are transient)
 fabMenus.forEach((menu) => {
   menu.addEventListener("click", (e) => {
     const item = e.target.closest(".terminal-fab-item");
      // In auto-expand mode the FAB stays pinned open; never collapse it.
      if (backdropDisabled) return;
     if (item && item.id !== "terminal-soft-keyboard-toggle") {
       // Soft keyboard toggle is a toggle state, keep menu open
       setExpanded(false);
     }
   });
 });

 // Close on Escape
 document.addEventListener("keydown", (e) => {
    // In auto-expand mode the FAB stays pinned open.
    if (backdropDisabled) return;
   if (e.key === "Escape" && expanded) {
     setExpanded(false);
     fabToggle.focus();
   }
 });

  // Close on page navigation / session switch
  window.addEventListener("pagehide", () => setExpanded(false));

  // Expose for applyTerminalFabAutoExpand
  window.__terminalFabSetExpanded = setExpanded;
  // Expose a setter so the auto-expand setting can permanently disable the
  // blocking backdrop (keeping the UI interactive) across all toggles.
  window.__terminalFabSetBackdropDisabled = (disabled) => {
    backdropDisabled = Boolean(disabled);
    backdrop.classList.toggle("is-visible", expanded && !backdropDisabled);
  };
}

function applyTerminalFabAutoExpand(enabled) {
  state.terminalFabAutoExpand = enabled !== false;
  // Permanently disable the backdrop while the setting is on so the UI
  // stays interactive on every expand/collapse, not only the first one.
  if (typeof window.__terminalFabSetBackdropDisabled === "function") {
    window.__terminalFabSetBackdropDisabled(Boolean(enabled));
  }
  if (state.terminalFabAutoExpand && typeof window.__terminalFabSetExpanded === "function") {
    // Auto-expand: keep menu open without the blocking backdrop.
    window.__terminalFabSetExpanded(true, { auto: true });
  }
}

// Initialize on DOMContentLoaded or immediately if already loaded
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initTerminalFab);
} else {
  initTerminalFab();
}
