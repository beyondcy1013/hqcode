import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

class Viewport {
  scrollTop = 0;
  listeners = new Map();
  addEventListener(type, listener) { this.listeners.set(type, listener); }
  removeEventListener(type, listener) {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }
}

const viewport = new Viewport();
const buffer = { viewportY: 100, baseY: 100 };
const term = {
  element: { querySelector: () => viewport },
  buffer: { active: buffer },
  _core: { _renderService: { dimensions: { actualCellHeight: 10 } } },
  scrollToBottom() { buffer.viewportY = buffer.baseY; },
  scrollToLine(line) { buffer.viewportY = line; },
};
const context = { sessionId: "a", term, followOutput: true, scrollIntentRevision: 0 };
const sandbox = vm.createContext({
  HTMLElement: Viewport,
  state: { activeSessionId: "a" },
  activeTerminalContext: context,
  terminalSessionCache: new Map([["a", context]]),
  terminalScrollPositions: new Map(),
  terminalBacklogReplayActive: false,
  terminalBacklogReplayInterrupted: false,
  terminalScrollSaveSuppressionDepth: 0,
  terminalScrollSaveSuppressedUntil: 0,
  terminalScrollLayoutRestoreToken: 0,
  terminalViewportScrollEl: null,
  term,
  document: { addEventListener() {}, getElementById() { return null; } },
  window: { requestAnimationFrame() {}, setTimeout() {} },
});
for (const file of ["terminal-navigation-layout.js", "terminal-output-scroll.js"]) {
  vm.runInContext(readFileSync(new URL(`../static/${file}`, import.meta.url), "utf8"), sandbox);
}
// Keep rendering outside this scroll-state test; all save/restore decisions
// below invoke the production helpers with xterm's logical buffer coordinates.
sandbox.scheduleTerminalViewportDomSync = () => {};
sandbox.updateTerminalScrollBottomButton = () => {};
sandbox.syncTerminalSelectionHandles = () => {};

sandbox.saveTerminalScrollPositionForSession("a");
context.outputWriteInFlight = true;
buffer.baseY = 120;
sandbox.saveTerminalScrollPositionForSession("a");
assert.equal(context.followOutput, true, "switching during a write preserves bottom following");
assert.equal(sandbox.terminalScrollPositions.get("a").atBottom, true);
assert.equal(sandbox.terminalShouldStickToBottomForOutput(context), true);

sandbox.terminalScrollSaveSuppressionDepth = 1;
sandbox.noteTerminalUserScrollIntent();
buffer.viewportY = 20;
sandbox.saveTerminalScrollPositionForSession("a", { userIntent: true });
assert.equal(context.followOutput, false, "explicit scrolling wins during layout/write suppression");
buffer.viewportY = 30;
sandbox.saveTerminalScrollPositionForSession("a");
assert.equal(sandbox.terminalScrollPositions.get("a").scrollTop, 200,
  "switching during a write preserves the saved reading position");
assert.equal(sandbox.terminalShouldStickToBottomForOutput(context), false);

sandbox.noteTerminalUserScrollIntent();
buffer.viewportY = 40;
sandbox.saveTerminalScrollPositionForSession("a");
assert.equal(sandbox.terminalScrollPositions.get("a").scrollTop, 400,
  "a switch before the wheel's next frame saves the newer reading position");

context.outputWriteInFlight = false;
sandbox.terminalScrollSaveSuppressionDepth = 0;
const saved = sandbox.terminalScrollPositions.get("a");
sandbox.handleTerminalViewportScroll({ currentTarget: new Viewport() });
assert.equal(sandbox.terminalScrollPositions.get("a"), saved,
  "an old terminal's scroll event cannot save the active terminal");

buffer.viewportY = buffer.baseY;
context.followOutput = true;
const snapshot = sandbox.captureTerminalScrollSnapshotForSession("a");
assert.equal(sandbox.captureTerminalScrollSnapshotForSession("b"), null,
  "a selection must not label the previous context's viewport as the new session");
sandbox.noteTerminalUserScrollIntent();
buffer.viewportY = 20;
sandbox.saveTerminalScrollPositionForSession("a", { userIntent: true });
sandbox.restoreTerminalScrollSnapshot(snapshot);
assert.equal(buffer.viewportY, 20, "an older layout restore cannot undo newer user scrolling");

