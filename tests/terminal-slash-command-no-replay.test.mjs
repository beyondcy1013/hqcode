import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const commonSource = readFileSync(new URL("../static/terminal-common.js", import.meta.url), "utf8");
const mobileKeysSource = readFileSync(new URL("../static/terminal-mobile-keys.js", import.meta.url), "utf8");

function createMobileKeysHarness({ requestJsonImpl, sendToSessionImpl, sendDirectImpl } = {}) {
  const directInputs = [];
  const sessionInputs = [];
  const statuses = [];
  const warnings = [];

  const context = vm.createContext({
    state: {
      activeSessionId: "s_active",
      terminalSlashCommands: [],
      mobileKeyboardOpen: false,
    },
    mobileKeySendQueue: Promise.resolve(),
    MOBILE_KEY_SEQUENCES: { enter: "\r" },
    MOBILE_SLASH_COMMAND_ENTER_DELAY_MS: 0,
    MOBILE_SLASH_COMMAND_CONFIRM_DELAY_MS: 0,
    mobileKeyDelayMs: (v, fallback) => Number(v) || fallback || 0,
    waitForMobileKeyDelay: async () => {},
    focusTerminalAfterSoftKeyboardInput: () => {},
    sendTerminalInput: (data, opts) => {
      directInputs.push({ data, opts });
      return sendDirectImpl ? sendDirectImpl(data, opts) : true;
    },
    sendTerminalInputToSession: (data, sid) => {
      sessionInputs.push({ data, sid });
      return sendToSessionImpl ? sendToSessionImpl(data, sid) : true;
    },
    updateStatus: (msg, tone) => statuses.push({ msg, tone }),
    requestJson: requestJsonImpl,
    console: {
      warn: (...args) => warnings.push(args),
      log: () => {},
      error: () => {},
    },
    document: { getElementById: () => null },
    window: { setTimeout },
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    Promise,
    Number,
    String,
    Boolean,
    Error,
  });

  vm.runInContext(
    `${mobileKeysSource}\nwindow.__getQueue = () => mobileKeySendQueue;`,
    context,
  );

  return {
    state: context.state,
    directInputs,
    sessionInputs,
    statuses,
    warnings,
    async send(cmd, opts = {}) {
      const ok = context.sendSlashCommand(cmd, opts);
      await context.window.__getQueue();
      return ok;
    },
    enqueue(cmd, opts = {}) {
      return context.sendSlashCommand(cmd, opts);
    },
    async flush() {
      await context.window.__getQueue();
    },
  };
}

test("sendSlashCommand does NOT replay to direct PTY when HTTP response is lost (network failure)", async () => {
  const calls = [];
  const h = createMobileKeysHarness({
    requestJsonImpl: async (url, opts) => {
      calls.push({ url, opts });
      throw new TypeError("Failed to fetch");
    },
  });

  const accepted = await h.send("/compact");
  assert.equal(accepted, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "/api/terminal/sessions/s_active/slash-command");
  assert.equal(h.directInputs.length, 0, "lost response must not replay command to active PTY");
  assert.equal(h.sessionInputs.length, 0, "lost response must not replay command to target session PTY");
  assert.equal(h.statuses.length, 1);
  assert.equal(h.statuses[0].tone, "warn");
  assert.match(h.statuses[0].msg, /阻止重复输入/);
});

test("sendSlashCommand does NOT replay on HTTP 502 server error or ok=false / ok='false' responses", async () => {
  const h502 = createMobileKeysHarness({
    requestJsonImpl: async () => {
      const err = new Error("Bad Gateway");
      err.status = 502;
      throw err;
    },
  });
  await h502.send("/compact", { sessionId: "s_target" });
  assert.equal(h502.directInputs.length, 0);
  assert.equal(h502.sessionInputs.length, 0);
  assert.equal(h502.statuses[0]?.tone, "warn");

  for (const okValue of [false, "false", "true", 1]) {
    const hNotTrue = createMobileKeysHarness({
      requestJsonImpl: async () => ({ ok: okValue, error: "not boolean true" }),
    });
    await hNotTrue.send("/status");
    assert.equal(hNotTrue.directInputs.length, 0, `ok=${JSON.stringify(okValue)} must not fallback`);
    assert.equal(hNotTrue.sessionInputs.length, 0);
    assert.equal(hNotTrue.statuses[0]?.tone, "warn");
    assert.match(hNotTrue.statuses[0]?.msg || "", /not boolean true/);
  }
});

