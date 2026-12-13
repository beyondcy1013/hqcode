import assert from "node:assert/strict";
import test from "node:test";
import {
  buildBaselineFromReport,
  compareBaseline,
  extractFailureSignatures,
  formatDiffSummary,
} from "../scripts/repo-check-baseline.mjs";

function makeReport(failedItems) {
  return {
    commit: "abc123",
    dirty: false,
    started_at_utc: "20261213T000000Z",
    summary: { total: 3, passed: 3 - failedItems.length, failed: failedItems.length },
    commands: failedItems.map((item) => ({
      id: item.id,
      command: `node tests/${item.id}`,
      exit_code: 1,
      log: item.id,
    })),
  };
}

test("extractFailureSignatures distinguishes node:test cases and errors", () => {
  const sigs = extractFailureSignatures(`
TAP version 13
ok 1 - first passes
not ok 2 - button opens modal (12.4ms)
  ---
  error: AssertionError [ERR_ASSERTION]: expected modal to open
  ...
`);
  assert.ok(sigs.some((s) => s.includes("test:button opens modal (<time>)")));
  assert.ok(sigs.some((s) => s.includes("err:AssertionError [ERR_ASSERTION]: expected modal to open")));
});

test("compareBaseline reports zero new failures when failures are identical", () => {
  const logs = new Map([
    ["node/a.test.mjs", "not ok 1 - case one\n"],
    ["node/b.test.mjs", "AssertionError: bad value\n"],
  ]);
  const r = makeReport([{ id: "node/a.test.mjs" }, { id: "node/b.test.mjs" }]);
  const base = buildBaselineFromReport(r, { readLog: (k) => logs.get(k) || "" });
  const curr = buildBaselineFromReport(r, { readLog: (k) => logs.get(k) || "" });
  const diff = compareBaseline(base, curr);
  assert.equal(diff.historicalCount, 2);
  assert.equal(diff.fixedCount, 0);
  assert.equal(diff.addedCount, 0);
  assert.equal(diff.missingCommandsCount, 0);
  assert.equal(diff.remainingCount, 2);
});

test("compareBaseline catches 1 fixed + 1 new failure even when total count is unchanged", () => {
  const baseLogs = new Map([["node/a.test.mjs", "not ok 1 - old failure (5ms)\n"]]);
  const currLogs = new Map([["node/a.test.mjs", "not ok 1 - brand new failure (9ms)\n"]]);

  const base = buildBaselineFromReport(makeReport([{ id: "node/a.test.mjs" }]), {
    readLog: (k) => baseLogs.get(k) || "",
  });
  const curr = buildBaselineFromReport(makeReport([{ id: "node/a.test.mjs" }]), {
    readLog: (k) => currLogs.get(k) || "",
  });

  const diff = compareBaseline(base, curr);
  assert.equal(diff.historicalCount, 1);
  assert.equal(diff.fixedCount, 1);
  assert.equal(diff.addedCount, 1);
  assert.equal(diff.missingCommandsCount, 0);
  assert.equal(diff.remainingCount, 1);

  const summary = formatDiffSummary(diff);
  assert.match(summary, /历史失败：1/);
  assert.match(summary, /本次修复：1/);
  assert.match(summary, /新增失败：1/);
  assert.match(summary, /剩余失败：1/);
  assert.match(summary, /brand new failure/);
});

test("compareBaseline reports 0 remaining and 0 new failures when all resolved with passing command records", () => {
  const baseLogs = new Map([["node/a.test.mjs", "not ok 1 - stale check\n"]]);
  const base = buildBaselineFromReport(makeReport([{ id: "node/a.test.mjs" }]), {
    readLog: (k) => baseLogs.get(k) || "",
  });
  const curr = buildBaselineFromReport({
    commit: "def456",
    dirty: false,
    summary: { total: 1, passed: 1, failed: 0 },
    commands: [{ id: "node/a.test.mjs", command: "node tests/a.test.mjs", exit_code: 0 }],
  });
  const diff = compareBaseline(base, curr);
  assert.equal(diff.fixedCount, 1);
  assert.equal(diff.addedCount, 0);
  assert.equal(diff.missingCommandsCount, 0);
  assert.equal(diff.remainingCount, 0);
});

test("compareBaseline rejects empty or partial reports as missing commands instead of falsely marking fixed", () => {
  const baseLogs = new Map([
    ["node/a.test.mjs", "not ok 1 - failure a\n"],
    ["node/b.test.mjs", "not ok 1 - failure b\n"],
  ]);
  const base = buildBaselineFromReport(
    makeReport([{ id: "node/a.test.mjs" }, { id: "node/b.test.mjs" }]),
    { readLog: (k) => baseLogs.get(k) || "" },
  );

  // Empty report must NOT claim 2 fixed; it must flag 2 missing commands.
  const emptyCurr = buildBaselineFromReport({ commit: "empty", commands: [] });
  const emptyDiff = compareBaseline(base, emptyCurr);
  assert.equal(emptyDiff.fixedCount, 0);
  assert.equal(emptyDiff.unverifiedCount, 2);
  assert.equal(emptyDiff.missingCommandsCount, 2);
  assert.deepEqual(emptyDiff.missingCommands.sort(), ["node/a.test.mjs", "node/b.test.mjs"]);

  // Partial report where only a.test.mjs ran and passed must count 1 fixed, 1 missing/unverified.
  const partialCurr = buildBaselineFromReport({
    commit: "partial",
    commands: [{ id: "node/a.test.mjs", exit_code: 0 }],
  });
  const partialDiff = compareBaseline(base, partialCurr);
  assert.equal(partialDiff.fixedCount, 1);
  assert.equal(partialDiff.unverifiedCount, 1);
  assert.equal(partialDiff.missingCommandsCount, 1);
  assert.deepEqual(partialDiff.missingCommands, ["node/b.test.mjs"]);
});