// A page-resume snapshot can be captured before the first wheel/touch intent,
// when no revision exists yet. The first user scroll must still invalidate it.
context.scrollIntentRevision = undefined;
buffer.viewportY = buffer.baseY;
context.followOutput = true;
const firstScrollSnapshot = sandbox.captureTerminalScrollSnapshotForSession("a");
sandbox.noteTerminalUserScrollIntent();
buffer.viewportY = 10;
sandbox.saveTerminalScrollPositionForSession("a", { userIntent: true });
sandbox.restoreTerminalScrollSnapshot(firstScrollSnapshot);
assert.equal(buffer.viewportY, 10, "a pre-intent resume snapshot cannot undo the first user scroll");

// Cache eviction recreates an empty xterm before its first replay. A layout
// snapshot taken there must carry the saved reading position into replay.
context.hasLoadedOutput = false;
buffer.viewportY = 0;
buffer.baseY = 0;
const emptyReplaySnapshot = sandbox.captureTerminalScrollSnapshotForSession("a");
assert.equal(emptyReplaySnapshot.scrollTop, 100,
  "an empty replacement must not capture row 0 over the saved reading position");
context.hasLoadedOutput = true;
buffer.baseY = 120;
sandbox.restoreTerminalScrollSnapshot(emptyReplaySnapshot);
assert.equal(buffer.viewportY, 10, "pre-replay layout settles at the saved reading position");

// Switching rebinds the listener and removes it from the previous viewport.
sandbox.bindTerminalViewportScroll();
const nextViewport = new Viewport();
term.element.querySelector = () => nextViewport;
sandbox.bindTerminalViewportScroll();
assert.equal(viewport.listeners.has("scroll"), false);
assert.equal(nextViewport.listeners.get("scroll"), sandbox.handleTerminalViewportScroll);

// A session with unread output or advanced output sequence resets reading position to bottom.
sandbox.state.sessions = [{ id: "a", has_unread_output: false }];
context.followOutput = false;
buffer.viewportY = 20;
buffer.baseY = 120;
sandbox.terminalScrollPositions.set("a", {
  scrollTop: 200,
  maxScroll: 1200,
  atBottom: false,
  savedOutputSeq: 10,
  savedBufferLength: 50,
});
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 20, "session without new output preserves saved reading position");

// When unread output flag is present on the session:
sandbox.state.sessions = [{ id: "a", has_unread_output: true }];
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 120, "session with unread output restores to bottom");
assert.equal(context.followOutput, true, "session with unread output restores followOutput");
assert.equal(sandbox.terminalScrollPositions.get("a").atBottom, true);

// When lastOutputSeq advances past savedOutputSeq:
sandbox.state.sessions = [{ id: "a", has_unread_output: false }];
context.followOutput = false;
buffer.viewportY = 15;
sandbox.terminalScrollPositions.set("a", {
  scrollTop: 150,
  maxScroll: 1200,
  atBottom: false,
  savedOutputSeq: 10,
  savedBufferLength: 50,
});
context.lastOutputSeq = 25;
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 120, "session with advanced outputSeq restores to bottom");
assert.equal(context.followOutput, true, "advanced outputSeq restores followOutput");

// When real activity_state ("completed" / "recent_output") or last_output_at advances:
sandbox.state.sessions = [{ id: "a", activity_state: "completed", last_output_at: 2000 }];
context.followOutput = false;
context.lastOutputSeq = 10;
buffer.viewportY = 20;
sandbox.terminalScrollPositions.set("a", {
  scrollTop: 200,
  maxScroll: 1200,
  atBottom: false,
  savedOutputSeq: 10,
  savedLastOutputAt: 1000,
});
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 120, "session with activity_state=completed restores to bottom");
assert.equal(context.followOutput, true);

sandbox.state.sessions = [{ id: "a", activity_state: "idle", last_output_at: 3000 }];
context.followOutput = false;
buffer.viewportY = 20;
sandbox.terminalScrollPositions.set("a", {
  scrollTop: 200,
  maxScroll: 1200,
  atBottom: false,
  savedOutputSeq: 10,
  savedLastOutputAt: 2000,
});
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 120, "session with advanced last_output_at restores to bottom");
assert.equal(context.followOutput, true);

