import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const accountManagerJs = readFileSync(new URL("../static/app-codex-account-manager.js", import.meta.url), "utf8");
const authManagerJs = readFileSync(new URL("../static/app-auth-manager.js", import.meta.url), "utf8");
const sub2apiJs = readFileSync(new URL("../static/app-sub2api-manager.js", import.meta.url), "utf8");
const terminalQuotaJs = readFileSync(new URL("../static/terminal-quota.js", import.meta.url), "utf8");
const specifiedTaskJs = readFileSync(new URL("../static/terminal-specified-task.js", import.meta.url), "utf8");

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
    replaceChildren(...nodes) { this.children = [...nodes]; if (!nodes.length) this._textContent = ""; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(name, fn) { this.listeners[name] = fn; },
  };
}

function flattenText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  return [node.textContent || "", ...(node.children || []).map(flattenText)].join(" ").trim();
}

function functionSource(source, name) {
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 ? asyncStart : source.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Could not find function ${name}`);
  const braceStart = source.indexOf("{", start);
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`Unbalanced braces for function ${name}`);
}

test("Codex OAuth forces 5h used to 100% (remaining 0%) when weekly is 100%, and preserves 5h when weekly < 100%", () => {
  const ctx = vm.createContext({
    state: { authRefreshingPresetIds: new Set(), authRefreshErrorsByPresetId: new Map() },
    document: { createElement: (tag) => createNode(tag) },
    usageActionButton: (label) => {
      const btn = createNode("button");
      btn.textContent = label;
      return btn;
    },
    refreshOauthUsageWindow: () => {},
    consumeOauthResetCredit: () => {},
    inviteOauthReferral: () => {},
  });
  for (const fn of ["usageToneClass", "formatUsageCountdown", "usageWindowBar", "renderOauthUsageWindow"]) {
    vm.runInContext(functionSource(accountManagerJs, fn), ctx);
  }

  const exhaustedCell = createNode("td");
  ctx.renderOauthUsageWindow(exhaustedCell, {
    id: "oauth-exhausted",
    name: "OAuth Exhausted",
    quota: {
      hourly_percentage: 15,
      weekly_percentage: 100,
      hourly_reset_time: Math.floor(Date.now() / 1000) + 3600,
      weekly_reset_time: Math.floor(Date.now() / 1000) + 86400,
    },
  });
  const exhaustedText = flattenText(exhaustedCell);
  assert.match(exhaustedText, /5h\s*100%/, "Codex OAuth 5h bar must show 100% used when weekly is 100%");
  assert.match(exhaustedText, /7d\s*100%/, "Codex OAuth 7d bar must show 100% used");
  assert.doesNotMatch(exhaustedText, /5h\s*15%/);
  assert.ok(exhaustedCell.classList.contains("sub2api-usage-danger"));

  const okCell = createNode("td");
  ctx.renderOauthUsageWindow(okCell, {
    id: "oauth-ok",
    name: "OAuth OK",
    quota: {
      hourly_percentage: 20,
      weekly_percentage: 60,
      hourly_reset_time: Math.floor(Date.now() / 1000) + 3600,
      weekly_reset_time: Math.floor(Date.now() / 1000) + 86400,
    },
  });
  const okText = flattenText(okCell);
  assert.match(okText, /5h\s*20%/, "Codex OAuth 5h must remain 20% when weekly is 60%");
  assert.match(okText, /7d\s*60%/);

  // Advanced auth table helper
  const authCtx = vm.createContext({
    firstFiniteNumber: (v) => (typeof v === "number" && Number.isFinite(v) ? v : null),
  });
  vm.runInContext(functionSource(authManagerJs, "effectiveAuthHourlyPercentage"), authCtx);
  assert.equal(authCtx.effectiveAuthHourlyPercentage({ hourly_percentage: 15, weekly_percentage: 100 }), 100);
  assert.equal(authCtx.effectiveAuthHourlyPercentage({ hourly_percentage: 15, weekly_percentage: 99 }), 15);

  // Specified-task picker remaining calculation
  const pickerCtx = vm.createContext({
    terminalSpecifiedTaskDevinQuotaCache: new Map(),
    terminalSpecifiedTaskCodexOauthQuotaCache: new Map(),
    terminalSpecifiedTaskFormatCredits: (n) => String(n),
    terminalSpecifiedTaskIsPaidAgyQuotaCache: () => false,
    terminalSpecifiedTaskQuotaPercent: () => NaN,
    terminalSpecifiedTaskAgyQuotaLabel: () => "",
  });
  vm.runInContext(functionSource(specifiedTaskJs, "terminalSpecifiedTaskAccountPreset"), pickerCtx);
  const exhaustedPreset = pickerCtx.terminalSpecifiedTaskAccountPreset({
    id: "oauth-exhausted",
    kind: "oauth",
    quota: { hourly_percentage: 15, weekly_percentage: 100 },
  }, "codex");
  assert.equal(exhaustedPreset.creditsLabel, "额度 5h剩0% 7d剩0%");
  assert.equal(exhaustedPreset.creditsScore, 0);

  const okPreset = pickerCtx.terminalSpecifiedTaskAccountPreset({
    id: "oauth-ok",
    kind: "oauth",
    quota: { hourly_percentage: 20, weekly_percentage: 60 },
  }, "codex");
  assert.equal(okPreset.creditsLabel, "额度 5h剩80% 7d剩40%");
  assert.equal(okPreset.creditsScore, 40);
});

test("MiniMax forces 5h to 100% used / 0% remaining when weekly remaining is 0%", () => {
  const ctx = vm.createContext({
    document: { createElement: (tag) => createNode(tag) },
  });
  for (const fn of ["usageWindowLine", "usageToneClass", "formatUsageResetMs", "pickMinimaxModelRemains", "renderApiUsageData"]) {
    vm.runInContext(functionSource(accountManagerJs, fn), ctx);
  }

  const exhaustedCell = createNode("td");
  ctx.renderApiUsageData(exhaustedCell, { model: "MiniMax-M2.5" }, {
    platform: "MINIMAX",
    raw: {
      remains: {
        model_remains: [{
          model_name: "MiniMax-M2.5",
          current_interval_remaining_percent: 80,
          current_weekly_remaining_percent: 0,
          end_time: 1800000000000,
          weekly_end_time: 1800500000000,
        }],
      },
    },
  });
  const exhaustedText = flattenText(exhaustedCell);
  assert.match(exhaustedText, /5h 100%/);
  assert.match(exhaustedText, /7d 100%/);
  assert.match(exhaustedCell.title, /5h 已用 100%/);
  assert.ok(exhaustedCell.classList.contains("sub2api-usage-danger"));

  const okCell = createNode("td");
  ctx.renderApiUsageData(okCell, { model: "MiniMax-M2.5" }, {
    platform: "MINIMAX",
    raw: {
      remains: {
        model_remains: [{
          model_name: "MiniMax-M2.5",
          current_interval_remaining_percent: 80,
          current_weekly_remaining_percent: 45,
          end_time: 1800000000000,
          weekly_end_time: 1800500000000,
        }],
      },
    },
  });
  const okText = flattenText(okCell);
  assert.match(okText, /5h 20%/);
  assert.match(okText, /7d 55%/);

  // terminal-quota.js renderMinimaxRemains
  const termCtx = vm.createContext({
    quotaEsc: (v) => String(v ?? ""),
    quotaBar: (pct) => `[bar:${pct}]`,
    quotaHtmlTable: (_headers, rows) => rows.map((r) => r.join(" | ")).join("\n"),
    scheduleMinimaxResetRefresh: () => {},
    formatMinimaxMsShort: () => "12-09 15:00",
  });
  vm.runInContext(`
    const MINIMAX_STATUS_TEXT = { 1: "已开通", 2: "预警", 3: "未开通" };
    const minimaxStatusLabel = (s) => MINIMAX_STATUS_TEXT[Number(s)] || String(s);
    const minimaxFormatTime = () => "12-09 15:00";
    const minimaxFormatCountdown = () => "1h 0m";
  `, termCtx);
  vm.runInContext(functionSource(terminalQuotaJs, "renderMinimaxQuotaRow"), termCtx);
  vm.runInContext(functionSource(terminalQuotaJs, "renderMinimaxRemains"), termCtx);

  const termExhaustedHtml = termCtx.renderMinimaxRemains({
    model_remains: [{
      model_name: "MiniMax-M2.5",
      current_interval_remaining_percent: 80,
      current_interval_status: 1,
      current_weekly_remaining_percent: 0,
      current_weekly_status: 1,
      start_time: 1800000000000,
      end_time: 1800018000000,
      remains_time: 3600000,
      weekly_start_time: 1800000000000,
      weekly_end_time: 1800500000000,
      weekly_remains_time: 86400000,
    }],
  });
  assert.match(termExhaustedHtml, /<strong>5 小时<\/strong>\s*\[bar:100\]\s*<span class="quota-minimax-pct">已用 100%（剩 0%）<\/span>/);
});

test("Zhipu GLM forces 5h TOKENS_LIMIT to 100% when weekly TOKENS_LIMIT is 100%", () => {
  const ctx = vm.createContext({
    document: { createElement: (tag) => createNode(tag) },
  });
  for (const fn of ["usageWindowLine", "usageToneClass", "formatUsageResetMs", "pickMinimaxModelRemains", "renderApiUsageData"]) {
    vm.runInContext(functionSource(accountManagerJs, fn), ctx);
  }

  const exhaustedCell = createNode("td");
  ctx.renderApiUsageData(exhaustedCell, {}, {
    platform: "ZHIPU",
    raw: {
      quota_limit: {
        limits: [
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25, nextResetTime: 1800000000000 },
          { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 100, nextResetTime: 1800500000000 },
        ],
      },
    },
  });
  const exhaustedText = flattenText(exhaustedCell);
  assert.match(exhaustedText, /Token 100%.*Token 100%/);
  assert.doesNotMatch(exhaustedText, /Token 25%/);

  const okCell = createNode("td");
  ctx.renderApiUsageData(okCell, {}, {
    platform: "ZHIPU",
    raw: {
      quota_limit: {
        limits: [
          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25, nextResetTime: 1800000000000 },
          { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 40, nextResetTime: 1800500000000 },
        ],
      },
    },
  });
  const okText = flattenText(okCell);
  assert.match(okText, /Token 25%.*Token 40%/);

  // terminal-quota.js renderQuotaReport
  const bodyEl = createNode("div");
  const termCtx = vm.createContext({
    terminalQuotaBodyEl: bodyEl,
    quotaEsc: (v) => String(v ?? ""),
    quotaFmtNum: (v) => String(v ?? 0),
    quotaBar: (pct) => `[bar:${pct}]`,
    quotaHtmlTable: (_headers, rows) => rows.map((r) => r.join(" | ")).join("\n"),
    quotaUpstreamErrorMessage: () => "",
  });
  vm.runInContext(`
    const UNIT_LABELS = { 1: "sec", 2: "min", 3: "hour", 5: "month", 6: "week" };
    const quotaUnitLabel = (unit, number) => {
      const u = UNIT_LABELS[unit] || ("unit" + unit);
      return number === 1 ? u : number + " " + u;
    };
    const quotaFormatResetTime = () => "12-09 15:00";
    const quotaFormatResetCountdown = () => "1h 0m";
  `, termCtx);
  vm.runInContext(functionSource(terminalQuotaJs, "renderQuotaReport"), termCtx);
  termCtx.renderQuotaReport({
    platform: "ZHIPU",
    quota_limit: {
      limits: [
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 25, nextResetTime: 1800000000000 },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 100, nextResetTime: 1800500000000 },
      ],
    },
  });
  assert.match(bodyEl.innerHTML, /Token \(5 hour\) \| \[bar:100\] 已用 100%/);
  assert.doesNotMatch(bodyEl.innerHTML, /Token \(5 hour\) \| \[bar:25\] 已用 25%/);
});

test("Sub2API forces 5h utilization to 100% when seven_day utilization is 100%, and preserves when < 100%", () => {
  const ctx = vm.createContext({});
  for (const fn of ["formatUsageWindowPart", "formatUsageReset", "renderUsageInfo"]) {
    vm.runInContext(functionSource(sub2apiJs, fn), ctx);
  }

  const exhaustedEl = createNode("div");
  ctx.renderUsageInfo(exhaustedEl, {
    five_hour: { utilization: 18, resets_at: "2026-12-09T18:00:00Z" },
    seven_day: { utilization: 100, resets_at: "2026-12-12T00:00:00Z" },
  });
  assert.equal(exhaustedEl.textContent, "5h 100% · 7d 100%");
  assert.match(exhaustedEl.title, /5h: 100%/);
  assert.ok(exhaustedEl.classList.contains("sub2api-usage-danger"));

  const okEl = createNode("div");
  ctx.renderUsageInfo(okEl, {
    five_hour: { utilization: 18, resets_at: "2026-12-09T18:00:00Z" },
    seven_day: { utilization: 40, resets_at: "2026-12-12T00:00:00Z" },
  });
  assert.equal(okEl.textContent, "5h 18% · 7d 40%");
  assert.match(okEl.title, /5h: 18%/);
  assert.ok(okEl.classList.contains("sub2api-usage-ok"));
});
