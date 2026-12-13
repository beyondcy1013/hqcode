import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";

const require = createRequire(import.meta.url);
const terminalSessionActivity = require("../static/terminal-session-activity.js");
const terminalCoreJs = readFileSync(new URL("../static/terminal.js", import.meta.url), "utf8");
const terminalAutoContinueJs = readFileSync(
  new URL("../static/terminal-auto-continue.js", import.meta.url),
  "utf8",
);

function createSandbox() {
  const sandbox = {
    state: {
      activeSessionId: "active-term",
      sessions: [],
      autoCompactStatusSessionIds: new Set(["bg-term"]),
      autoCompactPreviousActivityStates: new Map([["bg-term", "compacted"]]),
    },
    TERMINAL_AUTO_COMPACT_SETTLED_STATES: new Set(["completed", "agent", "idle"]),
    AUTO_COMPACT_SETTLED_STATES: new Set(["completed", "agent", "idle"]),
    sharedSessionActivityState: terminalSessionActivity.sessionActivityState,
    sharedSessionActivityLabel: terminalSessionActivity.sessionActivityLabel,
    storeTerminalAutoCompactStatusSessionIds() {},
    ensureTerminalSessionCache: () => new Map(),
  };
  const stateLabelSliceStart = terminalCoreJs.indexOf("function sessionActivityState(session)");
  const stateLabelSliceEnd = terminalCoreJs.indexOf("function playTerminalCompletionSound()");
  const labelFnStart = terminalCoreJs.indexOf("function sessionActivityLabel(session)");
  const labelFnEnd = terminalCoreJs.indexOf("function sessionActivityAgentLabel(session)");
  const syncCompactStart = terminalAutoContinueJs.indexOf("function syncAutoCompactCompletionStatuses()");
  const syncCompactEnd = terminalAutoContinueJs.indexOf("function terminalOutputLineCount(");
  const recentCompactedStart = terminalAutoContinueJs.indexOf("function terminalRecentLinesContainCompacted(");
  const recentCompactedEnd = terminalAutoContinueJs.indexOf("function terminalSessionHasRecentUserInput(");

  vm.runInNewContext(
    [
      terminalCoreJs.slice(stateLabelSliceStart, stateLabelSliceEnd),
      terminalCoreJs.slice(labelFnStart, labelFnEnd),
      terminalAutoContinueJs.slice(syncCompactStart, syncCompactEnd),
      terminalAutoContinueJs.slice(recentCompactedStart, recentCompactedEnd),
    ].join("\n"),
    sandbox,
  );
  return sandbox;
}

test("compacted status never masks working or active/error backend states", () => {
  const sandbox = createSandbox();
  for (const activeState of [
    "working",
    "compacting",
    "building",
    "error",
    "retrying",
    "orphaned_agent",
    "recent_output",
  ]) {
    const activeSession = { id: "bg-term", activity_state: activeState };
    sandbox.state.autoCompactStatusSessionIds = new Set(["bg-term"]);
    assert.equal(
      sandbox.sessionActivityState(activeSession),
      activeState,
      `active/error state ${activeState} must supersede compacted status`,
    );
    assert.notEqual(
      sandbox.sessionActivityLabel(activeSession),
      "已压缩",
      `active/error state ${activeState} must not stay labeled 已压缩`,
    );
  }
});

test("compacting -> completed -> working -> completed clears stale compacted badge", () => {
  const sandbox = createSandbox();
  sandbox.state.autoCompactStatusSessionIds = new Set();
  sandbox.state.autoCompactPreviousActivityStates = new Map();
  const seqSession = { id: "seq-term", activity_state: "compacting" };
  sandbox.state.sessions = [seqSession];
  sandbox.syncAutoCompactCompletionStatuses();
  assert.equal(sandbox.state.autoCompactStatusSessionIds.has("seq-term"), false);

  seqSession.activity_state = "completed";
  sandbox.syncAutoCompactCompletionStatuses();
  assert.equal(sandbox.state.autoCompactStatusSessionIds.has("seq-term"), true);
  assert.equal(sandbox.sessionActivityLabel(seqSession), "已压缩");

  seqSession.activity_state = "working";
  sandbox.syncAutoCompactCompletionStatuses();
  assert.equal(sandbox.state.autoCompactStatusSessionIds.has("seq-term"), false);
  assert.equal(sandbox.sessionActivityState(seqSession), "working");
  assert.equal(sandbox.sessionActivityLabel(seqSession), "工作中");

  seqSession.activity_state = "completed";
  sandbox.syncAutoCompactCompletionStatuses();
  assert.equal(sandbox.state.autoCompactStatusSessionIds.has("seq-term"), false);
  assert.equal(sandbox.sessionActivityLabel(seqSession), "待查看");
});

test("direct compacting -> working transition does not mark session compacted", () => {
  const sandbox = createSandbox();
  sandbox.state.autoCompactStatusSessionIds = new Set();
  sandbox.state.autoCompactPreviousActivityStates = new Map([["direct-term", "compacting"]]);
  const directSession = { id: "direct-term", activity_state: "working" };
  sandbox.state.sessions = [directSession];
  sandbox.syncAutoCompactCompletionStatuses();
  assert.equal(sandbox.state.autoCompactStatusSessionIds.has("direct-term"), false);
  assert.equal(sandbox.sessionActivityLabel(directSession), "工作中");
});

test("terminalRecentLinesContainCompacted respects chronological line order inside 20-line window", () => {
  const sandbox = createSandbox();
  const mockBuffer = (lines) => ({
    term: {
      buffer: {
        active: {
          length: lines.length,
          getLine: (index) => ({ translateToString: () => lines[index] || "" }),
        },
      },
    },
  });
  sandbox.ensureTerminalSessionCache = () =>
    new Map([
      [
        "still-compacted",
        mockBuffer(["• Context compacted · 22s", "  Worked for 22s • 1:10 PM", "› Ask Codex to do anything"]),
      ],
      [
        "compacted-then-working",
        mockBuffer(["• Context compacted · 22s", "• Working (5s • esc to interrupt)", "› Ask Codex to do anything"]),
      ],
      [
        "compacted-then-new-prompt",
        mockBuffer(["• Context compacted · 22s", "› 继续检查剩余逻辑", "› Ask Codex to do anything"]),
      ],
    ]);
  assert.equal(sandbox.terminalRecentLinesContainCompacted("still-compacted", 20), true);
  assert.equal(sandbox.terminalRecentLinesContainCompacted("compacted-then-working", 20), false);
  assert.equal(sandbox.terminalRecentLinesContainCompacted("compacted-then-new-prompt", 20), false);
});
