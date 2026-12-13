import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(new URL("../static/terminal-shell-settings.js", import.meta.url), "utf8");
const terminalJs = readFileSync(new URL("../static/terminal.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../static/terminal.html", import.meta.url), "utf8");

const start = source.indexOf("function guardTerminalBottomAfterSwitch(context)");
assert.ok(start >= 0, "switch bottom guard must exist");
const end = source.indexOf("\n}\n", start) + 3;
const navJs = readFileSync(new URL("../static/terminal-navigation-layout.js", import.meta.url), "utf8");
const sandbox = { activeTerminalContext: null, Date };
vm.createContext(sandbox);
vm.runInContext(source.slice(start, end), sandbox);

function makeContext(overrides = {}) {
  const buffer = { viewportY: 10, baseY: 900 };
  const context = {
    disposed: false,
    followOutput: true,
    scrollIntentRevision: 3,
    switchBottomGuard: { until: Date.now() + 1000, revision: 3 },
    term: {
      buffer: { active: buffer },
      _core: { _bufferService: { isUserScrolling: false } },
      scrollToBottom() {
        buffer.viewportY = buffer.baseY;
        context.term._core._bufferService.isUserScrolling = false;
      },
    },
    ...overrides,
  };
  sandbox.activeTerminalContext = context;
  return context;
}

// A spurious jump right after switching is re-pinned to the bottom.
let ctx = makeContext();
assert.equal(sandbox.guardTerminalBottomAfterSwitch(ctx), true);
assert.equal(ctx.term.buffer.active.viewportY, 900);

// Even if viewportY is at baseY, stuck isUserScrolling is cleared while guarded.
ctx = makeContext();
ctx.term.buffer.active.viewportY = 900;
ctx.term._core._bufferService.isUserScrolling = true;
assert.equal(sandbox.guardTerminalBottomAfterSwitch(ctx), true);
assert.equal(ctx.term._core._bufferService.isUserScrolling, false);

// Real user scroll intent (revision bump) ends the guard and is respected.
ctx = makeContext({ scrollIntentRevision: 4 });
assert.equal(sandbox.guardTerminalBottomAfterSwitch(ctx), false);
assert.equal(ctx.term.buffer.active.viewportY, 10);
assert.equal(ctx.switchBottomGuard, null);

// Expired guard and non-following contexts are left alone.
ctx = makeContext({ switchBottomGuard: { until: Date.now() - 1, revision: 3 } });
assert.equal(sandbox.guardTerminalBottomAfterSwitch(ctx), false);
assert.equal(ctx.term.buffer.active.viewportY, 10);
ctx = makeContext({ followOutput: false });
assert.equal(sandbox.guardTerminalBottomAfterSwitch(ctx), false);
assert.equal(ctx.term.buffer.active.viewportY, 10);