// Being 1 full row above bottom must not be misclassified as atBottom.
buffer.baseY = 120;
buffer.viewportY = 119;
assert.equal(sandbox.terminalScrollMetrics().atBottom, false, "1 row above bottom must remain atBottom=false");

// syncTerminalViewportDomToBuffer must not poison xterm's _ignoreNextScrollEvent
// and must preserve in-flight wheel pixel accumulation when syncScrollTop=false.
const coreViewport = { _ignoreNextScrollEvent: false, _refreshAnimationFrame: null };
term._core.viewport = coreViewport;
nextViewport.scrollTop = 0;
buffer.viewportY = 50;
sandbox.syncTerminalViewportDomToBuffer();
assert.equal(coreViewport._ignoreNextScrollEvent, false, "syncTerminalViewportDomToBuffer must never set _ignoreNextScrollEvent and swallow xterm wheel/scrollbar events");
assert.equal(nextViewport.scrollTop, 500);

nextViewport.scrollTop = 494;
sandbox.syncTerminalViewportDomToBuffer({ syncScrollTop: false });
assert.equal(nextViewport.scrollTop, 494, "wheel capture must not wipe accumulated sub-row scrollTop delta");

// A foreground working session without new last_output_at must preserve manual history reading.
sandbox.state.sessions = [{ id: "a", activity_state: "working", last_output_at: 2000 }];
context.followOutput = false;
buffer.viewportY = 20;
sandbox.terminalScrollPositions.set("a", {
  scrollTop: 200,
  maxScroll: 1200,
  atBottom: false,
  savedOutputSeq: 10,
  savedLastOutputAt: 2000,
});
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 20, "foreground working session preserves user history position");
assert.equal(context.followOutput, false);

// Pressing the native scrollbar on .xterm-viewport cancels layout suppression and records user intent.
sandbox.terminalScrollSaveSuppressedUntil = Date.now() + 5000;
sandbox.terminalScrollSaveSuppressionDepth = 2;
const prevRev = context.scrollIntentRevision || 0;
sandbox.handleTerminalViewportPointerIntent({ currentTarget: nextViewport, target: nextViewport });
assert.equal(context.scrollIntentRevision, prevRev + 1, "scrollbar press increments user scroll intent");
assert.equal(sandbox.terminalScrollSaveSuppressed(), false, "scrollbar press clears layout scroll save suppression");

// Post-restart seq-framed session advancing from savedOutputSeq=0 -> 5 must restore to bottom.
sandbox.state.sessions = [{ id: "a", activity_state: "agent", last_output_at: 2000 }];
context.followOutput = false;
context.seqFramingActive = true;
context.lastOutputSeq = 5;
buffer.baseY = 120;
buffer.viewportY = 20;
sandbox.terminalScrollPositions.set("a", {
  scrollTop: 200,
  maxScroll: 1200,
  atBottom: false,
  savedOutputSeq: 0,
  savedSeqFraming: true,
  savedLastOutputAt: 2000,
});
sandbox.restoreTerminalScrollPositionForSession("a");
assert.equal(buffer.viewportY, 120, "seq-framed session advancing from seq 0 must restore to bottom");
assert.equal(context.followOutput, true);

// syncTerminalViewportDomToBuffer must prefer terminalViewportElement() over a stale cached viewport.
const staleViewport = new Viewport();
staleViewport.scrollTop = 12;
sandbox.terminalViewportScrollEl = staleViewport;
nextViewport.scrollTop = 0;
buffer.viewportY = 50;
sandbox.syncTerminalViewportDomToBuffer();
assert.equal(nextViewport.scrollTop, 500, "syncTerminalViewportDomToBuffer must sync the active term viewport");
assert.equal(staleViewport.scrollTop, 12, "syncTerminalViewportDomToBuffer must not mutate a stale detached viewport");

