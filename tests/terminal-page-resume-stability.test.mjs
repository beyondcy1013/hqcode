import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const outputScrollJs = readFileSync(
  new URL("../static/terminal-output-scroll.js", import.meta.url),
  "utf8",
);
const layoutConnectionJs = readFileSync(
  new URL("../static/terminal-layout-connection.js", import.meta.url),
  "utf8",
);

function createTrackedStyle(initial = {}) {
  const writes = [];
  const backing = {
    zoom: initial.zoom ?? "",
    width: initial.width ?? "",
    maxWidth: initial.maxWidth ?? "",
  };
  return {
    writes,
    style: new Proxy(backing, {
      set(target, prop, value) {
        writes.push({ prop, value });
        target[prop] = value;
        return true;
      },
    }),
  };
}

function createHarness({
  width = 1280,
  height = 800,
  hostWidth = 1200,
  hostHeight = 600,
  controlHeight = 44,
  mobileKeysHeight = 0,
  touch = false,
  connected = true,
  hostStyleInitial = {},
  screenStyleInitial = {},
  scrollLeftInitial = 0,
  sharedOverflowInitial = false,
} = {}) {
  const scheduledTimers = new Map();
  let nextTimerId = 1;
  let clearedTimers = [];
  let viewportRefreshCalls = 0;
  let cursorCorrectionCalls = 0;
  let restoreScrollCalls = 0;

  const hostTracked = createTrackedStyle(hostStyleInitial);
  const screenTracked = createTrackedStyle(screenStyleInitial);

  class FakeHTMLElement {
    constructor(styleObj) {
      this.style = styleObj;
    }
  }

  const fakeScreenEl = new FakeHTMLElement(screenTracked.style);
  const fakeTerminalHost = {
    style: hostTracked.style,
    getBoundingClientRect: () => ({ width: hostWidth, height: hostHeight }),
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false },
  };
  const classSet = new Set(sharedOverflowInitial ? ["terminal-shared-grid-overflow"] : []);
  const classToggleWrites = [];
  let shellScrollLeft = scrollLeftInitial;
  const scrollLeftWrites = [];
  const fakeScrollShellEl = {
    clientWidth: 360,
    get scrollLeft() {
      return shellScrollLeft;
    },
    set scrollLeft(value) {
      scrollLeftWrites.push(value);
      shellScrollLeft = value;
    },
    classList: {
      contains: (cls) => classSet.has(cls),
      toggle: (cls, force) => {
        classToggleWrites.push({ cls, force });
        if (force) classSet.add(cls);
        else classSet.delete(cls);
        return classSet.has(cls);
      },
      add: (cls) => classSet.add(cls),
      remove: (cls) => classSet.delete(cls),
    },
  };

  const sandbox = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    Map,
    Date,
    Promise,
    HTMLElement: FakeHTMLElement,
    TERMINAL_WIDE_MODE_WIDTH_RATIO: 1.5,
    TERMINAL_WIDE_MODE_MIN_WIDTH_PX: 960,
    TERMINAL_WIDE_MODE_MAX_WIDTH_PX: 1800,
    TERMINAL_RESIZE_FLUSH_DELAY_MS: 40,
    TERMINAL_SIZE_SETTLE_FRAMES: 3,
    TERMINAL_SIZE_SETTLE_INTERVAL_MS: 100,
    TERMINAL_LAYOUT_SCROLL_SUPPRESSION_MS: 260,
    TERMINAL_LIVE_OUTPUT_COALESCE_MS: 8,
    TERMINAL_REPLAY_OUTPUT_MERGE_MAX_BYTES: 256 * 1024,
    TERMINAL_LIVE_OUTPUT_MERGE_MAX_BYTES: 256 * 1024,
    TERMINAL_PAGE_SCROLL_BOTTOM_TOLERANCE_PX: 8,
    TERMINAL_SESSION_PAGE_SCROLL_RESTORE_MS: 1200,
    lastTerminalSize: { cols: 100, rows: 30 },
    pendingTerminalSize: null,
    terminalSizeFlushTimer: null,
    terminalSizeSettleTimer: null,
    terminalSizeSettleToken: 0,
    state: {
      activeSessionId: "s1",
      terminalWideMode: false,
      terminalSessionReflowIds: new Set(),
      sessions: [{ id: "s1" }],
    },
    terminalScrollPositions: new Map([["s1", { atBottom: true, scrollTop: 0, maxScroll: 0 }]]),
    terminalHost: fakeTerminalHost,
    terminalScrollShellEl: fakeScrollShellEl,
    terminalPanelEl: { clientWidth: 360 },
    terminalControlBarEl: {
      getBoundingClientRect: () => ({ height: controlHeight }),
    },
    mobileKeysEl: {
      getBoundingClientRect: () => ({ height: mobileKeysHeight }),
    },
    term: {
      cols: 100,
      rows: 30,
      element: {
        querySelector: (sel) => (sel === ".xterm-screen" ? fakeScreenEl : null),
        querySelectorAll: () => [],
      },
      _core: {
        _renderService: { dimensions: { actualCellWidth: 8, actualCellHeight: 16 } },
      },
      resize(cols, rows) {
        this.cols = cols;
        this.rows = rows;
      },
      refresh() {},
    },
    fitAddon: {
      proposeDimensions: () => ({ cols: 100, rows: 30 }),
      fit() {},
    },
    activeTerminalContext: null,
    window: {
      innerWidth: width,
      innerHeight: height,
      visualViewport: { width, height },
      addEventListener() {},
      setTimeout(fn, delay) {
        const id = nextTimerId++;
        scheduledTimers.set(id, { id, fn, delay, cancelled: false });
        return id;
      },
      clearTimeout(id) {
        clearedTimers.push(id);
        const entry = scheduledTimers.get(id);
        if (entry) entry.cancelled = true;
      },
      requestAnimationFrame(fn) {
        return sandbox.window.setTimeout(fn, 0);
      },
    },
    document: {
      visibilityState: "visible",
      body: { dataset: {} },
      addEventListener() {},
    },
    navigator: { onLine: true },
    hasPrimaryTouchInput: () => touch,
    terminalSessionInitializing: () => false,
    shouldDeferSessionListRender: () => false,
    isTerminalConnected: () => connected,
    captureTerminalScrollSnapshotForSession: () => ({ sessionId: "s1", atBottom: true }),
    preservePageScrollDuringLayout: (cb) => cb(),
    preserveTerminalScrollDuringLayout: (cb) => cb(),
    refreshTerminalViewportLayout: () => {
      viewportRefreshCalls += 1;
    },
    restoreTerminalScrollSnapshot: () => {
      restoreScrollCalls += 1;
    },
    syncTerminalCursorCorrection: () => {
      cursorCorrectionCalls += 1;
    },
    syncTerminalHostHeight() {},
    syncTerminalSelectionHandles() {},
    bindTerminalViewportScroll() {},
    updateTerminalScrollBottomButton() {},
    scrollTerminalToBottom() {},
    syncActiveTerminalContextAliases() {},
    sendMessage: () => true,
  };
  sandbox.activeTerminalContext = {
    sessionId: "s1",
    term: sandbox.term,
    fitAddon: sandbox.fitAddon,
    lastTerminalSize: { cols: 100, rows: 30 },
    localTerminalFitSize: { cols: 100, rows: 30 },
    canonicalTerminalSize: null,
    lastAppliedGeometrySignature: "",
    followOutput: true,
    backlogReplayActive: false,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`${outputScrollJs}\n${layoutConnectionJs}`, sandbox);

  const flushAllTimers = () => {
    const entries = Array.from(scheduledTimers.values())
      .filter((e) => !e.cancelled)
      .sort((a, b) => a.delay - b.delay || a.id - b.id);
    for (const entry of entries) {
      if (!entry.cancelled) {
        entry.cancelled = true;
        entry.fn();
      }
    }
  };

  return {
    sandbox,
    hostTracked,
    screenTracked,
    classToggleWrites,
    scrollLeftWrites,
    scheduledTimers,
    clearedTimers,
    flushAllTimers,
    getStats: () => ({ viewportRefreshCalls, cursorCorrectionCalls, restoreScrollCalls }),
    setDimensions(next) {
      if (next.width !== undefined) {
        sandbox.window.innerWidth = next.width;
        sandbox.window.visualViewport.width = next.width;
      }
      if (next.height !== undefined) {
        sandbox.window.innerHeight = next.height;
        sandbox.window.visualViewport.height = next.height;
      }
      if (next.hostWidth !== undefined) hostWidth = next.hostWidth;
      if (next.hostHeight !== undefined) hostHeight = next.hostHeight;
      if (next.controlHeight !== undefined) controlHeight = next.controlHeight;
      if (next.mobileKeysHeight !== undefined) mobileKeysHeight = next.mobileKeysHeight;
      if (next.connected !== undefined) connected = next.connected;
    },
  };
}

