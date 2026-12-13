import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const worker = readFileSync(
  new URL(
    "../docs/codex/skills/webclx-rebuild/scripts/compile-worker.sh",
    import.meta.url,
  ),
  "utf8",
);
const operationsRoutes = readFileSync(
  new URL("../src/routes/operations.rs", import.meta.url),
  "utf8",
);
const compileService = readFileSync(
  new URL("../src/compile_service.rs", import.meta.url),
  "utf8",
);

assert.match(
  operationsRoutes,
  /"\/api\/build\/compile\/complete"[\s\S]*compile_service::complete_compile_request/,
  "the operations router must expose the build lifecycle completion endpoint",
);
assert.match(
  compileService,
  /pub async fn complete_compile_request[\s\S]*complete_pending_build_request/,
  "the lifecycle completion endpoint must clear the pending request registry",
);

const notifyFunction = worker.slice(
  worker.indexOf("notify_terminal()"),
  worker.indexOf("notify_terminal_toast()"),
);
assert.match(
  notifyFunction,
  /--arg delivery_id[\s\S]*--arg completed_build_request_id[\s\S]*bracketed_paste:true[\s\S]*verify_submission:true[\s\S]*delivery_id:\$delivery_id[\s\S]*completed_build_request_id:\$completed_build_request_id/,
  "compile callbacks must request bracketed agent-prompt framing and rollout verification",
);
assert.match(
  notifyFunction,
  /jq -e '\.ok == true and \.submitted == true'/,
  "compile callbacks must accept only responses with submitted=true",
);
assert.match(
  notifyFunction,
  /while :[\s\S]*refresh_local_auth_args[\s\S]*curl -fsS/,
  "compile callback retries must refresh the local auth token for every attempt",
);
assert.match(
  worker,
  /TERMINAL_CALLBACK_HTTP_TIMEOUT="\$\{WEBCLX_TERMINAL_CALLBACK_HTTP_TIMEOUT:-45\}"/,
  "one callback HTTP request must outlive the server-side rollout verification budget",
);
assert.match(
  notifyFunction,
  /--max-time "\$TERMINAL_CALLBACK_HTTP_TIMEOUT"/,
  "terminal callbacks must not overlap because the client timed out before verification finished",
);
assert.doesNotMatch(
  notifyFunction,
  /--retry "\$CALLBACK_RETRY_COUNT"/,
  "curl must not reuse one authentication header across a webClx restart",
);

const completionFunction = worker.slice(
  worker.indexOf("notify_build_complete()"),
  worker.indexOf("notify_terminal()"),
);
assert.match(
  worker,
  /CALLBACK_RETRY_COUNT="\$\{WEBCLX_CALLBACK_RETRY_COUNT:-300\}"[\s\S]*CALLBACK_RETRY_MAX_TIME="\$\{WEBCLX_CALLBACK_RETRY_MAX_TIME:-300\}"/,
  "compile callbacks must tolerate the normal webClx self-deployment outage window",
);
assert.match(
  completionFunction,
  /--retry "\$CALLBACK_RETRY_COUNT"[\s\S]*--retry-max-time "\$CALLBACK_RETRY_MAX_TIME"/,
  "build lifecycle completion must use the bounded long callback retry policy",
);
assert.match(
  notifyFunction,
  /callback_attempt=\$\(\(callback_attempt \+ 1\)\)[\s\S]*CALLBACK_RETRY_COUNT[\s\S]*callback_deadline/,
  "terminal callbacks must retry transient HTTP errors while restored sessions come back",
);
assert.match(
  completionFunction,
  /\/api\/build\/compile\/complete/,
  "the build worker must report request completion through a dedicated lifecycle endpoint",
);
assert.match(
  completionFunction,
  /request_id[\s\S]*jq -e[\s\S]*\.ok == true/,
  "the build completion endpoint response must be acknowledged",
);
assert.match(
  worker,
  /WEBCLX_LOCAL_TOKEN_FILE[\s\S]*X-WebClx-Local-Token/,
  "the build worker must authenticate loopback callbacks with the local token",
);
assert.match(
  completionFunction,
  /refresh_local_auth_args[\s\S]*"\$\{LOCAL_AUTH_ARGS\[@\]\}"/,
  "the completion callback must refresh and send local authentication after self-deploy",
);