// scrollTerminalToBottom() clears stuck isUserScrolling even when viewportY === baseY,
// while still skipping term.scrollToBottom() when already at bottom with isUserScrolling=false.
let scrollToBottomCallCount = 0;
const origScrollToBottom = term.scrollToBottom;
const bufferService = { isUserScrolling: false };
term._core._bufferService = bufferService;
term.scrollToBottom = () => {
  scrollToBottomCallCount += 1;
  bufferService.isUserScrolling = false;
  origScrollToBottom();
};
buffer.baseY = 120;
buffer.viewportY = 120;
nextViewport.scrollTop = 1200;
bufferService.isUserScrolling = false;
sandbox.scrollTerminalToBottom();
assert.equal(scrollToBottomCallCount, 0, "atBottom with isUserScrolling=false skips redundant scrollToBottom");

bufferService.isUserScrolling = true;
sandbox.scrollTerminalToBottom();
assert.equal(scrollToBottomCallCount, 1, "atBottom with stuck isUserScrolling=true calls term.scrollToBottom() to clear it");
assert.equal(bufferService.isUserScrolling, false, "stuck isUserScrolling is cleared");

// syncTerminalViewportDomToBuffer() calls syncScrollArea(true) only when syncScrollTop=true
// and buffer length/viewport height is stale, updates _lastRecordedBufferHeight when visible,
// preserves _ignoreNextScrollEvent=false, and returns false without mutating when offsetHeight===0.
let syncScrollAreaCalls = 0;
const syncScrollAreaObj = new Viewport();
syncScrollAreaObj.offsetHeight = 100;
syncScrollAreaObj.style = {};
coreViewport._scrollArea = syncScrollAreaObj;
coreViewport._lastRecordedBufferLength = 50;
coreViewport._lastRecordedViewportHeight = 300;
coreViewport._lastRecordedBufferHeight = 500;
coreViewport.syncScrollArea = (immediate) => {
  if (immediate) syncScrollAreaCalls += 1;
};
term._core._renderService.dimensions.canvasHeight = 200;
nextViewport.offsetHeight = 300;
buffer.length = 80;
buffer.viewportY = 60;
sandbox.syncTerminalViewportDomToBuffer({ syncScrollTop: false });
assert.equal(syncScrollAreaCalls, 0, "syncScrollTop=false during wheel must not trigger syncScrollArea");
sandbox.syncTerminalViewportDomToBuffer({ syncScrollTop: true });
assert.equal(syncScrollAreaCalls, 1, "syncScrollTop=true calls syncScrollArea(true) when _lastRecordedBufferLength is stale");
assert.equal(coreViewport._ignoreNextScrollEvent, false, "_ignoreNextScrollEvent remains false");
assert.equal(coreViewport._lastRecordedBufferHeight, 900, "visible scrollArea height sync updates _lastRecordedBufferHeight");

nextViewport.offsetHeight = 0;
coreViewport._lastRecordedBufferHeight = 900;
buffer.length = 90;
assert.equal(sandbox.syncTerminalViewportDomToBuffer({ syncScrollTop: true }), false);
assert.equal(syncScrollAreaCalls, 1, "hidden viewport (offsetHeight===0) returns early before syncScrollArea");
assert.equal(coreViewport._lastRecordedBufferHeight, 900, "hidden viewport must not mutate _lastRecordedBufferHeight");
nextViewport.offsetHeight = 300;

// restoreTerminalScrollPositionForSession(id, { defaultToBottom: true }) sets followOutput=true when !saved.
sandbox.terminalScrollPositions.delete("a");
context.followOutput = false;
buffer.baseY = 120;
buffer.viewportY = 10;
sandbox.restoreTerminalScrollPositionForSession("a", { defaultToBottom: true });
assert.equal(context.followOutput, true, "defaultToBottom without saved entry enables followOutput");
assert.equal(buffer.viewportY, 120, "defaultToBottom without saved entry scrolls to bottom");