test("refreshTerminalInputVisibilityAfterPageResume cancels overlapping waves and skips no-op geometry", () => {
  const h = createHarness();
  const initialSig = h.sandbox.terminalViewportGeometrySignature();
  h.sandbox.activeTerminalContext.lastAppliedGeometrySignature = initialSig;

  // Trigger two back-to-back resume events (e.g. visibilitychange + focus).
  h.sandbox.refreshTerminalInputVisibilityAfterPageResume();
  const firstWaveCount = h.scheduledTimers.size;
  assert.equal(firstWaveCount, 2, "desktop resume schedules only [0, 200]");

  h.sandbox.refreshTerminalInputVisibilityAfterPageResume();
  assert.equal(h.clearedTimers.length, firstWaveCount, "second wave cancels all timers from the first wave");

  h.flushAllTimers();
  assert.equal(h.getStats().viewportRefreshCalls, 0, "unchanged geometry skips layout refresh");
  assert.equal(h.getStats().cursorCorrectionCalls, 1, "first resume tick still syncs cursor correction once");

  // When geometry actually changes before/during resume, layout refreshes once.
  h.setDimensions({ hostHeight: 640 });
  h.sandbox.refreshTerminalInputVisibilityAfterPageResume();
  h.flushAllTimers();
  assert.equal(h.getStats().viewportRefreshCalls, 1, "changed geometry triggers exactly one refresh");
  assert.equal(h.getStats().restoreScrollCalls, 1);
});