// Wiring: armed on switch-in, consulted from BOTH xterm onScroll and DOM viewport scroll handler, cache keys bumped.
assert.match(source, /context\.switchBottomGuard = \{[\s\S]*?revision: context\.scrollIntentRevision/);
assert.match(terminalJs, /instance\.onScroll\([\s\S]*?guardTerminalBottomAfterSwitch\(context\)/);
assert.match(navJs, /function handleTerminalViewportScroll\(event\) \{[\s\S]*?guardTerminalBottomAfterSwitch\(activeTerminalContext\)/);
assert.match(html, /terminal-shell-settings\.js\?v=[a-zA-Z0-9._-]+/);
assert.match(html, /terminal-navigation-layout\.js\?v=[a-zA-Z0-9._-]+/);
assert.match(html, /terminal-output-scroll\.js\?v=[a-zA-Z0-9._-]+/);
assert.match(html, /\/assets\/terminal\.js\?v=[a-zA-Z0-9._-]+/);
assert.match(terminalJs, /scrollTerminalBottomButton\.addEventListener\("click",\s*\(\)\s*=>\s*\{\s*jumpTerminalToBottom\(\);/);

// Inner refresh guard resets stuck _ignoreNextScrollEvent when scrollTop is rounded/clamped unchanged.
function extractFunction(src, signature) {
  const fnStart = src.indexOf(signature);
  assert.ok(fnStart >= 0, `missing ${signature}`);
  const fnEnd = src.indexOf("\n}\n", fnStart) + 3;
  return src.slice(fnStart, fnEnd);
}

const helperSandbox = { activeTerminalContext: null };
vm.createContext(helperSandbox);
for (const sig of [
  "function terminalThemesEqual(",
  "function installTerminalViewportInnerRefreshGuard(",
  "function terminalContextReplayHidingActive(",
]) {
  vm.runInContext(extractFunction(source, sig), helperSandbox);
}

const fakeViewportEl = { scrollTop: 7291 };
const fakeCoreViewport = {
  _viewportElement: fakeViewportEl,
  _ignoreNextScrollEvent: false,
  _innerRefresh() {
    // Emulates xterm at DPR=1.25 assigning 7291.2 while browser rounds back to 7291.
    if (this._viewportElement.scrollTop !== 7291.2) {
      this._ignoreNextScrollEvent = true;
      this._viewportElement.scrollTop = 7291;
    }
  },
};
helperSandbox.installTerminalViewportInnerRefreshGuard({ _core: { viewport: fakeCoreViewport } });
fakeCoreViewport._innerRefresh();
assert.equal(
  fakeCoreViewport._ignoreNextScrollEvent,
  false,
  "fractional-DPR unchanged scrollTop must not leave _ignoreNextScrollEvent armed",
);

// Real scrollTop change preserves _ignoreNextScrollEvent=true for the expected DOM scroll event.
fakeCoreViewport._innerRefresh = undefined;
const fakeCoreViewport2 = {
  _viewportElement: { scrollTop: 7200 },
  _ignoreNextScrollEvent: false,
  _innerRefresh() {
    this._ignoreNextScrollEvent = true;
    this._viewportElement.scrollTop = 7291;
  },
};
helperSandbox.installTerminalViewportInnerRefreshGuard({ _core: { viewport: fakeCoreViewport2 } });
fakeCoreViewport2._innerRefresh();
assert.equal(
  fakeCoreViewport2._ignoreNextScrollEvent,
  true,
  "genuine scrollTop change keeps _ignoreNextScrollEvent=true for its async DOM scroll event",
);

// Theme equality avoids clearing xterm texture atlas on unchanged session switches.
const themeA = { background: "#0b1110", foreground: "#d5e2da", cursor: "#90f0cf", selection: "rgba(99, 179, 237, 0.55)", black: "#7c8b85", brightBlack: "#a4b6af" };
assert.equal(helperSandbox.terminalThemesEqual(themeA, { ...themeA }), true);
assert.equal(helperSandbox.terminalThemesEqual(themeA, { ...themeA, background: "#ffffff" }), false);

// Replay hiding covers both active replay and pre-start initial replay without retainedTerm.
assert.equal(helperSandbox.terminalContextReplayHidingActive({ backlogReplayActive: true, initialReplayPending: false, hasLoadedOutput: true, retainedTerm: null }), true);
assert.equal(helperSandbox.terminalContextReplayHidingActive({ backlogReplayActive: false, initialReplayPending: true, hasLoadedOutput: false, retainedTerm: null }), true);
assert.equal(helperSandbox.terminalContextReplayHidingActive({ backlogReplayActive: true, initialReplayPending: false, hasLoadedOutput: true, retainedTerm: {} }), false);
assert.equal(helperSandbox.terminalContextReplayHidingActive({ backlogReplayActive: false, initialReplayPending: false, hasLoadedOutput: true, retainedTerm: null }), false);

// Jump-to-bottom clears recent manual gesture, forces bottom even under DOM drift, snaps to domMax, and scrolls page bottom.
const outputScrollJs = readFileSync(new URL("../static/terminal-output-scroll.js", import.meta.url), "utf8");
function extractBalancedFunction(src, signature) {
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
      if (depth === 0) return src.slice(fnStart, i + 1);
    }
  }
  throw new Error(`unterminated function ${signature}`);
}

const fakeScrollArea = { style: { height: "" }, offsetHeight: 0 };
const fakeJumpViewport = {
  scrollTop: 800,
  scrollHeight: 1120,
  clientHeight: 200,
  offsetHeight: 200,
};
const jumpBuffer = { viewportY: 50, baseY: 50, length: 60 };
let scrollToBottomCalls = 0;
let pageBottomRestores = 0;
let savedPos = null;
const jumpSandbox = {
  Date,
  Math,
  HTMLElement: class {},
  window: { requestAnimationFrame: () => {} },
  state: { activeSessionId: "s1" },
  activeTerminalContext: {
    sessionId: "s1",
    userScrollGestureAt: Date.now(),
    followOutput: false,
    scrollIntentRevision: 1,
  },
  terminalScrollbarPointerActive: true,
  terminalViewportScrollEl: fakeJumpViewport,
  term: {
    rows: 10,
    buffer: { active: jumpBuffer },
    _core: {
      viewport: {
        _currentRowHeight: 18,
        _scrollArea: fakeScrollArea,
        _ignoreNextScrollEvent: true,
      },
      _renderService: { dimensions: { actualCellHeight: 18, canvasHeight: 220 } },
    },
    scrollToBottom() {
      scrollToBottomCalls += 1;
      jumpBuffer.viewportY = jumpBuffer.baseY;
    },
    refresh() {},
  },
  terminalViewportElement: () => fakeJumpViewport,
  clearTerminalViewportPendingScrollIgnore: () => {
    jumpSandbox.term._core.viewport._ignoreNextScrollEvent = false;
  },
  noteTerminalUserScrollIntent: () => {
    jumpSandbox.activeTerminalContext.scrollIntentRevision += 1;
  },
  suppressTerminalScrollSaveUntilNextFrame: () => {},
  scheduleTerminalViewportDomSync: () => {
    jumpSandbox.syncTerminalViewportDomToBuffer();
  },
  updateTerminalScrollBottomButton: () => {},
  saveTerminalScrollPositionForSession: (sid, opts) => {
    savedPos = { sid, opts, follow: jumpSandbox.activeTerminalContext.followOutput };
  },
  restorePageScrollSnapshotForLayout: (snapshot) => {
    if (snapshot?.atBottom) pageBottomRestores += 1;
  },
  recordProgrammaticTerminalViewportScroll: () => {},
};
vm.createContext(jumpSandbox);
vm.runInContext(extractBalancedFunction(outputScrollJs, "function terminalViewportRowHeight("), jumpSandbox);
vm.runInContext(extractBalancedFunction(outputScrollJs, "function syncTerminalViewportDomToBuffer("), jumpSandbox);
vm.runInContext(extractBalancedFunction(navJs, "function jumpTerminalToBottom("), jumpSandbox);

// 1) syncTerminalViewportDomToBuffer snaps to domMax when domMax > expectedTop at buffer bottom.
fakeJumpViewport.scrollTop = 900; // expectedTop = 50 * 18 = 900, domMax = 1120 - 200 = 920
assert.equal(jumpSandbox.syncTerminalViewportDomToBuffer(), true);
assert.equal(
  fakeJumpViewport.scrollTop,
  920,
  "syncTerminalViewportDomToBuffer must flush scrollTop to domMax when domMax exceeds expectedTop at buffer bottom",
);

// 2) jumpTerminalToBottom clears gesture lock, calls scrollToBottom even when viewportY === baseY, and scrolls page.
fakeJumpViewport.scrollTop = 800;
jumpSandbox.jumpTerminalToBottom();
assert.equal(jumpSandbox.activeTerminalContext.userScrollGestureAt, 0);
assert.equal(jumpSandbox.terminalScrollbarPointerActive, false);
assert.equal(jumpSandbox.activeTerminalContext.followOutput, true);
assert.equal(scrollToBottomCalls, 1);
assert.equal(fakeJumpViewport.scrollTop, 920);
assert.equal(pageBottomRestores, 1);
assert.equal(savedPos?.sid, "s1");
assert.equal(savedPos?.opts?.userIntent, true);
assert.equal(savedPos?.follow, true);

console.log("terminal switch bottom guard checks passed");
