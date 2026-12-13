import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const outputScrollJs = readFileSync(
  new URL("../static/terminal-output-scroll.js", import.meta.url),
  "utf8",
);
const navLayoutJs = readFileSync(
  new URL("../static/terminal-navigation-layout.js", import.meta.url),
  "utf8",
);
const cursorCorrectionJs = readFileSync(
  new URL("../static/terminal-cursor-correction.js", import.meta.url),
  "utf8",
);
const shellSettingsJs = readFileSync(
  new URL("../static/terminal-shell-settings.js", import.meta.url),
  "utf8",
);
const focusSelectionJs = readFileSync(
  new URL("../static/terminal-focus-selection.js", import.meta.url),
  "utf8",
);
const cursorGuardModule = await import("../static/terminal-cursor-guard.js");
const terminalCursorGuard = cursorGuardModule.default || cursorGuardModule;

function extractFunction(src, signature) {
  const fnStart = src.indexOf(signature);
  assert.ok(fnStart >= 0, `missing ${signature}`);
  let parenDepth = 0;
  let braceStart = -1;
  for (let i = fnStart; i < src.length; i += 1) {
    if (src[i] === "(") parenDepth += 1;
    else if (src[i] === ")") parenDepth = Math.max(0, parenDepth - 1);
    else if (src[i] === "{" && parenDepth === 0) {
      braceStart = i;
      break;
    }
  }
  assert.ok(braceStart >= 0, `missing body for ${signature}`);
  let depth = 0;
  for (let i = braceStart; i < src.length; i += 1) {
    if (src[i] === "{") depth += 1;
    else if (src[i] === "}") {
      depth -= 1;
      if (depth === 0) {
        return src.slice(fnStart, i + 1);
      }
    }
  }
  throw new Error(`unterminated function ${signature}`);
}

// 1. scheduleTerminalRenderRefresh merges narrow ranges and promotes { full: true }
{
  const refreshCalls = [];
  const rafQueue = [];
  const context = {
    disposed: false,
    renderRefreshFrame: null,
    pendingRenderRefreshRange: null,
    term: {
      rows: 40,
      buffer: { active: { cursorY: 36 } },
      refresh(start, end) {
        refreshCalls.push([start, end]);
      },
    },
  };
  const sandbox = vm.createContext({
    activeTerminalContext: context,
    window: {
      requestAnimationFrame(cb) {
        rafQueue.push(cb);
        return rafQueue.length;
      },
    },
  });
  vm.runInContext(
    [
      extractFunction(outputScrollJs, "function mergeTerminalRenderRefreshRange("),
      extractFunction(outputScrollJs, "function scheduleTerminalRenderRefresh("),
    ].join("\n"),
    sandbox,
  );

  sandbox.scheduleTerminalRenderRefresh(context, { startRow: 36, endRow: 36 });
  sandbox.scheduleTerminalRenderRefresh(context, { startRow: 38, endRow: 39 });
  assert.equal(rafQueue.length, 1, "multiple narrow refreshes in one frame should coalesce");
  rafQueue.shift()();
  assert.deepEqual(refreshCalls, [[36, 39]], "narrow refresh should cover only the merged dirty range");

  // Full refresh merges over narrow refresh in same frame
  sandbox.scheduleTerminalRenderRefresh(context, { startRow: 10, endRow: 10 });
  sandbox.scheduleTerminalRenderRefresh(context, { full: true });
  rafQueue.shift()();
  assert.deepEqual(refreshCalls.at(-1), [0, 39], "{ full: true } must refresh 0..rows-1");
}