const deliveryBlock = worker.slice(
  worker.indexOf("notify_request_file()"),
  worker.indexOf("collect_command_path_candidates()"),
);
assert.match(
  deliveryBlock,
  /local [^\n]*\bdelivery_id\b[^\n]*\bfinal_message\b[^\n]*\bfallback_message\b/,
  "the request notification must declare its delivery-scoped variables locally",
);
const completionIndex = deliveryBlock.indexOf('notify_build_complete "$request_id"');
const toastIndex = deliveryBlock.indexOf("notify_terminal_toast");
const promptIndex = deliveryBlock.indexOf('notify_terminal "$notify_target"');
assert.ok(
  completionIndex >= 0 &&
    toastIndex >= 0 &&
    promptIndex >= 0 &&
    completionIndex < toastIndex &&
    toastIndex < promptIndex,
  "build completion, toast, and prompt callbacks must be sent in lifecycle order",
);
const missingTargetReturnMatch = /if \[ -z "\$notify_target" \]; then\s+return 0\s+fi/.exec(
  deliveryBlock,
);
const missingTargetReturnIndex = missingTargetReturnMatch?.index ?? -1;
assert.ok(
  missingTargetReturnIndex < 0 || completionIndex < missingTargetReturnIndex,
  "build completion must not depend on resolving a terminal notification target",
);
assert.doesNotMatch(
  deliveryBlock,
  /wait_terminal_ready/,
  "prompt delivery must not wait for a busy terminal to become idle",
);
assert.match(
  deliveryBlock,
  /notify_terminal "\$notify_target" "\$final_message" "\$delivery_id" "\$request_id"/,
  "the final callback must use a request-scoped delivery marker while preserving the build request id",
);
assert.match(
  deliveryBlock,
  /notify_terminal_unverified "\$notify_target" "\$fallback_message" "\$fallback_delivery_id"/,
  "the unverified retry marker must be explicitly distinct from the final delivery marker",
);
assert.doesNotMatch(
  deliveryBlock,
  /"\$\{request_id\}-fallback"/,
  "fallback delivery must not reuse the legacy marker spelling",
);
assert.match(
  deliveryBlock,
  /notify_lock_dir="\$\{RESOURCE_LOCKS_DIR:-\$run_dir\}"[\s\S]*lock_file="\$notify_lock_dir\/notify-\$lock_key\.lock"/,
  "per-target notification lock must be shared across runs via RESOURCE_LOCKS_DIR",
);
assert.match(
  deliveryBlock,
  /notification_failed=1[\s\S]*return "\$notification_failed"/,
  "callback failures must propagate out of each request notification task",
);
assert.match(
  worker,
  /if \[ "\$notify_status" -ne 0 \]; then[\s\S]*exit 1/,
  "the worker must fail visibly when completion callbacks remain undeliverable",
);
assert.match(
  worker,
  /trap 'handle_worker_signal TERM 143' TERM/,
  "the worker must finalize pending build lifecycle state when systemd stops it",
);
const interruptedRunFunction = worker.slice(
  worker.indexOf("complete_interrupted_run()"),
  worker.indexOf("handle_worker_signal()"),
);
assert.match(
  interruptedRunFunction,
  /run-interrupted-signal[\s\S]*run-finished-at[\s\S]*rm -f "\$ACTIVE_RUN_DIR\/progress\.json"/,
  "interrupted runs must receive terminal run markers and lose live progress",
);
assert.match(
  interruptedRunFunction,
  /\/api\/build\/compile\/complete/,
  "interrupted runs must clear each request from terminal build activity",
);

// Execute the production request-to-payload path; only external IO and run
// metadata lookup are replaced. No real terminal, HTTP server, or child daemon.
function shellFunction(name) {
  const start = worker.indexOf(`${name}() {`);
  assert.ok(start >= 0, `missing function ${name}`);
  const end = worker.indexOf('\n}\n', start);
  assert.ok(end > start, `missing end of ${name}`);
  return worker.slice(start, end + 3);
}
const functions = [
  'notify_terminal', 'notify_terminal_unverified',
  'compile_completion_delivery_id', 'notify_request_file',
  'json_get', 'notification_subject', 'display_clock_time',
].map(shellFunction).join('\n');

