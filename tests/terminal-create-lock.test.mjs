import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const repoRoot = path.resolve(import.meta.dirname, "..");
const source = fs.readFileSync(path.join(repoRoot, "src/terminal/manager.rs"), "utf8");

test("explicit terminal creation does not hold the manager write lock during backend startup", () => {
  const start = source.indexOf("fn create_session_inner(");
  const end = source.indexOf("\n    fn persist_state(", start);
  assert.notEqual(start, -1, "create_session_inner should remain the explicit-create seam");
  assert.notEqual(end, -1, "create_session_inner should have a bounded source body");

  const body = source.slice(start, end);
  assert.doesNotMatch(
    body,
    /create_session_locked\(/,
    "explicit creation must reserve metadata separately from the backend startup path",
  );
  assert.doesNotMatch(
    body,
    /self\.cleanup_sessions\(Some\(&path\)\);\s*let start_lock/,
    "explicit creation must not probe every active terminal before the common reservation path",
  );
  assert.match(
    body,
    /name_slots_exhausted[\s\S]*next_available_auto_session_name[\s\S]*self\.cleanup_sessions\(Some\(&path\)\)/,
    "name-capacity cleanup must remain available as a rare fallback",
  );
});