// 2. refreshTerminalInputVisibilityAfterUserInput skips refresh/scroll storms at bottom and cancels timers when recovering
{
  let refreshScheduleCount = 0;
  let scrollToBottomCount = 0;
  let saveScrollCount = 0;
  let cursorCorrectionCount = 0;
  let nextTimerId = 1;
  let nextFrameId = 1;
  const activeTimers = new Map();
  const activeFrames = new Map();
  const buffer = { viewportY: 100, baseY: 100 };
  const context = {
    sessionId: "s1",
    followOutput: true,
    scrollIntentRevision: 1,
    term: {
      buffer: { active: buffer },
      _core: { _bufferService: { isUserScrolling: false } },
    },
  };
  const sandbox = vm.createContext({
    Date,
    state: { activeSessionId: "s1" },
    activeTerminalContext: context,
    hasPrimaryTouchInput: () => false,
    noteTerminalUserScrollIntent() {},
    scheduleTerminalRenderRefresh() {
      refreshScheduleCount += 1;
    },
    suppressTerminalScrollSaveUntilNextFrame() {},
    scrollTerminalToBottom() {
      scrollToBottomCount += 1;
      buffer.viewportY = buffer.baseY;
    },
    saveTerminalScrollPositionForSession() {
      saveScrollCount += 1;
    },
    syncTerminalCursorCorrection() {
      cursorCorrectionCount += 1;
    },
    window: {
      setTimeout(cb) {
        const id = nextTimerId++;
        activeTimers.set(id, cb);
        return id;
      },
      clearTimeout(id) {
        activeTimers.delete(id);
      },
      requestAnimationFrame(cb) {
        const id = nextFrameId++;
        activeFrames.set(id, cb);
        return id;
      },
      cancelAnimationFrame(id) {
        activeFrames.delete(id);
      },
    },
  });
  vm.runInContext(
    [
      "let terminalPasteVisibilityFrame = null;",
      "let terminalPasteVisibilityTimers = [];",
      "let terminalUserInputVisibilityFrame = null;",
      "let terminalUserInputVisibilityTimers = [];",
      extractFunction(navLayoutJs, "function cancelTerminalUserInputVisibilityTimers("),
      extractFunction(navLayoutJs, "function terminalContextSettledAtBottom("),
      extractFunction(navLayoutJs, "function refreshTerminalInputVisibilityAfterUserInput("),
    ].join("\n"),
    sandbox,
  );

  for (let i = 0; i < 20; i += 1) {
    sandbox.refreshTerminalInputVisibilityAfterUserInput();
  }
  assert.equal(refreshScheduleCount, 0, "settled bottom typing must not schedule full render refreshes");
  assert.equal(scrollToBottomCount, 0, "settled bottom typing must not call scrollTerminalToBottom");
  assert.equal(saveScrollCount, 0, "settled bottom typing must not spam scroll storage");
  assert.equal(cursorCorrectionCount, 0, "settled bottom typing must not force sync cursor scans");
  assert.equal(activeTimers.size, 0, "desktop settled bottom typing must not arm follow-up timers");

  // When scrolled up, recovery runs immediately and rapid typing cancels prior timers
  buffer.viewportY = 40;
  sandbox.refreshTerminalInputVisibilityAfterUserInput();
  assert.equal(activeTimers.size, 4);
  buffer.viewportY = 40;
  sandbox.refreshTerminalInputVisibilityAfterUserInput();
  assert.equal(activeTimers.size, 4, "rapid typing must cancel previous recovery timers instead of stacking them");
  assert.equal(scrollToBottomCount, 2);
}

// 3. terminalCursorCorrectionTarget scans O(1) rows and reuses CellData
{
  let translateCalls = 0;
  let getCellCalls = 0;
  let allocatedCells = 0;
  const rows = 40;
  const cols = 120;
  const rowTexts = Array.from({ length: rows }, (_, i) => `history line ${i}`);
  rowTexts[rows - 1] = "[root@host dir]# ";

  const makeBuffer = () => ({
    baseY: 200,
    cursorY: rows - 1,
    cursorX: 17,
    getLine(idx) {
      const row = idx - 200;
      return {
        length: cols,
        translateToString() {
          translateCalls += 1;
          return rowTexts[row] || "";
        },
        getCell(col, reuse) {
          getCellCalls += 1;
          if (reuse) {
            reuse.fg = 0;
            reuse.bg = 0;
            reuse._ch = col === 2 ? "a" : "";
            return reuse;
          }
          allocatedCells += 1;
          return {
            fg: 0,
            bg: 0,
            _ch: col === 2 ? "a" : "",
            getChars() {
              return this._ch;
            },
          };
        },
      };
    },
  });

  const sandbox = vm.createContext({
    state: { activeSessionId: "s1", sessions: [{ id: "s1", activity_agent: "codex" }] },
    term: {
      rows,
      cols,
      buffer: { active: makeBuffer() },
      _core: { coreService: { isCursorHidden: false } },
    },
    terminalCursorGuard,
    XTERM_CELL_ATTR_INVERSE_MASK: 1 << 26,
    XTERM_CELL_ATTR_DIM_MASK: 1 << 27,
  });
  vm.runInContext(
    [
      "let terminalCursorInspectCell = null;",
      extractFunction(cursorCorrectionJs, "function isTerminalCursorHidden("),
      extractFunction(cursorCorrectionJs, "function terminalViewportLineText("),
      extractFunction(cursorCorrectionJs, "function terminalCellAttr("),
      extractFunction(cursorCorrectionJs, "function terminalCellBgAttr("),
      extractFunction(cursorCorrectionJs, "function terminalLineCell("),
      extractFunction(cursorCorrectionJs, "function terminalViewportLineHasApplicationCursor("),
      extractFunction(cursorCorrectionJs, "function terminalViewportPlaceholderRanges("),
      extractFunction(cursorCorrectionJs, "function terminalContextRunsCodebuddyAgent("),
      extractFunction(cursorCorrectionJs, "function terminalCursorCorrectionTarget("),
    ].join("\n"),
    sandbox,
  );

  // Non-Codex prompt: only 1 row translated, 0 getCell calls
  assert.equal(sandbox.terminalCursorCorrectionTarget(), null);
  assert.equal(translateCalls, 1, "non-Codex buffer should only read inputRow");
  assert.equal(getCellCalls, 0, "non-Codex buffer should not inspect any cells");

  // Codex bottom status bar + › input row: at most 3 rows translated, and only 1 CellData allocated across multiple calls
  rowTexts[rows - 3] = "› hello";
  rowTexts[rows - 2] = "";
  rowTexts[rows - 1] = "  ? for shortcuts   Enter to send";
  translateCalls = 0;
  getCellCalls = 0;
  allocatedCells = 0;
  const target1 = sandbox.terminalCursorCorrectionTarget();
  const target2 = sandbox.terminalCursorCorrectionTarget();
  assert.deepEqual(target1, { row: rows - 3, column: 7 });
  assert.deepEqual(target2, { row: rows - 3, column: 7 });
  assert.equal(translateCalls, 6, "3 lines per call across 2 calls");
  assert.equal(allocatedCells, 1, "reusable CellData must prevent per-cell allocation");
}