// 1. Programmatic syncTerminalViewportDomToBuffer echo is intercepted by repairTerminalViewportScrollArea
// without touching _ignoreNextScrollEvent and without flipping followOutput to false.
sandbox.clearTerminalScrollbarPointerActive();
nextViewport.offsetHeight = 300;
nextViewport.scrollHeight = 1500;
nextViewport.clientHeight = 300;
coreViewport._scrollArea.offsetHeight = 1500;
context.followOutput = true;
context.userScrollGestureAt = 0;
context.lastLiveOutputAt = 0;
context.switchBottomGuard = null;
buffer.baseY = 120;
buffer.viewportY = 120;
bufferService.isUserScrolling = false;
nextViewport.scrollTop = 900; // stale DOM scrollTop before sync
sandbox.syncTerminalViewportDomToBuffer();
assert.equal(coreViewport._ignoreNextScrollEvent, false, "_ignoreNextScrollEvent stays false after programmatic sync");
assert.equal(nextViewport.scrollTop, 1200, "syncTerminalViewportDomToBuffer sets expectedTop");
// Simulate lagging DOM scroll firing while buffer has already moved or xterm thinks user scrolled:
buffer.viewportY = 115;
bufferService.isUserScrolling = true;
let echoStopped = false;
sandbox.repairTerminalViewportScrollArea({
  currentTarget: nextViewport,
  stopImmediatePropagation() { echoStopped = true; },
});
assert.equal(echoStopped, true, "capture repair consumes programmatic scroll echo");
assert.equal(context.followOutput, true, "programmatic echo preserves followOutput=true");
assert.equal(buffer.viewportY, 120, "programmatic echo re-pins viewportY to baseY");
assert.equal(bufferService.isUserScrolling, false, "programmatic echo clears isUserScrolling");

// 2. Spurious DOM scroll during live output or 1-2 row DPI clamping re-pins to bottom cleanly.
sandbox.terminalScrollSaveSuppressionDepth = 0;
sandbox.terminalScrollSaveSuppressedUntil = 0;
context.followOutput = true;
context.userScrollGestureAt = 0;
context.lastLiveOutputAt = Date.now();
buffer.baseY = 120;
buffer.viewportY = 110; // multi-row lag during live output without user gesture
nextViewport.scrollTop = 1100;
sandbox.handleTerminalViewportScroll({ currentTarget: nextViewport });
assert.equal(context.followOutput, true, "spurious scroll during live output keeps followOutput=true");
assert.equal(buffer.viewportY, 120, "spurious scroll during live output re-pins to baseY");

// 1-2 row DPI clamping drift even when idle (no recent live output, no user gesture):
context.lastLiveOutputAt = 0;
buffer.baseY = 120;
buffer.viewportY = 118;
sandbox.handleTerminalViewportScroll({ currentTarget: nextViewport });
assert.equal(context.followOutput, true, "1-2 row DPI clamping drift preserves followOutput=true");
assert.equal(buffer.viewportY, 120, "1-2 row DPI clamping drift re-pins to baseY");

// 3. Explicit user scroll gesture (scrollbar pointerdown / manual gesture) during live output still detaches immediately.
context.lastLiveOutputAt = Date.now();
buffer.baseY = 120;
buffer.viewportY = 120;
sandbox.handleTerminalViewportPointerIntent({ currentTarget: nextViewport, target: nextViewport });
buffer.viewportY = 50;
nextViewport.scrollTop = 500;
sandbox.handleTerminalViewportScroll({ currentTarget: nextViewport });
assert.equal(context.followOutput, false, "explicit scrollbar pointer intent detaches even during live output");
assert.equal(sandbox.terminalScrollPositions.get("a").atBottom, false, "reading position saved as atBottom=false");
assert.equal(sandbox.terminalScrollPositions.get("a").scrollTop, 500, "reading scrollTop saved accurately");

// 4. Fractional-DPR syncScrollArea(true) that leaves scrollTop unchanged must not leave _ignoreNextScrollEvent stuck true.
sandbox.clearTerminalScrollbarPointerActive();
context.userScrollGestureAt = 0;
nextViewport.offsetHeight = 300;
nextViewport.scrollTop = 1200;
buffer.length = 140;
buffer.baseY = 120;
buffer.viewportY = 120;
coreViewport._lastRecordedBufferLength = 100;
coreViewport._ignoreNextScrollEvent = false;
coreViewport.syncScrollArea = () => {
  // Simulate fractional DPR: xterm sets _ignoreNextScrollEvent=true while scrollTop rounds to same integer.
  coreViewport._ignoreNextScrollEvent = true;
};
sandbox.syncTerminalViewportDomToBuffer({ syncScrollTop: true });
assert.equal(
  coreViewport._ignoreNextScrollEvent,
  false,
  "syncScrollArea(true) that leaves scrollTop unchanged must not leave _ignoreNextScrollEvent=true",
);