test("terminalLocalFitSize and applyTerminalWideModeLayout do not cause width collapse flicker under shared overflow", () => {
  const h = createHarness({
    hostStyleInitial: { zoom: "", width: "960px", maxWidth: "none" },
    scrollLeftInitial: 42,
    sharedOverflowInitial: true,
  });
  h.sandbox.activeTerminalContext.canonicalTerminalSize = { cols: 120, rows: 30 };
  h.sandbox.activeTerminalContext.localTerminalFitSize = { cols: 80, rows: 30 };

  // Precondition: clean write arrays
  h.hostTracked.writes.length = 0;
  h.scrollLeftWrites.length = 0;
  h.classToggleWrites.length = 0;

  h.sandbox.applyTerminalWideModeLayout();
  assert.deepEqual(
    h.hostTracked.writes,
    [],
    "applyTerminalWideModeLayout must not clear inline width while shared-grid overflow owns it",
  );
  assert.deepEqual(
    h.scrollLeftWrites,
    [],
    "applyTerminalWideModeLayout must not reset horizontal scrollLeft during shared-grid overflow",
  );

  // applyTerminalCanonicalViewportLayout with identical computed width (120*8 + 8 = 968px)
  // sets once and then becomes idempotent on repeat calls.
  h.sandbox.applyTerminalCanonicalViewportLayout();
  const countAfterFirst = h.hostTracked.writes.length;
  h.sandbox.applyTerminalCanonicalViewportLayout();
  assert.equal(
    h.hostTracked.writes.length,
    countAfterFirst,
    "repeating applyTerminalCanonicalViewportLayout with same width writes 0 inline style mutations",
  );
  assert.equal(h.classToggleWrites.length, 0, "matching overflow class is not re-toggled");

  // Clean inline host style must not trigger clear/restore writes inside terminalLocalFitSize
  const cleanHarness = createHarness({ hostStyleInitial: { zoom: "", width: "", maxWidth: "" } });
  cleanHarness.hostTracked.writes.length = 0;
  const dims = cleanHarness.sandbox.terminalLocalFitSize();
  assert.equal(dims?.cols, 100);
  assert.equal(dims?.rows, 30);
  assert.deepEqual(
    cleanHarness.hostTracked.writes,
    [],
    "terminalLocalFitSize skips DOM inline style writes when host styles are already empty",
  );

  // Expanded inline host width (shared-grid overflow / wide mode) computes natural cols/rows
  // from terminalScrollShellEl.clientWidth without mutating host.style or scrollLeft.
  h.hostTracked.writes.length = 0;
  h.scrollLeftWrites.length = 0;
  h.sandbox.window.getComputedStyle = (el) => {
    if (el === h.sandbox.terminalScrollShellEl) {
      return { paddingLeft: "0px", paddingRight: "0px", getPropertyValue: () => "0px" };
    }
    if (el === h.sandbox.terminalHost) {
      return { getPropertyValue: (prop) => (prop === "height" ? "480px" : "0px") };
    }
    return {
      getPropertyValue: (prop) => {
        if (prop === "padding-left") return "6px";
        if (prop === "padding-right") return "2px";
        if (prop === "padding-top" || prop === "padding-bottom") return "4px";
        return "0px";
      },
    };
  };
  h.sandbox.term.element = {
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  h.sandbox.term._core._renderService.dimensions = { actualCellWidth: 8, actualCellHeight: 16 };
  h.sandbox.term._core.viewport = { scrollBarWidth: 12 };
  h.sandbox.term.options = { scrollback: 1000 };
  const nonMutatingDims = h.sandbox.terminalLocalFitSize();
  // (360 - 6 - 2 - 12) / 8 = 42.5 -> 42 cols; (480 - 4 - 4) / 16 = 29.5 -> 29 rows
  assert.equal(nonMutatingDims?.cols, 42);
  assert.equal(nonMutatingDims?.rows, 29);
  assert.deepEqual(
    h.hostTracked.writes,
    [],
    "terminalLocalFitSize must not touch terminalHost.style under shared-grid overflow",
  );
  assert.deepEqual(
    h.scrollLeftWrites,
    [],
    "terminalLocalFitSize must not touch terminalScrollShellEl.scrollLeft",
  );
});

test("resetTerminalSizeSync respects preserveScreenWidth and open handler awaits fonts before resetting sync", () => {
  const h = createHarness({ screenStyleInitial: { width: "800px" } });
  h.screenTracked.writes.length = 0;

  h.sandbox.resetTerminalSizeSync({ preserveScreenWidth: true });
  assert.deepEqual(
    h.screenTracked.writes,
    [],
    "steady reconnect preserves .xterm-screen inline width until replacement width is ready",
  );

  h.sandbox.resetTerminalSizeSync({ preserveScreenWidth: false });
  assert.deepEqual(
    h.screenTracked.writes,
    [{ prop: "width", value: "" }],
    "cold/explicit reset clears .xterm-screen inline width",
  );

  const openStart = layoutConnectionJs.indexOf('contextSocket.addEventListener("open", async () => {');
  const openEnd = layoutConnectionJs.indexOf('contextSocket.addEventListener("message"', openStart);
  const openBody = layoutConnectionJs.slice(openStart, openEnd);
  const awaitFontsPos = openBody.indexOf("await ensureFontsReady();");
  const resetSyncPos = openBody.indexOf("resetTerminalSizeSync(");
  const fitPos = openBody.indexOf("fitTerminal({ force: true });");
  assert.ok(awaitFontsPos > 0 && resetSyncPos > awaitFontsPos && fitPos > resetSyncPos, openBody);
  assert.match(openBody, /cancelTerminalPageResumeTimers/);
});