function captureProductionCallbacks(mode, requestOverrides = {}, { expectedStatus = 0 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'webclx-callback-'));
  try {
    writeFileSync(join(directory, 'request.json'), JSON.stringify({
      request_id: 'req-1', source_terminal_id: 'fixture-session',
      project: 'fixture', project_dir: directory, project_path: 'fixture',
      request_kind: 'compile', note: 'ordinary request reference req-1',
      ...requestOverrides,
    }));
    writeFileSync(join(directory, 'status-fixture'), '0\n');
    const script = String.raw`
set -euo pipefail
run_dir="$1"
mode="$2"
log_file="$run_dir/worker.log"
request_count=1
BASE_URL=http://fixture.invalid
CALLBACK_RETRY_COUNT=2
CALLBACK_RETRY_MAX_TIME=10
TERMINAL_CALLBACK_HTTP_TIMEOUT=1
refresh_local_auth_args() { LOCAL_AUTH_ARGS=(); }
notify_build_complete() { :; }
notify_terminal_toast() { :; }
request_spec() { cat "$1"; }
spec_key() { cat >/dev/null; printf fixture; }
# Retry timing is not under test. Keep the production retry loop intact.
sleep() { :; }
curl() {
  local payload=""
  while [ "$#" -gt 0 ]; do
    if [ "$1" = '-d' ]; then payload="$2"; shift 2; else shift; fi
  done
  printf '%s\n' "$payload" >>"$run_dir/payloads.jsonl"
  local count
  count=$(wc -l <"$run_dir/payloads.jsonl")
  if [ "$mode" = in_flight_no_fallback ]; then
    printf '%s\n' '{"ok":true,"submitted":false,"status":"in_flight"}'
  elif [ "$mode" = unverified_in_flight_stops ]; then
    if [ "$count" -le 2 ]; then
      printf '%s\n' '{"ok":true,"submitted":false}'
    else
      printf '%s\n' '{"ok":true,"submitted":false,"status":"in_flight"}'
    fi
  elif { [ "$mode" = retry ] && [ "$count" -eq 1 ]; } ||
     { [ "$mode" = fallback ] && [ "$count" -le 2 ]; }; then
    printf '%s\n' '{"ok":true,"submitted":false}'
  else
    printf '%s\n' '{"ok":true,"submitted":true}'
  fi
}
` + functions + '\nnotify_request_file "$run_dir/request.json"\n';
    const result = spawnSync('bash', ['-c', script, 'callback-fixture', directory, mode], {
      encoding: 'utf8', timeout: 10000, killSignal: 'SIGKILL',
    });
    assert.ifError(result.error);
    assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
    const payloadsPath = join(directory, 'payloads.jsonl');
    try {
      return readFileSync(payloadsPath, 'utf8')
        .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch {
      return [];
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const [first] = captureProductionCallbacks('success');
assert.equal(first.target, 'fixture-session');
assert.equal(first.completed_build_request_id, 'req-1');
assert.equal(first.verify_submission, true);
assert.equal(first.delivery_id, '[webclx-callback:complete:req-1]');
assert.ok(first.data.includes(first.delivery_id), 'real body must contain the full evidence marker');
assert.ok(first.data.includes('编译完成'), 'exercise production completion body construction');
const history = ['[state] request req-1 queued', 'please check req-1'];
assert.equal(history.some(text => text.includes(first.delivery_id)), false);
history.push(first.data);
assert.equal(history.filter(text => text.includes(first.delivery_id)).length, 1);

const retry = captureProductionCallbacks('retry');
assert.equal(retry.length, 2);
assert.deepEqual(retry[0], retry[1], 'retry preserves exact payload and evidence marker');
const fallback = captureProductionCallbacks('fallback');
assert.equal(fallback.length, 3);
assert.deepEqual(fallback[0], fallback[1]);
assert.equal(fallback[2].verify_submission, false);
assert.equal(fallback[2].completed_build_request_id, undefined);
assert.ok(fallback[2].data.includes(fallback[2].delivery_id));
assert.equal(fallback[2].data.includes(first.delivery_id), false,
  'unverified fallback must not be evidence for verified completion');
assert.equal(first.data.includes(fallback[2].delivery_id), false);

const [simTask] = captureProductionCallbacks('success', {
  request_kind: 'simulate',
  action_label: '全市场仿真',
});
assert.ok(simTask.data.includes('[from webClx-task-api]'), 'non-compile/deploy tasks use webClx-task-api sender');
assert.ok(simTask.data.includes('全市场仿真完成'), 'semantic action_label is used in completion text');

const pollTask = captureProductionCallbacks('success', {
  request_kind: 'test',
  return_mode: 'poll',
});
assert.equal(pollTask.length, 0, 'poll return_mode suppresses terminal notification callbacks');

const inFlightNoFallback = captureProductionCallbacks(
  'in_flight_no_fallback',
  {},
  { expectedStatus: 1 },
);
assert.equal(
  inFlightNoFallback.length,
  2,
  'in_flight verified attempts must exhaust retries without falling back to an unverified second body',
);
assert.ok(
  inFlightNoFallback.every(
    item => item.verify_submission === true && item.delivery_id === '[webclx-callback:complete:req-1]',
  ),
  'in_flight verified callback must never emit an unverified fallback delivery',
);

const unverifiedInFlightStops = captureProductionCallbacks(
  'unverified_in_flight_stops',
  {},
  { expectedStatus: 1 },
);
assert.equal(
  unverifiedInFlightStops.length,
  3,
  'unverified fallback receiving in_flight must stop immediately after 1 attempt instead of replaying',
);
assert.equal(unverifiedInFlightStops[2].verify_submission, false);
assert.equal(unverifiedInFlightStops[2].delivery_id, '[webclx-callback:unverified:req-1]');

async function testCrossRunNotifyLockSerialization() {
  const root = mkdtempSync(join(tmpdir(), 'webclx-callback-lock-'));
  const locksDir = join(root, 'resource-locks');
  const tracePath = join(root, 'trace.log');
  mkdirSync(locksDir, { recursive: true });
  try {
    const setupRun = (name, reqId) => {
      const runDir = join(root, name);
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'request.json'), JSON.stringify({
        request_id: reqId,
        source_terminal_id: 'shared-session',
        project: 'fixture',
        project_dir: runDir,
        project_path: 'fixture',
        request_kind: 'compile',
        note: `concurrent callback ${reqId}`,
      }));
      writeFileSync(join(runDir, 'status-fixture'), '0\n');
      return runDir;
    };
    const runA = setupRun('run-a', 'req-a');
    const runB = setupRun('run-b', 'req-b');

    const spawnNotifier = (runDir, label) => new Promise((resolve, reject) => {
      const script = String.raw`
set -euo pipefail
run_dir="$1"
label="$2"
RESOURCE_LOCKS_DIR="$3"
trace_file="$4"
log_file="$run_dir/worker.log"
request_count=1
BASE_URL=http://fixture.invalid
CALLBACK_RETRY_COUNT=1
CALLBACK_RETRY_MAX_TIME=10
TERMINAL_CALLBACK_HTTP_TIMEOUT=5
refresh_local_auth_args() { LOCAL_AUTH_ARGS=(); }
notify_build_complete() { :; }
notify_terminal_toast() { :; }
request_spec() { cat "$1"; }
spec_key() { cat >/dev/null; printf fixture; }
curl() {
  printf 'START %s\n' "$label" >>"$trace_file"
  sleep 0.35
  printf 'END %s\n' "$label" >>"$trace_file"
  printf '%s\n' '{"ok":true,"submitted":true}'
}
` + functions + '\nnotify_request_file "$run_dir/request.json"\n';
      const child = spawn('bash', ['-c', script, 'notify-lock-test', runDir, label, locksDir, tracePath], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`timeout waiting for ${label}`));
      }, 10000);
      child.on('error', err => { clearTimeout(timer); reject(err); });
      child.on('close', code => {
        clearTimeout(timer);
        if (code !== 0) reject(new Error(`${label} exited ${code}: ${stderr}`));
        else resolve();
      });
    });

    await Promise.all([
      spawnNotifier(runA, 'a'),
      spawnNotifier(runB, 'b'),
    ]);

    const lines = readFileSync(tracePath, 'utf8').trim().split('\n').filter(Boolean);
    assert.equal(lines.length, 4, `expected 4 trace lines, got: ${lines.join(', ')}`);
    const first = lines[0].split(' ')[1];
    const second = first === 'a' ? 'b' : 'a';
    assert.deepEqual(
      lines,
      [`START ${first}`, `END ${first}`, `START ${second}`, `END ${second}`],
      `callbacks from distinct runs sharing RESOURCE_LOCKS_DIR must not overlap: ${lines.join(', ')}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

await testCrossRunNotifyLockSerialization();

console.log('compile callback contracts and production payload behavior tests passed');
