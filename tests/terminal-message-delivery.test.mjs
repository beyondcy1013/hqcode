import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const webclxMessageScript = fileURLToPath(new URL(
  "../.codex/skills/webclx-terminal-message/scripts/send_terminal_message.py",
  import.meta.url,
));
const scripts = [webclxMessageScript];
const builtinWebclxMessageScript = fileURLToPath(new URL(
  "../builtin-skills/webclx-terminal-message/scripts/send_terminal_message.py",
  import.meta.url,
));

const terminalRs = readFileSync(fileURLToPath(new URL("../src/terminal.rs", import.meta.url)), "utf8");
const terminalManagerRs = readFileSync(
  fileURLToPath(new URL("../src/terminal/manager.rs", import.meta.url)),
  "utf8",
);
const terminalRoutesRs = readFileSync(
  fileURLToPath(new URL("../src/routes/terminal.rs", import.meta.url)),
  "utf8",
);
const messageLedgerRs = readFileSync(
  fileURLToPath(new URL("../src/terminal/manager/message_ledger.rs", import.meta.url)),
  "utf8",
);
const codexTaskScript = readFileSync(
  "/home/root/.codex/skills/webclx-codex-task/scripts/webclx_codex_task.py",
  "utf8",
);

const verifyPollMs = Number(
  terminalRs.match(/TERMINAL_MESSAGE_VERIFY_POLL_MS:\s*u64\s*=\s*(\d+)/)?.[1],
);
const verifyPollCount = Number(
  terminalRs.match(/TERMINAL_MESSAGE_VERIFY_POLLS:\s*usize\s*=\s*(\d+)/)?.[1],
);
assert.ok(verifyPollMs * verifyPollCount >= 1500, "rollout verification must allow at least 1.5s");
assert.match(
  terminalManagerRs,
  /thread::sleep\(terminal_message_paste_settle_delay\(&data,\s*bracketed_paste\)\)/,
  "verified bracketed paste must settle before the first submit key",
);
assert.match(terminalRs, /"renamed_target": sent\.renamed_target/);
assert.match(terminalRs, /"current_terminal_name": sent\.current_terminal_name/);
assert.match(
  terminalRoutesRs,
  /"\/api\/terminal\/sessions\/\{session_id\}\/enter"[\s\S]*post\(terminal::send_session_enter\)/,
  "the quick-menu Enter behavior must be exposed through a dedicated API",
);
assert.match(
  terminalRs,
  /const TERMINAL_MESSAGE_SEND_TIMEOUT_SECS: u64 = 10;/,
  "the send phase must have an explicit 10s ownership boundary",
);
assert.match(
  terminalRs,
  /TERMINAL_MESSAGE_SEND_TIMEOUT_SECS[\s\S]*terminal_manager\.send_session_message\([\s\S]*terminal_message_send_timed_out = true/,
  "a send-phase timeout must retain the delivery claim",
);
assert.match(
  terminalRs,
  /if terminal_message_send_timed_out[\s\S]*"status":\s*"in_flight"[\s\S]*"status":\s*status/,
  "send timeout must report in_flight while claim=false without rollout evidence stays pending",
);
assert.doesNotMatch(
  terminalRs,
  /"deduplicated": true[\s\S]{0,300}"submitted": true/,
  "claim=false must not be reported as a confirmed submission",
);
assert.match(
  terminalRs,
  /pub async fn get_session_message_delivery\([\s\S]*terminal_manager[\s\S]{0,50}terminal_message_delivery_status\(/,
  "delivery status must be queryable without releasing its claim",
);
assert.match(
  terminalRoutesRs,
  /"\/api\/terminal\/sessions\/\{session_id\}\/message-delivery"[\s\S]*get\(terminal::get_session_message_delivery\)/,
  "message delivery status route must be registered",
);
assert.match(
  terminalManagerRs,
  /pub fn claim_terminal_message_delivery\([\s\S]*data: &str,[\s\S]*terminal_message_delivery_digest\(data\)/,
  "delivery claims must bind session, delivery id and body digest",
);
assert.match(
  terminalManagerRs,
  /pub fn terminal_message_delivery_status\([\s\S]*ensure_no_conflict\([\s\S]*\)\?;/,
  "the same delivery id with different content must return a conflict",
);
assert.match(
  terminalRs,
  /pub async fn send_session_enter\([\s\S]*send_session_enter_key\(&session_id_for_send\)/,
  "the Enter API must invoke the same semantic key path as the soft keyboard",
);
assert.match(
  terminalRs,
  /pub async fn send_session_enter\([\s\S]*terminal_message_paste_settle_delay\(&delivery_id, true\)[\s\S]*sleep\(paste_settle_delay\)/,
  "the separate Enter API must preserve the bracketed-paste settle window",
);
assert.match(
  terminalRs,
  /send_session_enter_key\(&session_id\)/,
  "unconfirmed terminal messages must retry through the semantic soft-keyboard Enter path",
);
assert.match(
  terminalManagerRs,
  /pub fn send_session_enter_key\(&self, session_id: &str\)[\s\S]*send_tmux_enter_key\(session_id\)/,
  "semantic Enter retries must use tmux C-m instead of another raw PTY newline",
);
const managerMessageSource = terminalManagerRs.slice(
  terminalManagerRs.indexOf("pub fn send_session_message("),
  terminalManagerRs.indexOf("pub fn claim_terminal_message_delivery(", terminalManagerRs.indexOf("pub fn send_session_message(")),
);
assert.match(
  managerMessageSource,
  /for index in 0\.\.submit_enters[\s\S]*send_session_enter_key\(&session_id\)/,
  "the unified message sender must submit through the semantic Enter path",
);
assert.doesNotMatch(
  managerMessageSource,
  /send_session_input_direct_or_backend\(&session_id, "\\r"\.to_string\(\)\)/,
  "the unified message sender must not submit with a raw PTY CR",
);
assert.match(codexTaskScript, /"bracketed_paste": True/);
assert.match(codexTaskScript, /"verify_submission": True/);
assert.match(codexTaskScript, /"delivery_id":/);
assert.match(codexTaskScript, /submitted[\s\S]*RuntimeError/);

assert.match(
  messageLedgerRs,
  /fn try_claim[\s\S]*DeliveryState::Confirmed \| DeliveryState::Unconfirmed[\s\S]*Ok\(false\)/,
  "try_claim 必须同时拒绝 Confirmed 与 Unconfirmed 记录：正文已注入过终端，重试不能重新灌入正文 / try_claim must reject re-claiming both Confirmed and Unconfirmed records",
);
assert.match(
  messageLedgerRs,
  /unconfirmed_record_blocks_reclaim_but_failed_can_retry/,
  "账本必须覆盖 Unconfirmed 拒绝重领、Failed 可重试的单测 / the ledger must have a unit test covering Unconfirmed blocking re-claim while Failed can retry",
);
assert.match(
  terminalManagerRs,
  /pub fn session_agent_rollout_verifiable\(&self, session_id: &str\) -> bool[\s\S]*session_agent_rollout_history\(session_id\)/,
  "manager 必须提供 session_agent_rollout_verifiable 以判断终端是否存在 rollout 投递证据面 / manager must expose session_agent_rollout_verifiable to detect terminals without rollout evidence",
);
assert.match(
  terminalManagerRs,
  /fn terminal_message_delivery_status[\s\S]*session_agent_rollout_verifiable[\s\S]*"submitted_unverifiable"/,
  "无 rollout 证据面的终端上已有投递记录必须上报 submitted_unverifiable 而不是永远 pending / a recorded delivery on a terminal without rollout evidence must report submitted_unverifiable",
);
assert.match(
  terminalRs,
  /let rollout_verifiable = rollout_history\.is_some\(\)/,
  "send 闭包必须一次读取 rollout 历史并据此判定证据面是否存在 / the send closure must derive rollout evidence availability from a single history read",
);
assert.match(
  terminalRs,
  /if rollout_verifiable \{[\s\S]*wait_for_terminal_message_delivery[\s\S]*\} else \{[\s\S]*submitted = true;[\s\S]*mark_terminal_message_unconfirmed/,
  "无 rollout 证据面时必须跳过 rollout 轮询与 Enter 重试循环，直接标记 unconfirmed 并视为已送达 / terminals without rollout evidence must skip the Enter retry loop, mark unconfirmed, and report delivered",
);
assert.match(
  terminalRs,
  /"status": if submitted[\s\S]*"submitted_unverifiable"[\s\S]*"confirmed"[\s\S]*"pending"/,
  "最终 status 必须区分 confirmed / submitted_unverifiable / pending 三种情况 / the final status must distinguish confirmed, submitted_unverifiable and pending",
);
assert.match(
  terminalRs,
  /let submitted = matches!\(status, "confirmed" \| "submitted_unverifiable"\)/,
  "去重分支必须把 submitted_unverifiable 也视为已送达，避免编译回调 worker 无限重试 / the deduplicated branch must treat submitted_unverifiable as delivered",
);

function dryRun(script, ...extraArgs) {
  const result = spawnSync(
    "python3",
    [
      script,
      "--target",
      "target-terminal",
      "--from",
      "sender-terminal",
      "--message",
      "reliable terminal message",
      "--dry-run",
      ...extraArgs,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function sendAgainstMock(script, responseBody, options = {}) {
  let receivedPayload = null;
  let receivedHeaders = null;
  const receivedRequests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      receivedPayload = body ? JSON.parse(body) : null;
      receivedHeaders = request.headers;
      response.writeHead(200, { "Content-Type": "application/json" });
      if (request.method === "GET" && request.url.startsWith("/api/terminal/sessions?")) {
        response.end(JSON.stringify(
          options.sessionsResponse ?? {
            sessions: [
              { id: "sender-terminal", name: "sender-terminal", path: "tools/webClx" },
              { id: "target-terminal", name: "target-terminal", path: "tools/webClx" },
            ],
          },
        ));
        return;
      }
      receivedRequests.push({ url: request.url, payload: receivedPayload });
      response.end(JSON.stringify(
        request.url === "/api/terminal/sessions/message"
          ? (options.messageResponse ?? { ok: true, session_id: "target-session", terminal_name: "target-terminal" })
          : responseBody,
      ));
    });
  });
  await new Promise((resolve) => server.listen(0, options.listenHost ?? "127.0.0.1", resolve));
  const { port } = server.address();

  const result = await new Promise((resolve) => {
    const child = spawn("python3", [
      script,
      "--target",
      "target-terminal",
      "--from",
      "sender-terminal",
      "--message",
      "reliable terminal message",
      "--base-url",
      `http://${options.baseHost ?? "127.0.0.1"}:${port}`,
    ], { env: { ...process.env, ...options.env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  await new Promise((resolve) => server.close(resolve));
  return { ...result, receivedPayload, receivedHeaders, receivedRequests };
}

async function dryRunWithReplyPreflight(script) {
  const server = createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({
      sessions: [{ id: "sender-session", name: "sender-terminal", path: "project" }],
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const result = await new Promise((resolve) => {
    const child = spawn("python3", [
      script,
      "--target",
      "target-terminal",
      "--from",
      "sender-terminal",
      "--message",
      "reply requested",
      "--request-reply",
      "--base-url",
      baseUrl,
      "--reply-base-url",
      `${baseUrl}/`,
      "--dry-run",
    ]);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  await new Promise((resolve) => server.close(resolve));
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function sendWithAgentDiscovery(script, { agent, target = "", startIfNeeded = false }) {
  const requests = [];
  let started = false;
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      const payload = body ? JSON.parse(body) : null;
      requests.push({ method: request.method, url: request.url, payload });
      response.writeHead(200, { "Content-Type": "application/json" });
      if (request.method === "GET" && request.url === "/api/terminal/sessions?all=true") {
        response.end(JSON.stringify({
          sessions: [
            {
              id: "sender-terminal",
              name: "sender-terminal",
              path: "project",
              display_path: "/workspace/project",
              connected: true,
            },
            {
              id: "session-1",
              name: "discovered-terminal",
              path: "project",
              display_path: "/workspace/project",
              connected: true,
              activity_agent: startIfNeeded && !started ? null : agent[0].toUpperCase() + agent.slice(1),
            },
          ],
        }));
        return;
      }
      if (request.url === "/api/terminal/auto-typed-input") {
        started = true;
        response.end(JSON.stringify({ data: `${agent}\n` }));
        return;
      }
      response.end(JSON.stringify({ ok: true, submitted: true, submit_attempts: 1 }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const args = [
    script,
    "--agent",
    agent,
    "--from",
    "sender-terminal",
    "--message",
    "agent discovery message",
    "--base-url",
    `http://127.0.0.1:${port}`,
  ];
  if (target) args.push("--target", target);
  if (startIfNeeded) args.push("--start-if-needed", "--agent-start-timeout", "3");
  const result = await new Promise((resolve) => {
    const child = spawn("python3", args);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  await new Promise((resolve) => server.close(resolve));
  return { ...result, requests };
}

async function observeRedirectedLocalToken(script, tokenPath) {
  let redirectedHeaders = null;
  const destination = createServer((request, response) => {
    redirectedHeaders = request.headers;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ sessions: [] }));
  });
  await new Promise((resolve) => destination.listen(0, "127.0.0.1", resolve));
  const destinationUrl = `http://127.0.0.1:${destination.address().port}/redirected`;

  const redirector = createServer((_request, response) => {
    response.writeHead(302, { Location: destinationUrl });
    response.end();
  });
  await new Promise((resolve) => redirector.listen(0, "127.0.0.1", resolve));

  const result = await new Promise((resolve) => {
    const child = spawn("python3", [
      script,
      "--target",
      "target-terminal",
      "--from",
      "sender-terminal",
      "--message",
      "redirect safety check",
      "--base-url",
      `http://127.0.0.1:${redirector.address().port}`,
    ], {
      env: { ...process.env, WEBCLX_LOCAL_TOKEN_FILE: tokenPath },
    });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stderr }));
  });

  await new Promise((resolve) => redirector.close(resolve));
  await new Promise((resolve) => destination.close(resolve));
  return { ...result, redirectedHeaders };
}

for (const script of scripts) {
  const payload = dryRun(script);
  assert.equal(payload.submit_enters, 1, `${script} should start with one Enter`);
  assert.equal(payload.bracketed_paste, true, `${script} should frame prompt text`);
  assert.equal(payload.verify_submission, true, `${script} should verify rollout delivery`);
  assert.equal(payload.delivery_id, payload.data, `${script} should verify the exact prompt`);

  const insertOnlyPayload = dryRun(script, "--no-enter");
  assert.equal(insertOnlyPayload.submit, false);
  assert.equal(insertOnlyPayload.submit_enters, 0);
  assert.equal(insertOnlyPayload.verify_submission, false);

  const multilinePayload = dryRun(
    script,
    "--message",
    "first line\r\nsecond line\nthird line",
  );
  assert.match(multilinePayload.data, /first line second line third line$/);
  assert.doesNotMatch(multilinePayload.data, /[\r\n]/);

  const multilineInsertPayload = dryRun(
    script,
    "--no-enter",
    "--message",
    "first line\nsecond line",
  );
  assert.match(multilineInsertPayload.data, /first line\nsecond line$/);

  const replyPayload = await dryRunWithReplyPreflight(script);
  assert.match(replyPayload.data, /回复端点为 http:\/\/127\.0\.0\.1:\d+/);
  assert.match(replyPayload.data, /目标终端为 sender-terminal/);

  const missingReplyUrl = spawnSync(
    "python3",
    [
      script,
      "--target",
      "target-terminal",
      "--from",
      "sender-terminal",
      "--message",
      "reply requested",
      "--request-reply",
      "--base-url",
      "http://remote-webclx:11111",
      "--dry-run",
    ],
    { encoding: "utf8", env: { ...process.env, WEBCLX_REPLY_URL: "" } },
  );
  assert.equal(missingReplyUrl.status, 1);
  assert.match(missingReplyUrl.stderr, /requires --reply-base-url/i);

  const remoteLoopbackReply = spawnSync(
    "python3",
    [
      script,
      "--target",
      "target-terminal",
      "--from",
      "sender-terminal",
      "--message",
      "reply requested",
      "--request-reply",
      "--base-url",
      "http://remote-webclx:11111",
      "--reply-base-url",
      "http://127.0.0.1:11111",
      "--dry-run",
    ],
    { encoding: "utf8" },
  );
  assert.equal(remoteLoopbackReply.status, 1);
  assert.match(remoteLoopbackReply.stderr, /cannot reply to a loopback/i);

  const failed = await sendAgainstMock(script, {
    ok: true,
    submitted: false,
    submit_attempts: 4,
  });
  assert.equal(failed.status, 1, `${script} must fail when rollout delivery is unconfirmed`);
  assert.match(failed.stderr, /not confirmed/i);
  const postRequests = failed.receivedRequests.filter(
    (request) => !request.url.startsWith("/api/terminal/sessions?"),
  );
  assert.deepEqual(
    postRequests.map((request) => request.url),
    [
      "/api/terminal/sessions/message",
      "/api/terminal/sessions/target-session/enter",
    ],
    `${script} must inject the message before invoking the quick-menu Enter API`,
  );
  assert.equal(postRequests[0].payload.submit, false);
  assert.equal(postRequests[0].payload.submit_enters, 0);
  assert.equal(postRequests[0].payload.verify_submission, false);
  assert.deepEqual(postRequests[1].payload, {
    submit_enters: 1,
    verify_submission: true,
    delivery_id: postRequests[0].payload.data,
  });

  const delivered = await sendAgainstMock(script, {
    ok: true,
    submitted: true,
    submit_attempts: 1,
  });
  assert.equal(delivered.status, 0, delivered.stderr);
  assert.equal(delivered.receivedRequests[1].url, "/api/terminal/sessions/target-session/enter");

  const renamed = await sendAgainstMock(
    script,
    { ok: true, submitted: true, submit_attempts: 1 },
    {
      messageResponse: {
        ok: true,
        session_id: "target-session",
        terminal_name: "new-terminal",
        renamed_target: true,
        current_terminal_name: "new-terminal",
      },
    },
  );
  assert.equal(renamed.status, 0, renamed.stderr);
  assert.match(renamed.stderr, /is now|终端已改名/);
  assert.match(renamed.stderr, /new-terminal/);
  assert.equal(JSON.parse(renamed.stdout).current_terminal_name, "new-terminal");

  const discovered = await sendWithAgentDiscovery(script, { agent: "codex" });
  assert.equal(discovered.status, 0, discovered.stderr);
  const discoveredMessage = discovered.requests.find(
    (request) => request.url === "/api/terminal/sessions/message",
  );
  assert.equal(discoveredMessage.payload.target, "session-1");
  assert.equal(
    discovered.requests.some((request) => request.url === "/api/terminal/auto-typed-input"),
    false,
  );

  const started = await sendWithAgentDiscovery(script, {
    agent: "claude",
    target: "discovered-terminal",
    startIfNeeded: true,
  });
  assert.equal(started.status, 0, started.stderr);
  const startRequest = started.requests.find(
    (request) => request.url === "/api/terminal/auto-typed-input",
  );
  assert.deepEqual(startRequest.payload, {
    session_id: "session-1",
    command_line: "claude",
  });
  const startedMessage = started.requests.find(
    (request) => request.url === "/api/terminal/sessions/message",
  );
  assert.equal(startedMessage.payload.target, "session-1");
}

const tokenDirectory = mkdtempSync(join(tmpdir(), "webclx-terminal-message-token-"));
const tokenPath = join(tokenDirectory, "local-token");
const token = "0123456789abcdef".repeat(4);
writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
try {
  const localDelivery = await sendAgainstMock(
    webclxMessageScript,
    { ok: true, submitted: true },
    { env: { WEBCLX_LOCAL_TOKEN_FILE: tokenPath } },
  );
  assert.equal(localDelivery.status, 0, localDelivery.stderr);
  assert.equal(localDelivery.receivedHeaders["x-webclx-local-token"], token);

  const remoteDelivery = await sendAgainstMock(
    webclxMessageScript,
    { ok: true, submitted: true },
    {
      listenHost: "0.0.0.0",
      baseHost: "127.0.0.2",
      env: {
        WEBCLX_LOCAL_TOKEN_FILE: tokenPath,
        NO_PROXY: "*",
        no_proxy: "*",
      },
    },
  );
  assert.equal(remoteDelivery.status, 0, remoteDelivery.stderr);
  assert.equal(remoteDelivery.receivedHeaders["x-webclx-local-token"], undefined);

  for (const script of [webclxMessageScript, builtinWebclxMessageScript]) {
    const redirected = await observeRedirectedLocalToken(script, tokenPath);
    assert.notEqual(redirected.status, 0, `${script} must reject HTTP redirects`);
    assert.equal(redirected.redirectedHeaders, null, `${script} must not follow HTTP redirects`);
  }
} finally {
  rmSync(tokenDirectory, { recursive: true, force: true });
}

console.log("terminal message delivery tests passed");
