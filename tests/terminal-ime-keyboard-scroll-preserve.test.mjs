import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const terminalJsSource = readFileSync(new URL("../static/terminal.js", import.meta.url), "utf8");
const navLayoutSource = readFileSync(new URL("../static/terminal-navigation-layout.js", import.meta.url), "utf8");
const outputScrollSource = readFileSync(new URL("../static/terminal-output-scroll.js", import.meta.url), "utf8");
const shellSettingsSource = readFileSync(new URL("../static/terminal-shell-settings.js", import.meta.url), "utf8");
const focusSelectionSource = readFileSync(new URL("../static/terminal-focus-selection.js", import.meta.url), "utf8");

function extractFunction(source, signatureStart) {
  const start = source.indexOf(signatureStart);
  assert.ok(start >= 0, `expected to find ${signatureStart}`);
  let parenDepth = 0;
  let braceStart = -1;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === "(") parenDepth += 1;
    else if (source[i] === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (source[i] === "{" && parenDepth === 0) {
      braceStart = i;
      break;
    }
  }
  assert.ok(braceStart >= 0, `expected body for ${signatureStart}`);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  throw new Error(`unterminated function ${signatureStart}`);
}

function createImeScrollHarness({ initialViewportY = 200, baseY = 200, jumpOnHelperFocus = true } = {}) {
  let fakeNow = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const rafQueue = [];
  const focusCalls = [];
  const windowScrollTos = [];
  let pageScrollY = 240;
  const rowHeight = 20;

  class FakeElement {
    constructor(tagName = "div", classNames = []) {
      this.tagName = tagName;
      this.className = classNames.join(" ");
      this.listeners = new Map();
      this.attributes = new Map();
      this.style = {};
      this.dataset = {};
      this.hidden = false;
      this.offsetHeight = 400;
      this.clientHeight = 400;
      this.scrollHeight = 4400;
      this._scrollTop = initialViewportY * rowHeight;
      this.classList = {
        contains: (name) => this.className.split(/\s+/).includes(name),
        toggle: () => {},
        add: () => {},
        remove: () => {},
      };
    }
    get scrollTop() {
      return this._scrollTop;
    }
    set scrollTop(value) {
      this._scrollTop = Number(value) || 0;
      buffer.viewportY = Math.min(Math.max(Math.round(this._scrollTop / rowHeight), 0), buffer.baseY);
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      this.listeners.set(type, list.filter((item) => item !== fn));
    }
    dispatch(type, extra = {}) {
      const event = { type, target: this, currentTarget: this, ...extra };
      for (const fn of this.listeners.get(type) || []) {
        fn(event);
      }
    }
    setAttribute(name, value) {
      this.attributes.set(name, String(value));
    }
    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }
    hasAttribute(name) {
      return this.attributes.has(name);
    }
    removeAttribute(name) {
      this.attributes.delete(name);
    }
    contains(node) {
      return node === this;
    }
    closest() {
      return null;
    }
    getBoundingClientRect() {
      return { top: 60, bottom: 460, height: 400, width: 380 };
    }
    querySelector(selector) {
      if (selector === ".xterm-viewport") return viewportEl;
      if (selector === ".xterm-helper-textarea") return helperEl;
      return null;
    }
    querySelectorAll() {
      return [];
    }
    focus() {}
    blur() {
      if (documentObj.activeElement === this) {
        documentObj.activeElement = null;
        this.dispatch("blur");
      }
    }
  }

  class FakeHTMLElement extends FakeElement {}

  class FakeTextArea extends FakeHTMLElement {
    constructor() {
      super("textarea", ["xterm-helper-textarea"]);
    }
  }

  const buffer = {
    type: "normal",
    baseY,
    viewportY: initialViewportY,
    length: baseY + 20,
    cursorY: 19,
  };
  const viewportEl = new FakeHTMLElement("div", ["xterm-viewport"]);
  const helperEl = new FakeTextArea();
  const hostEl = new FakeHTMLElement("div", ["terminal-host"]);
  const scrollingEl = { scrollHeight: 800, scrollTop: pageScrollY };
  const documentObj = {
    activeElement: null,
    visibilityState: "visible",
    scrollingElement: scrollingEl,
    documentElement: {
      scrollTop: pageScrollY,
      style: { setProperty() {} },
    },
    body: new FakeHTMLElement("body"),
    addEventListener() {},
    getElementById: () => null,
    createElement: () => new FakeHTMLElement("textarea"),
    getSelection: () => null,
  };

  const nativeFocus = function (...args) {
    focusCalls.push({ target: this, args });
    documentObj.activeElement = this;
    if (this === helperEl && jumpOnHelperFocus) {
      // Simulate Android WebView jumping .xterm-viewport and page upward on IME focus
      viewportEl.scrollTop = 0;
      pageScrollY = 0;
      scrollingEl.scrollTop = 0;
      documentObj.documentElement.scrollTop = 0;
      viewportEl.dispatch("scroll");
    }
  };
  FakeHTMLElement.prototype.focus = nativeFocus;

  const term = {
    element: hostEl,
    textarea: helperEl,
    cols: 80,
    rows: 20,
    options: {},
    buffer: { active: buffer },
    _core: {
      _bufferService: { isUserScrolling: false },
      _renderService: { dimensions: { actualCellHeight: rowHeight, actualCellWidth: 9, canvasHeight: 400 } },
      viewport: {
        _currentRowHeight: rowHeight,
        _scrollArea: new FakeHTMLElement("div", ["xterm-scroll-area"]),
        syncScrollArea() {},
      },
    },
    focus() {
      helperEl.focus();
    },
    scrollToBottom() {
      buffer.viewportY = buffer.baseY;
      this._core._bufferService.isUserScrolling = false;
      viewportEl._scrollTop = buffer.baseY * rowHeight;
    },
    scrollToLine(line) {
      buffer.viewportY = Math.min(Math.max(Math.round(line), 0), buffer.baseY);
      viewportEl._scrollTop = buffer.viewportY * rowHeight;
    },
    scrollLines(delta) {
      buffer.viewportY = Math.min(Math.max(buffer.viewportY + delta, 0), buffer.baseY);
      viewportEl._scrollTop = buffer.viewportY * rowHeight;
    },
  };

  const visualViewport = {
    width: 390,
    height: 800,
    offsetTop: 0,
  };

  const windowObj = {
    innerWidth: 390,
    innerHeight: 800,
    get scrollY() {
      return pageScrollY;
    },
    visualViewport,
    screen: { height: 844 },
    getComputedStyle: () => ({
      display: "block",
      visibility: "visible",
      position: "fixed",
      marginBottom: "0px",
      paddingBottom: "0px",
      marginTop: "0px",
    }),
    scrollTo(opts) {
      windowScrollTos.push(opts);
      pageScrollY = Number(opts?.top) || 0;
      scrollingEl.scrollTop = pageScrollY;
      documentObj.documentElement.scrollTop = pageScrollY;
    },
    scrollBy(opts) {
      pageScrollY += Number(opts?.top) || 0;
      scrollingEl.scrollTop = pageScrollY;
      documentObj.documentElement.scrollTop = pageScrollY;
    },
    setTimeout(fn, delay = 0) {
      const id = nextTimerId++;
      timers.set(id, { id, fn, runAt: fakeNow + Math.max(0, Number(delay) || 0) });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    requestAnimationFrame(fn) {
      const id = nextTimerId++;
      rafQueue.push({ id, fn });
      return id;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex((item) => item.id === id);
      if (idx >= 0) rafQueue.splice(idx, 1);
    },
  };

  const FakeDate = class extends Date {
    static now() {
      return fakeNow;
    }
  };

  const activeContext = {
    sessionId: "s_android_ime",
    term,
    retainedTerm: null,
    followOutput: initialViewportY >= baseY,
    scrollIntentRevision: 1,
    lastOutputSeq: 10,
    seqFramingActive: true,
    hasLoadedOutput: true,
    outputWriteInFlight: false,
    backlogReplayActive: false,
    disposed: false,
    switchBottomGuard: null,
  };

  const sandbox = vm.createContext({
    Date: FakeDate,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Map,
    Set,
    WeakSet,
    WeakMap,
    Promise,
    Error,
    Node: FakeHTMLElement,
    Element: FakeHTMLElement,
    HTMLElement: FakeHTMLElement,
    HTMLTextAreaElement: FakeTextArea,
    HTMLInputElement: class extends FakeHTMLElement {},
    HTMLDialogElement: class extends FakeHTMLElement {},
    ResizeObserver: undefined,
    document: documentObj,
    window: windowObj,
    term,
    terminalHost: hostEl,
    terminalPageEl: null,
    terminalPanelEl: null,
    terminalPageNavEl: null,
    mobileKeysEl: null,
    pageScrollRailEl: null,
    pageScrollThumbEl: null,
    scrollPageTopButton: null,
    scrollTerminalBottomButton: null,
    scrollTerminalTopButton: null,
    terminalSystemKeyboardCheckboxEl: null,
    terminalImeToggleButton: null,
    terminalPasteDialogEl: null,
    terminalAgentsDocDialogEl: null,
    terminalInputHistoryDialogEl: null,
    terminalQuotaDialogEl: null,
    terminalCommandCollectionsMenuEl: null,
    terminalTouchCopyCheckboxEl: null,
    terminalSelectionStartHandle: null,
    terminalSelectionEndHandle: null,
    terminalSelectionOverlayEl: null,
    lastTerminalHostHeight: "",
    terminalViewportScrollEl: null,
    terminalBacklogReplayActive: false,
    terminalScrollSaveSuppressionDepth: 0,
    terminalScrollSaveSuppressedUntil: 0,
    terminalScrollSaveSuppressionTimer: null,
    terminalScrollLayoutRestoreToken: 0,
    pageScrollLayoutRestoreToken: 0,
    terminalSizeSettleToken: 0,
    terminalSizeSettleTimer: null,
    terminalViewportLastWidth: 390,
    terminalViewportLastHeight: 800,
    activeSessionPageScrollRestore: null,
    sessionPageScrollRestoreToken: 0,
    sessionPageScrollProgrammaticUntil: 0,
    connectionToken: 1,
    TERMINAL_LAYOUT_SCROLL_SUPPRESSION_MS: 260,
    TERMINAL_VIEWPORT_RESIZE_DEBOUNCE_MS: 240,
    TERMINAL_PAGE_SCROLL_BOTTOM_TOLERANCE_PX: 8,
    TERMINAL_SESSION_PAGE_SCROLL_RESTORE_MS: 1200,
    TERMINAL_SIZE_SETTLE_FRAMES: 3,
    TERMINAL_SIZE_SETTLE_INTERVAL_MS: 100,
    terminalSystemImeEnabled: true,
    terminalSystemImeSuppressedUntil: 0,
    terminalTouchSelectionDisabled: false,
    terminalTouchSelectionCandidate: null,
    terminalTouchSelection: null,
    terminalSelectionHandleDrag: null,
    terminalImePolicy: require("../static/terminal-ime-policy.js"),
    terminalTouchSelectionPolicy: require("../static/terminal-touch-selection-policy.js"),
    terminalSelectionGeometry: require("../static/terminal-selection-geometry.js"),
    state: {
      activeSessionId: "s_android_ime",
      sessions: [{ id: "s_android_ime", last_output_at: 100 }],
      terminalTouchSelectionLongPressMs: 2000,
    },
    activeTerminalContext: activeContext,
    terminalSessionCache: new Map([["s_android_ime", activeContext]]),
    terminalScrollPositions: new Map([[
      "s_android_ime",
      {
        scrollTop: initialViewportY * rowHeight,
        maxScroll: baseY * rowHeight,
        atBottom: initialViewportY >= baseY,
        scrollIntentRevision: 1,
        savedOutputSeq: 10,
        savedSeqFraming: true,
        savedBufferLength: baseY + 20,
        savedLastOutputAt: 100,
        savedAt: fakeNow,
      },
    ]]),
    terminalSoftKeyboardVisible: () => false,
    hasPrimaryTouchInput: () => true,
    scheduleTerminalViewportDomSync() {
      sandbox.syncTerminalViewportDomToBuffer?.();
    },
    scheduleTerminalRenderRefresh() {},
    syncTerminalCursorCorrection() {},
    installTerminalCursorCorrectionImeAnchor() {},
    syncTerminalSoftKeyboardCursor() {},
    clearTerminalSingleTapTimer() {},
    clearTerminalLastTouchTap() {},
    syncTerminalSelectionHandles() {},
    cancelTerminalBottomAnchor() {},
    fitTerminal({ force = false } = {}) {
      sandbox.preserveTerminalScrollDuringLayout(() => {
        sandbox.syncTerminalHostHeight();
        // Simulated resize also temporarily resets scrollTop on Android WebView
        if (jumpOnHelperFocus) {
          viewportEl.scrollTop = 0;
          viewportEl.dispatch("scroll");
        }
      });
    },
    scheduleTerminalSizeSettle() {},
    syncTerminalViewportScrollBeforeWheel() {},
    syncTerminalKeyboardCheckboxes() {},
    updateStatus() {},
  });

  // Load real modules into VM context
  vm.runInContext(
    `${extractFunction(shellSettingsSource, "function guardTerminalBottomAfterSwitch(")}\n` +
      `${navLayoutSource}\n` +
      `${outputScrollSource}\n` +
      `${focusSelectionSource}\n` +
      `let terminalViewportResizeTimer = null;\n` +
      `let terminalViewportResizeFrame = null;\n` +
      `let terminalViewportResizePageSnapshot = null;\n` +
      `let terminalViewportResizeTerminalSnapshot = null;\n` +
      `${extractFunction(terminalJsSource, "function applyTerminalViewportResizeLayout(")}\n` +
      `let lastObservedViewportWidth = null;\n` +
      `let lastObservedViewportHeight = null;\n` +
      `${extractFunction(terminalJsSource, "function handleTerminalViewportResize(")}`,
    sandbox,
  );

  sandbox.installTerminalProgrammaticFocusGate();
  sandbox.bindTerminalViewportScroll();
  // Initialize baseline viewport size as terminal.js does on load and flush initial settle
  sandbox.handleTerminalViewportResize();
  advanceTime(300);
  timers.clear();
  rafQueue.length = 0;

  function flushFrames() {
    while (rafQueue.length > 0) {
      const batch = rafQueue.splice(0, rafQueue.length);
      for (const item of batch) {
        item.fn(fakeNow);
      }
    }
  }

  function advanceTime(ms) {
    const target = fakeNow + ms;
    while (true) {
      flushFrames();
      let next = null;
      for (const entry of timers.values()) {
        if (entry.runAt <= target && (!next || entry.runAt < next.runAt)) {
          next = entry;
        }
      }
      if (!next) {
        break;
      }
      timers.delete(next.id);
      fakeNow = next.runAt;
      next.fn();
    }
    fakeNow = target;
    flushFrames();
  }

  return {
    sandbox,
    buffer,
    viewportEl,
    helperEl,
    visualViewport,
    activeContext,
    focusCalls,
    windowScrollTos,
    getPageScrollY: () => pageScrollY,
    advanceTime,
    flushFrames,
  };
}

