import assert from "node:assert/strict";
import fs from "node:fs";

const terminalSource = ["../src/terminal.rs", "../src/terminal/websocket.rs"]
  .map((file) => fs.readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
const managerSource = fs.readFileSync(
  new URL("../src/terminal/manager.rs", import.meta.url),
  "utf8",
);
const stateStoreSource = fs.readFileSync(
  new URL("../src/terminal/manager/state_store.rs", import.meta.url),
  "utf8",
);
const outputFingerprintSource = fs.readFileSync(
  new URL("../src/terminal/manager/output_fingerprint.rs", import.meta.url),
  "utf8",
);

assert.match(
  terminalSource,
  /derive\(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq\)[\s\S]*struct TerminalOutputObservation \{[\s\S]*fingerprint: Option<u64>,[\s\S]*serde\(skip\)[\s\S]*last_fingerprint_probe_sequence: u64,[\s\S]*last_output_at: u64,[\s\S]*last_viewed_output_at: u64/,
  "terminal output observations must be serializable while probe ordering stays process-local",
);
assert.match(
  terminalSource,
  /struct StoredTerminalRegistry \{[\s\S]*output_observations: HashMap<String, TerminalOutputObservation>/,
  "the terminal registry must persist viewed-output observations",
);
assert.match(
  stateStoreSource,
  /state\.output_observations = registry\.output_observations;[\s\S]*output_observations[\s\S]*retain\(\|session_id,[\s\S]*state\.sessions_by_id\.contains_key\(session_id\)/,
  "restart loading must restore observations only for surviving sessions",
);
assert.match(
  managerSource,
  /fn persist_state\([\s\S]*output_observations: collect_stored_output_observations\(&state\)/,
  "terminal registry persistence must include output observations",
);
assert.match(
  managerSource,
  /fn restore_live_sessions\([\s\S]{0,5000}prepare_restored_output_observation_locked[\s\S]{0,500}arm_attach_replay_output_locked[\s\S]{0,500}state\.live_sessions\.insert/,
  "normal session restore must protect all attach redraw frames before publishing the live session",
);
assert.match(
  managerSource,
  /let attach_baseline_working = initial_snapshot[\s\S]{0,300}terminal_attach_baseline_is_working[\s\S]{0,2500}arm_attach_replay_output_locked\([\s\S]{0,200}attach_baseline_working[\s\S]{0,300}state\.live_sessions\.insert/,
  "a pre-attach working pane must bypass replay protection before the live session is published",
);
assert.match(
  managerSource,
  /arm_output_observations_for_restore_locked\(&mut state\)/,
  "persisted output observations must be armed before deferred restore can race a browser reconnect",
);
const connectionRestoreSource = managerSource.slice(
  managerSource.indexOf("fn get_session("),
  managerSource.indexOf("fn get_or_create_latest("),
);
assert.match(
  connectionRestoreSource,
  /let mut state = crate::lock_or_recover!\(self\.state\.write\(\)\);[\s\S]*prepare_restored_output_observation_locked\([\s\S]*arm_attach_replay_output_locked\([\s\S]*state\s*\.live_sessions\s*\.insert/,
  "a browser reconnect must protect the saved viewed boundary before publishing the live attachment",
);
const shutdownRestoreSource = managerSource.slice(
  managerSource.indexOf("fn restore_shutdown_sessions("),
  managerSource.indexOf("pub fn finalize_output_observations_for_shutdown("),
);
assert.match(
  shutdownRestoreSource,
  /let mut state = crate::lock_or_recover!\(self\.state\.write\(\)\);[\s\S]*prepare_restored_output_observation_locked\([\s\S]*arm_attach_replay_output_locked\([\s\S]*state\.live_sessions\.insert/,
  "explicit shutdown/save restore must protect the pane baseline and attach redraws under the state lock before publishing the live session",
);
assert.match(
  outputFingerprintSource,
  /fn prepare_restored_output_observation_locked\([\s\S]*rebaseline_terminal_output_locked\([\s\S]*rebaseline_after_restore = true/,
  "restore rebaselining must preserve the old output timestamp and consume the flag on the first scan",
);
const restoreRebaselineFn = outputFingerprintSource.slice(
  outputFingerprintSource.indexOf("fn prepare_restored_output_observation_locked"),
  outputFingerprintSource.indexOf("fn mark_session_output_viewed_locked"),
);
assert.doesNotMatch(
  restoreRebaselineFn,
  /observe_terminal_output_locked/,
  "restore rebaselining must not advance last_output_at for a restart-only redraw",
);
assert.match(
  managerSource,
  /pub fn mark_session_output_viewed_in_memory\([\s\S]*mark_session_output_viewed_with_persistence\(session_id, false\)[\s\S]*pub fn mark_session_output_viewed\([\s\S]*mark_session_output_viewed_with_persistence\(session_id, true\)/,
  "high-frequency viewed acknowledgements must stay in memory while stable boundaries persist",
);
assert.match(
  terminalSource,
  /output_viewed_mark_interval\.tick\(\)[\s\S]{0,600}manager\.mark_session_output_viewed_in_memory\(&session\.id\)/,
  "the periodic live-output acknowledgement must not write the registry every second",
);
assert.match(
  terminalSource,
  /ClientMessage::Visibility \{ visible \} => \{[\s\S]{0,900}output_visible\.swap\(visible,[\s\S]{0,900}else if was_visible \{[\s\S]{0,500}manager\.mark_session_output_viewed\(&session_id\)/,
  "switching a viewed terminal into the background must persist its latest observation",
);
assert.match(
  terminalSource,
  /'socket_loop: loop \{[\s\S]*\n\s*\}[\s\S]{0,400}if output_visible\.load\([\s\S]{0,400}manager\.mark_session_output_viewed\(&session\.id\)/,
  "disconnecting a visible terminal must persist even after its periodic in-memory acknowledgement cleared the pending flag",
);

console.log("terminal output observation persistence tests passed");
