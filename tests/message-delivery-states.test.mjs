import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function loadUnifiedTasksSandbox() {
  const source = readFileSync(new URL("../static/app-unified-tasks.js", import.meta.url), "utf8");
  const sandbox = {
    window: { location: { search: "" } },
    URLSearchParams,
    document: {
      readyState: "complete",
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    escapeHtml: (value) =>
      String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;"),
    setTimeout,
    clearTimeout,
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
}

function loadTerminalDialogsFns() {
  const source = readFileSync(new URL("../static/terminal-dialogs.js", import.meta.url), "utf8");
  const start = source.indexOf("function terminalMessageDeliveryState(");
  const end = source.indexOf("function terminalCollaborationBrief(");
  assert.ok(start >= 0 && end > start, "missing delivery summary functions in terminal-dialogs.js");
  const ctx = {};
  vm.runInNewContext(source.slice(start, end), ctx);
  return ctx;
}

test("unifiedDeliveryStatus maps all 6 canonical delivery states with anti-duplicate-resend copy", () => {
  const sandbox = loadUnifiedTasksSandbox();
  const { unifiedDeliveryStatus } = sandbox.WebClxUnifiedTasksRuntime;

  assert.equal(unifiedDeliveryStatus({ status: "queued" }), "等待发送");
  assert.equal(unifiedDeliveryStatus({ status: "pending" }), "等待发送");
  assert.equal(unifiedDeliveryStatus({ status: "dispatching" }), "正在发送");
  assert.equal(unifiedDeliveryStatus({ status: "sending" }), "正在发送");
  assert.equal(
    unifiedDeliveryStatus({ status: "pending_confirmation" }),
    "已提交，待确认接收（请勿重复发送）",
  );
  assert.equal(
    unifiedDeliveryStatus({ status: "submitted_pending_confirmation" }),
    "已提交，待确认接收（请勿重复发送）",
  );
  assert.equal(unifiedDeliveryStatus({ status: "confirmed" }), "已确认接收");
  assert.equal(
    unifiedDeliveryStatus({ status: "submitted_unverifiable" }),
    "已提交，暂无法核验（请勿盲目重发）",
  );
  assert.equal(
    unifiedDeliveryStatus({ status: "unknown" }),
    "结果未知，暂无法核验（请勿盲目重发）",
  );
  assert.equal(unifiedDeliveryStatus({ status: "failed" }), "发送失败");
});

test("renderDeliveryDiagnosticsHtml renders collapsible diagnostic details with XSS escaping", () => {
  const sandbox = loadUnifiedTasksSandbox();
  const { renderDeliveryDiagnosticsHtml } = sandbox.WebClxUnifiedTasksRuntime;

  assert.equal(renderDeliveryDiagnosticsHtml({ taskId: "t1", status: "queued" }), "");

  const html = renderDeliveryDiagnosticsHtml({
    taskId: "t-cb-1",
    deliveryId: "dlv-123456",
    terminalName: "webClx_46<script>",
    agent: "CodeBuddy",
    status: "confirmed",
    writeStatus: "成功",
    nativeReceipt: "已确认",
    sendElapsedMs: 86,
    confirmElapsedMs: 742,
    duplicateCount: 0,
  });

  assert.match(html, /<details class="delivery-diagnostics-details"><summary>投递诊断详情<\/summary>/);
  assert.match(html, /<dt>消息编号<\/dt><dd class="mono-text">dlv-123456<\/dd>/);
  assert.match(html, /<dt>目标终端<\/dt><dd class="mono-text">webClx_46&lt;script&gt;<\/dd>/);
  assert.match(html, /<dt>智能体<\/dt><dd class="mono-text">CodeBuddy<\/dd>/);
  assert.match(html, /<dt>终端写入<\/dt><dd class="mono-text">成功<\/dd>/);
  assert.match(html, /<dt>原生记录<\/dt><dd class="mono-text">已确认<\/dd>/);
  assert.match(html, /<dt>发送耗时<\/dt><dd class="mono-text">86 ms<\/dd>/);
  assert.match(html, /<dt>确认耗时<\/dt><dd class="mono-text">742 ms<\/dd>/);
  assert.match(html, /<dt>重复记录<\/dt><dd class="mono-text">0<\/dd>/);
  assert.doesNotMatch(html, /<script>/);

  // Missing fields for queued (with delivery_id) & unknown normalized via normalizeUnifiedPasteTask
  const { normalizeUnifiedPasteTask } = sandbox.WebClxUnifiedTasksRuntime;
  const queuedTask = normalizeUnifiedPasteTask({ id: "123", due_at: 1, status: "queued", delivery_id: "a" });
  const queuedHtml = renderDeliveryDiagnosticsHtml(queuedTask);
  assert.match(queuedHtml, /<dt>终端写入<\/dt><dd class="mono-text">等待写入<\/dd>/);
  assert.match(queuedHtml, /<dt>原生记录<\/dt><dd class="mono-text">待发送<\/dd>/);
  assert.match(queuedHtml, /<dt>发送耗时<\/dt><dd class="mono-text">-<\/dd>/);
  assert.match(queuedHtml, /<dt>重复记录<\/dt><dd class="mono-text">未统计<\/dd>/);

  const unknownTask = normalizeUnifiedPasteTask({ id: "124", due_at: 1, status: "unknown" });
  const unknownHtml = renderDeliveryDiagnosticsHtml(unknownTask);
  assert.match(unknownHtml, /<dt>终端写入<\/dt><dd class="mono-text">不确定<\/dd>/);
  assert.match(unknownHtml, /<dt>原生记录<\/dt><dd class="mono-text">未知<\/dd>/);
  assert.match(unknownHtml, /<dt>重复记录<\/dt><dd class="mono-text">未统计<\/dd>/);
});

test("terminalMessageDeliveryState & summary distinguish confirmed, pending_confirmation, submitted_unverifiable, and failed", () => {
  const fns = loadTerminalDialogsFns();
  assert.equal(fns.terminalMessageDeliveryState({ submitted: true, status: "confirmed" }), "confirmed");
  assert.equal(fns.terminalMessageDeliveryState({ submitted: true, status: "submitted_unverifiable" }), "submitted_unverifiable");
  assert.equal(fns.terminalMessageDeliveryState({ submitted: false, status: "pending" }), "pending_confirmation");
  assert.equal(fns.terminalMessageDeliveryState({ submitted: false }), "unconfirmed");
  assert.equal(fns.terminalMessageDeliveryState({ error: "timeout" }), "failed");

  const summary = fns.terminalMessageSummary([
    { id: "s1", name: "CB-1", submitted: true, status: "confirmed" },
    { id: "s2", name: "CB-2", submitted: false, status: "pending" },
    { id: "s3", name: "Shell-3", submitted: true, status: "submitted_unverifiable" },
    { id: "s4", name: "Err-4", error: "agent exited" },
  ]);
  assert.equal(summary.confirmed, 1);
  assert.equal(summary.failed, 1);
  assert.match(summary.text, /已提交，等待确认（请勿重复发送）：CB-2/);
  assert.match(summary.text, /已提交，暂无法核验（请勿盲目重发）：Shell-3/);
  assert.match(summary.text, /失败：Err-4（agent exited）/);
});