test("triggering Android system keyboard keeps terminal pinned at bottom despite focus & viewport resize scroll jumps", () => {
  const h = createImeScrollHarness({ initialViewportY: 200, baseY: 200, jumpOnHelperFocus: true });

  // User taps terminal or opens system keyboard -> calls focusTerminalForDirectInput()
  h.sandbox.focusTerminalForDirectInput();

  // Focus gate must pass preventScroll: true to helper textarea
  assert.ok(h.focusCalls.length >= 1, "helper textarea should receive focus");
  const helperCall = h.focusCalls.find((c) => c.target === h.helperEl);
  assert.equal(helperCall?.args?.[0]?.preventScroll, true, "helper textarea focus must pass preventScroll: true");

  // Immediately after focus, even when Android jumps scrollTop=0 synchronously,
  // terminal must remain at bottom and followOutput must NOT flip to false
  assert.equal(h.buffer.viewportY, 200, "viewportY must stay at bottom immediately after IME focus");
  assert.equal(h.activeContext.followOutput, true, "followOutput must stay true");
  assert.equal(
    h.sandbox.terminalScrollPositions.get("s_android_ime")?.atBottom,
    true,
    "saved scroll position must stay atBottom=true",
  );

  // Android keyboard animates open over 500ms, firing multiple visualViewport.resize events
  h.advanceTime(60);
  h.visualViewport.height = 560;
  h.sandbox.handleTerminalViewportResize();
  h.flushFrames();
  assert.equal(h.buffer.viewportY, 200, "viewportY must stay at bottom during keyboard open frame 1");

  h.advanceTime(160);
  h.visualViewport.height = 440;
  h.sandbox.handleTerminalViewportResize();
  // Spurious delayed DOM scroll during animation
  h.viewportEl.scrollTop = 0;
  h.viewportEl.dispatch("scroll");
  h.flushFrames();
  assert.equal(h.buffer.viewportY, 200, "viewportY must stay at bottom during delayed keyboard animation");

  h.advanceTime(400);
  assert.equal(h.buffer.viewportY, 200, "viewportY must still be at bottom after full IME settle");
  assert.equal(h.activeContext.followOutput, true, "followOutput must stay true after full IME settle");
  assert.equal(h.sandbox.terminalScrollPositions.get("s_android_ime")?.atBottom, true);
});

