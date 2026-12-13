import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const agyJs = readFileSync(new URL("../static/app-agy-manager.js", import.meta.url), "utf8");
const accountManagerJs = readFileSync(new URL("../static/app-codex-account-manager.js", import.meta.url), "utf8");
const devinJs = readFileSync(new URL("../static/app-devin-manager.js", import.meta.url), "utf8");
const sub2apiJs = readFileSync(new URL("../static/app-sub2api-manager.js", import.meta.url), "utf8");
const authManagerJs = readFileSync(new URL("../static/app-auth-manager.js", import.meta.url), "utf8");

function createStorage() {
  const store = new Map();
  return {
    getItem(k) { return store.has(k) ? store.get(k) : null; },
    setItem(k, v) { store.set(k, String(v)); },
    removeItem(k) { store.delete(k); },
  };
}

function createNode(tag = "div") {
  return {
    tagName: tag.toUpperCase(),
    children: [],
    className: "",
    classList: {
      set: new Set(),
      add(...cls) { cls.forEach((c) => this.set.add(c)); },
      remove(...cls) { cls.forEach((c) => this.set.delete(c)); },
      contains(c) { return this.set.has(c); },
      toggle(c, f) {
        if (f === undefined) {
          if (this.set.has(c)) this.set.delete(c);
          else this.set.add(c);
          return this.set.has(c);
        }
        if (f) this.set.add(c);
        else this.set.delete(c);
        return Boolean(f);
      },
    },
    dataset: {},
    attrs: {},
    listeners: {},
    style: {},
    title: "",
    hidden: false,
    disabled: false,
    _textContent: "",
    _innerHTML: "",
    set textContent(v) {
      this._textContent = String(v ?? "");
      this._innerHTML = this._textContent;
      if (this._textContent === "") this.children = [];
    },
    get textContent() { return this._textContent; },
    set innerHTML(v) {
      this._innerHTML = String(v ?? "");
      this._textContent = this._innerHTML.replace(/<[^>]+>/g, "");
      if (this._innerHTML === "") this.children = [];
    },
    get innerHTML() { return this._innerHTML; },
    insertAdjacentHTML(_pos, html) {
      this._innerHTML += String(html || "");
    },
    replaceChildren(...nodes) { this.children = [...nodes]; if (!nodes.length) this._textContent = ""; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener(name, fn) { this.listeners[name] = fn; },
    querySelectorAll() { return []; },
    querySelector() { return null; },
    remove() {},
  };
}

function functionSource(source, name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  const bodyStart = source.indexOf("{", start);
  let depth = 0;
  for (let i = bodyStart; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    if (source[i] === "}") depth -= 1;
    if (depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`unterminated function ${name}`);
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("AGY quota failure preserves error across load()/paintAgyRows and clears loading quotaAt cell", async () => {
  const oauthErr = "OAuth 刷新请求失败: error sending request for url (https://oauth2.googleapis.com/token)";
  const presetItem = {
    id: "agy-1",
    name: "agy-acct-1",
    email: "u@example.test",
    valid: true,
    disabled: false,
    quota_cache: {
      ok: true,
      quotaSummary: {
        groups: [{ name: "Claude", buckets: [{ bucketId: "claude-5h", window: "5h", remainingFraction: 0.8 }] }],
      },
      models: [],
    },
    quota_cached_at: 1700000000,
    saved_at: 1700000000,
    switch_count: 1,
  };

  let failQuota = true;
  const listEl = createNode("tbody");
  const quotaCellEl = createNode("td");
  const resetCellEl = createNode("td");
  const countdownCellEl = createNode("td");
  const quotaAtCellEl = createNode("td");
  const statusCellEl = createNode("td");
  const quotaAllBtn = createNode("button");
  const statusEl = createNode("div");
  const cellsBySelector = {
    '.agy-quota-cell[data-quota-id="agy-1"]': quotaCellEl,
    '.agy-reset-cell[data-quota-id="agy-1"]': resetCellEl,
    '.agy-countdown-cell[data-quota-id="agy-1"]': countdownCellEl,
    '.agy-quota-at-cell[data-quota-id="agy-1"]': quotaAtCellEl,
    '.agy-col-status[data-status-id="agy-1"]': statusCellEl,
  };
  listEl.querySelector = (sel) => cellsBySelector[sel] || null;

  const doc = {
    createElement: (tag) => createNode(tag),
    getElementById: (id) => {
      if (id === "agy-preset-list") return listEl;
      if (id === "agy-status") return statusEl;
      if (id === "agy-quota-all") return quotaAllBtn;
      if (id === "agy-editor-panel") return { hidden: true };
      return null;
    },
  };
  const win = {
    formatAccountRefreshedTime: () => "刚刚 11-23 12:00:00",
    addEventListener() {},
  };
  const context = vm.createContext({
    console,
    document: doc,
    window: win,
    CSS: { escape: (v) => v },
    sessionStorage: createStorage(),
    localStorage: createStorage(),
    setTimeout,
    Date,
    Map,
    Set,
    Array,
    JSON,
    createPresetActionMenu: () => createNode("button"),
    fetch: async (url) => {
      if (url === "/api/agy/presets") {
        return { ok: true, status: 200, json: async () => [presetItem] };
      }
      if (url === "/api/agy/presets/agy-1/quota") {
        if (failQuota) {
          return { ok: true, status: 200, json: async () => ({ ok: false, error: oauthErr }) };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ ok: true, quotaSummary: presetItem.quota_cache.quotaSummary, models: [] }),
        };
      }
      if (url === "/api/agy/options") {
        return { ok: true, status: 200, json: async () => ({ dangerous: false, autoEdits: false }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  vm.runInContext(agyJs, context);

  // 1. Trigger quotaAll while /quota fails -> must count failure & persist error
  const summary = await win.agyManager.quotaAll();
  assert.equal(summary.failed, 1);
  assert.equal(summary.succeeded, 0);
  assert.match(statusCellEl.innerHTML, /status-badge error[^>]*>不可用</, "failed quota must switch status column to 不可用");
  assert.doesNotMatch(statusCellEl.innerHTML, />可用</, "failed quota must not leave 可用 in status column");
  assert.match(quotaCellEl.innerHTML, /oauth2\.googleapis\.com\/token/);
  assert.equal(quotaCellEl.dataset.tone, "error");
  assert.notEqual(quotaAtCellEl.textContent, "查询中…", "quotaAt must not stay stuck on loading");
  assert.equal(quotaAtCellEl.dataset.tone, "error");

  // 2. Reload presets from backend (which still has old quota_cache.ok === true) -> error MUST remain visible!
  await win.agyManager.load();
  const renderedRowHtml = listEl.children[0]._innerHTML || "";
  assert.match(renderedRowHtml, /agy-quota-error/, "reloaded AGY row must preserve error block");
  assert.match(renderedRowHtml, /oauth2\.googleapis\.com\/token/, "reloaded AGY row must not revert to stale quota");
  assert.match(renderedRowHtml, /<td class="agy-col-status[\s\S]*?status-badge error[^>]*>不可用</, "reloaded AGY row must keep 不可用 in status column");

  // 3. Subsequent successful refresh clears the error and restores quota display
  failQuota = false;
  const okSummary = await win.agyManager.quotaAll();
  assert.equal(okSummary.failed, 0);
  assert.equal(okSummary.succeeded, 1);
  assert.equal(quotaCellEl.dataset.tone, "success");
  assert.match(statusCellEl.innerHTML, /status-badge success[^>]*>可用</, "recovered quota must restore 可用 in status column");
  assert.doesNotMatch(statusCellEl.innerHTML, />不可用</, "recovered quota must clear 不可用 from status column");
});

test("Codex OAuth renders preserved error instead of stale 5h/7d bars and accountErrorInfo reads authRefreshErrorsByPresetId", () => {
  const oauthErr = "OAuth 刷新请求失败: error sending request for url (https://oauth2.googleapis.com/token)";
  const state = {
    authRefreshErrorsByPresetId: new Map([["oauth-1", oauthErr]]),
  };
  const context = vm.createContext({
    state,
    apiUsageResults: new Map(),
    accountKey: (acc) => `${acc.kind}:${acc.id}`,
    accountTestResult: () => null,
    getCodeBuddyCreditsError: () => "",
    runtimeAccountErrors: new Map(),
    document: { createElement: (tag) => createNode(tag) },
    usageActionButton: (label) => {
      const btn = createNode("button");
      btn.textContent = label;
      return btn;
    },
    usageWindowBar: (label) => {
      const bar = createNode("div");
      bar.textContent = `STALE_${label}_BAR`;
      return bar;
    },
    usageToneClass: () => "sub2api-usage-ok",
    refreshOauthUsageWindow: () => {},
    consumeOauthResetCredit: () => {},
    inviteOauthReferral: () => {},
  });
  vm.runInContext(functionSource(accountManagerJs, "accountErrorInfo"), context);
  vm.runInContext(functionSource(accountManagerJs, "renderOauthUsageWindow"), context);

  const account = {
    kind: "oauth",
    id: "oauth-1",
    name: "OAuth-1",
    quota: {
      hourly_percentage: 20,
      weekly_percentage: 15,
      hourly_reset_time: 1800000000,
      weekly_reset_time: 1800500000,
      reset_credit_count: 1,
      codex_points: "100",
    },
  };

  // accountErrorInfo must now detect state.authRefreshErrorsByPresetId
  const info = context.accountErrorInfo(account);
  assert.ok(info, "accountErrorInfo should detect OAuth refresh error");
  assert.equal(info.label, "额度出错");
  assert.match(info.detail, /oauth2\.googleapis\.com\/token/);

  // renderOauthUsageWindow must NOT return stale 5h/7d bars when refreshError exists
  const cell = createNode("td");
  context.renderOauthUsageWindow(cell, account);
  assert.ok(cell.classList.contains("sub2api-usage-danger"));
  assert.match(cell.children[0].textContent, /^刷新失败：.*oauth2\.googleapis\.com\/token/);
  assert.ok(!JSON.stringify(cell).includes("STALE_5h_BAR"), "must not render stale 5h bar while error persists");
});

test("CodeBuddy creditsTotalCell displays persisted error instead of reverting to cached credits", () => {
  const errText = "积分接口 HTTP 502";
  const context = vm.createContext({
    getCodeBuddyCreditsError: (id) => (id === "cb-1" ? errText : ""),
    creditsOf: (acc) => acc.credits || null,
    textCell: (value, cls) => {
      const td = createNode("td");
      td.className = cls || "";
      td.textContent = value || "-";
      return td;
    },
    CODEBUDDY_BENCHMARK_CREDITS: 3000,
    creditsProgressBar: () => createNode("span"),
    formatCredits: (n) => String(n),
  });
  vm.runInContext(functionSource(accountManagerJs, "creditsTotalCell"), context);
  const cell = context.creditsTotalCell({
    kind: "codebuddy",
    id: "cb-1",
    credits: { ok: true, totalRemaining: 500, totalCapacity: 3000 },
  });
  assert.ok(cell.classList.contains("sub2api-usage-danger"));
  assert.equal(cell.dataset.state, "error");
  assert.equal(cell.textContent, `查询失败：${errText}`);
});

test("Devin quota failure clears stale quotaCache, persists error across redraws, and does not re-fetch loop", async () => {
  let calls = 0;
  let shouldFail = false;
  let tableRefreshCount = 0;
  const fakeWindow = {
    addEventListener() {},
    refreshCodexAccountTable: () => { tableRefreshCount += 1; },
    recordAccountError: () => {},
    clearAccountError: () => {},
  };
  const context = vm.createContext({
    document: { createElement: (tag) => createNode(tag) },
    window: fakeWindow,
    sessionStorage: createStorage(),
    requestJson: async () => {
      calls += 1;
      if (shouldFail) throw new Error("Devin token expired");
      return { overage_balance: 12.5, queried_at: Date.now() };
    },
  });
  vm.runInContext(devinJs, context);

  const mgr = fakeWindow.WebClxDevinManager;
  const account = { kind: "devin", clientType: "cli", id: "dev-1", name: "Devin-1" };

  const cell1 = mgr.quotaCell(account);
  await flush();
  assert.equal(calls, 1);
  assert.equal(cell1.children[0].textContent, "12.50 ");

  // Now fail on manual refresh
  shouldFail = true;
  await cell1.children[1].listeners.click();
  await flush();
  assert.equal(calls, 2);
  assert.equal(cell1.children[0].textContent, "查询失败 ");
  assert.match(cell1.children[2].children[0].textContent, /Devin token expired/);
  assert.equal(tableRefreshCount, 1);

  // Simulated table redraw after failure: must preserve error AND NOT auto-fetch or revert!
  const cell2 = mgr.quotaCell(account);
  await flush();
  assert.equal(calls, 2, "redraw in error state must not auto-refetch in a loop");
  assert.equal(cell2.children[0].textContent, "查询失败 ");
  assert.match(cell2.children[2].children[0].textContent, /Devin token expired/);
});

test("Auth preset panel and Sub2API mark quota failures with danger styling", () => {
  assert.match(authManagerJs, /if \(refreshError\)[\s\S]*sub2api-usage-danger[\s\S]*刷新失败：\$\{refreshError\}/);
  assert.match(sub2apiJs, /usageEl\.classList\.add\("sub2api-usage-danger"\)/);
  assert.match(accountManagerJs, /renderApiUsageError\(cell, cached\.message\)/);
});