// 5. Programmatic echo consumption clears _ignoreNextScrollEvent even when stopImmediatePropagation blocks xterm _onScroll.
context.followOutput = true;
context.userScrollGestureAt = 0;
nextViewport.scrollTop = 900;
coreViewport.syncScrollArea = () => {};
sandbox.syncTerminalViewportDomToBuffer({ syncScrollTop: true });
coreViewport._ignoreNextScrollEvent = true;
let echoStopped2 = false;
sandbox.repairTerminalViewportScrollArea({
  currentTarget: nextViewport,
  stopImmediatePropagation() { echoStopped2 = true; },
});
assert.equal(echoStopped2, true);
assert.equal(
  coreViewport._ignoreNextScrollEvent,
  false,
  "stopping a programmatic echo scroll must clear _ignoreNextScrollEvent so the next real scroll is not swallowed",
);

// 6. During a manual scroll gesture, _scrollArea lag grows height without resetting scrollTop or stopping propagation.
context.followOutput = false;
sandbox.noteTerminalManualScrollGesture(context);
nextViewport.scrollHeight = 1000;
nextViewport.clientHeight = 300;
nextViewport.scrollTop = 500;
buffer.baseY = 120;
buffer.viewportY = 50;
let manualStopped = false;
sandbox.repairTerminalViewportScrollArea({
  currentTarget: nextViewport,
  stopImmediatePropagation() { manualStopped = true; },
});
assert.equal(manualStopped, false, "manual scroll must not be stopped by _scrollArea growth repair");
assert.equal(nextViewport.scrollTop, 500, "manual scrollTop must not be overwritten during _scrollArea growth");

// 7. Upward wheel clears stale _ignoreNextScrollEvent, sets isUserScrolling, and rAF does not clobber followOutput=false while still atBottom.
const rafCallbacks = [];
sandbox.window.requestAnimationFrame = (cb) => { rafCallbacks.push(cb); return rafCallbacks.length; };
sandbox.isTerminalEventTarget = () => true;
context.followOutput = true;
buffer.baseY = 120;
buffer.viewportY = 120;
buffer.type = "normal";
bufferService.isUserScrolling = false;
coreViewport._ignoreNextScrollEvent = true;
nextViewport.scrollTop = 1200;
sandbox.syncTerminalViewportScrollBeforeWheel({ target: nextViewport, deltaY: -100, preventDefault() {} });
assert.equal(coreViewport._ignoreNextScrollEvent, false, "wheel capture clears stale _ignoreNextScrollEvent before xterm onWheel");
assert.equal(context.followOutput, false, "upward wheel immediately disables followOutput");
assert.equal(bufferService.isUserScrolling, true, "upward wheel marks xterm isUserScrolling so concurrent output does not advance ydisp");
// Run rAF BEFORE xterm's async _onScroll has moved viewportY off baseY:
assert.equal(rafCallbacks.length, 1);
rafCallbacks.pop()();
assert.equal(context.followOutput, false, "pre-_onScroll rAF must not flip followOutput back to true on upward wheel");

// 8. Native scrollbar pointerdown clears stale _ignoreNextScrollEvent and detaches even during outputWriteInFlight + scroll save suppression.
context.followOutput = true;
context.outputWriteInFlight = true;
sandbox.terminalScrollSaveSuppressionDepth = 1;
coreViewport._ignoreNextScrollEvent = true;
buffer.baseY = 120;
buffer.viewportY = 120;
sandbox.handleTerminalViewportPointerIntent({ currentTarget: nextViewport, target: nextViewport });
assert.equal(coreViewport._ignoreNextScrollEvent, false, "scrollbar pointerdown clears stale _ignoreNextScrollEvent");
// Simulate output write re-arming suppression right before scrollbar scroll fires:
sandbox.terminalScrollSaveSuppressionDepth = 1;
buffer.viewportY = 40;
nextViewport.scrollTop = 400;
sandbox.handleTerminalViewportScroll({ currentTarget: nextViewport });
assert.equal(context.followOutput, false, "scrollbar drag detaches even while outputWriteInFlight and suppression are active");
assert.equal(sandbox.terminalScrollPositions.get("a").scrollTop, 400, "scrollbar drag saves reading position under write suppression");

console.log("terminal scroll intent tests passed");