test("sendSlashCommand falls back once strictly via frozen targetSessionId on HTTP 404 or 405", async () => {
  for (const status of [404, 405]) {
    const h = createMobileKeysHarness({
      requestJsonImpl: async () => {
        const err = new Error(`HTTP ${status}`);
        err.status = status;
        throw err;
      },
    });
    await h.send("/compact");
    assert.equal(h.directInputs.length, 0, "must route strictly through sendTerminalInputToSession when targetSessionId is frozen");
    assert.deepEqual(
      h.sessionInputs,
      [
        { data: "/compact", sid: "s_active" },
        { data: "\r", sid: "s_active" },
        { data: "\r", sid: "s_active" },
      ],
      `HTTP ${status} should fall back once strictly to frozen sessionId`,
    );
  }
});

test("switching active terminal A -> B during 404/405 fallback for /status does NOT leak input to terminal B", async () => {
  let seenUrls = [];
  let h;
  h = createMobileKeysHarness({
    requestJsonImpl: async (url) => {
      seenUrls.push(url);
      // User switches active terminal from A to B while the slash-command request is in flight.
      h.state.activeSessionId = "s_B";
      const err = new Error("Not Found");
      err.status = 404;
      throw err;
    },
  });
  h.state.activeSessionId = "s_A";

  await h.send("/status");
  assert.deepEqual(seenUrls, ["/api/terminal/sessions/s_A/slash-command"]);
  assert.equal(h.directInputs.length, 0, "switched active terminal B must never receive direct input");
  assert.deepEqual(h.sessionInputs, [
    { data: "/status", sid: "s_A" },
    { data: "\r", sid: "s_A" },
    { data: "\r", sid: "s_A" },
  ]);
});

test("disconnected target session mid-fallback stops immediately without sending trailing Enters", async () => {
  let attempt = 0;
  const h = createMobileKeysHarness({
    requestJsonImpl: async () => {
      const err = new Error("Not Found");
      err.status = 404;
      throw err;
    },
    sendToSessionImpl: () => {
      attempt += 1;
      // Command body succeeds, first Enter fails (socket disconnected).
      return attempt < 2;
    },
  });

  await assert.rejects(() => h.send("/status"), /在提交斜杠命令前已断开/);
  assert.deepEqual(h.sessionInputs, [
    { data: "/status", sid: "s_active" },
    { data: "\r", sid: "s_active" },
  ]);
  assert.equal(h.directInputs.length, 0);
});

test("empty activeSessionId rejects /status synchronously and zero-writes even if terminal B activates before queue drain", async () => {
  let requestCalls = 0;
  const h = createMobileKeysHarness({
    requestJsonImpl: async () => {
      requestCalls += 1;
      return { ok: true };
    },
  });
  h.state.activeSessionId = "";

  const accepted = h.enqueue("/status");
  assert.equal(accepted, false);
  assert.equal(h.statuses.length, 1);
  assert.equal(h.statuses[0].tone, "warn");
  assert.match(h.statuses[0].msg, /无可用目标终端/);

  h.state.activeSessionId = "s_B";
  await h.flush();
  assert.equal(requestCalls, 0);
  assert.equal(h.directInputs.length, 0);
  assert.equal(h.sessionInputs.length, 0);
});

test("terminal-common.js requestJson attaches HTTP status onto thrown error", async () => {
  for (const code of [404, 502]) {
    const ctx = vm.createContext({
      window: { localStorage: { getItem: () => null, setItem() {} } },
      fetch: async () => ({
        ok: false,
        status: code,
        text: async () => `err ${code}`,
      }),
      Error,
      Promise,
    });
    vm.runInContext(commonSource, ctx);
    await assert.rejects(
      () => ctx.requestJson("/api/test"),
      (err) => err instanceof ctx.Error && err.status === code && err.message === `err ${code}`,
    );
  }
});