// 4. enableCanvasReadbackOptimization leaves render-layer canvases GPU-accelerated
{
  const contextCalls = [];
  function FakeCanvas({ width = 300, height = 150, className = "", isConnected = false } = {}) {
    this.width = width;
    this.height = height;
    this.className = className;
    this.isConnected = isConnected;
  }
  FakeCanvas.prototype.getContext = function getContext(type, options) {
    contextCalls.push({ className: this.className, width: this.width, height: this.height, type, options });
    return {};
  };

  const sandbox = vm.createContext({
    CANVAS_READBACK_PATCH_FLAG: "__webclxCanvasReadbackPatched",
    window: { HTMLCanvasElement: FakeCanvas },
  });
  vm.runInContext(
    [
      extractFunction(shellSettingsJs, "function isSmallOffscreenReadbackCanvas("),
      extractFunction(shellSettingsJs, "function enableCanvasReadbackOptimization("),
    ].join("\n"),
    sandbox,
  );
  sandbox.enableCanvasReadbackOptimization();

  new FakeCanvas({ width: 300, height: 150, className: "xterm-text-layer" }).getContext("2d", { alpha: true });
  new FakeCanvas({ width: 1024, height: 1024 }).getContext("2d", { alpha: true });
  new FakeCanvas({ width: 1, height: 1 }).getContext("2d");
  new FakeCanvas({ width: 18, height: 36 }).getContext("2d", { alpha: false });
  new FakeCanvas({ width: 800, height: 600, isConnected: true }).getContext("2d", { willReadFrequently: true });

  assert.equal(contextCalls[0].options?.alpha, true, "xterm render layer must not force willReadFrequently");
  assert.equal(contextCalls[0].options?.willReadFrequently, undefined, "xterm render layer must not force willReadFrequently");
  assert.equal(contextCalls[1].options?.alpha, true, "large glyph atlas must not force willReadFrequently");
  assert.equal(contextCalls[1].options?.willReadFrequently, undefined, "large glyph atlas must not force willReadFrequently");
  assert.equal(contextCalls[2].options?.willReadFrequently, true, "1x1 color canvas keeps willReadFrequently");
  assert.equal(contextCalls[3].options?.alpha, false, "small glyph scratch canvas keeps caller options");
  assert.equal(contextCalls[3].options?.willReadFrequently, true, "small glyph scratch canvas keeps willReadFrequently");
  assert.equal(contextCalls[4].options?.willReadFrequently, true, "explicit caller options stay intact");
}

// 5. noteTerminalAutoResponseQueries skips chunks without ESC
{
  let asciiChunkCalls = 0;
  const sandbox = vm.createContext({
    terminalOutputTail: "",
    pendingDeviceAttributeResponses: 0,
    MAX_PENDING_DEVICE_ATTRIBUTE_RESPONSES: 8,
    DEVICE_ATTRIBUTE_REQUEST_TAIL_LENGTH: 16,
    DEVICE_ATTRIBUTE_REQUEST_PATTERN: /\x1b\[(?:>|=)?0?c/g,
    terminalAsciiChunk(bytes) {
      asciiChunkCalls += 1;
      return Buffer.from(bytes).toString("latin1");
    },
  });
  vm.runInContext(extractFunction(focusSelectionJs, "function noteTerminalAutoResponseQueries("), sandbox);
  sandbox.noteTerminalAutoResponseQueries(new Uint8Array(Buffer.from("plain typing echo")));
  assert.equal(asciiChunkCalls, 0, "chunks without 0x1b should bypass ASCII string building");
  sandbox.noteTerminalAutoResponseQueries(new Uint8Array(Buffer.from("query \x1b[c done")));
  assert.equal(asciiChunkCalls, 1);
  assert.equal(sandbox.pendingDeviceAttributeResponses, 1);
}

console.log("ok - terminal-typing-performance tests passed");