test("triggering Android system keyboard while reading history preserves the reading scrollTop", () => {
  const h = createImeScrollHarness({ initialViewportY: 90, baseY: 200, jumpOnHelperFocus: true });

  h.sandbox.focusTerminalForDirectInput();
  assert.equal(h.buffer.viewportY, 90, "manual reading line 90 must be preserved right after focus");
  assert.equal(h.activeContext.followOutput, false);

  h.advanceTime(80);
  h.visualViewport.height = 440;
  h.sandbox.handleTerminalViewportResize();
  h.advanceTime(400);
  assert.equal(h.buffer.viewportY, 90, "manual reading line 90 must be preserved after IME resize settles");
  assert.equal(h.activeContext.followOutput, false);
});

test("real user scroll after opening keyboard cancels pending IME restore instead of snapping back", () => {
  const h = createImeScrollHarness({ initialViewportY: 200, baseY: 200, jumpOnHelperFocus: true });

  h.sandbox.focusTerminalForDirectInput();
  h.advanceTime(40);
  // User manually scrolls up into history right after keyboard starts opening
  h.viewportEl.dispatch("pointerdown");
  h.viewportEl.scrollTop = 100 * 20;
  h.viewportEl.dispatch("scroll");
  // Even if remaining IME visualViewport.resize frames arrive afterward, stay at 100
  h.visualViewport.height = 440;
  h.sandbox.handleTerminalViewportResize();

  h.advanceTime(800);
  assert.equal(h.buffer.viewportY, 100, "real user scroll after opening IME must not snap back to bottom");
  assert.equal(h.activeContext.followOutput, false);
});
