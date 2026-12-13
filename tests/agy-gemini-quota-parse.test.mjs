import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const agyManagerSource = readFileSync(new URL("../static/app-agy-manager.js", import.meta.url), "utf8");
const specifiedTaskSource = readFileSync(new URL("../static/terminal-specified-task.js", import.meta.url), "utf8");
const indexHtml = readFileSync(new URL("../static/index.html", import.meta.url), "utf8");

// Mock DOM environment for app-agy-manager.js
class MockElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.classList = new Set();
    this.className = "";
    this.attributes = {};
    this.innerHTML = "";
    this.dataset = {};
  }
  set textContent(v) {
    this.innerHTML = v == null ? "" : String(v);
  }
  get textContent() {
    return this.innerHTML;
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k]; }
  insertAdjacentHTML(position, html) {
    this.innerHTML += html;
  }
}

const mockDocument = {
  getElementById: () => null,
  createElement: (tag) => new MockElement(tag),
};

const context = {
  document: mockDocument,
  localStorage: { getItem: () => null, setItem: () => {} },
  window: { localStorage: { getItem: () => null, setItem: () => {} } },
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  console,
  setTimeout,
  clearTimeout,
  Date,
  Math,
  Number,
  String,
  Array,
  Object,
  JSON,
};

vm.createContext(context);
vm.runInContext(agyManagerSource, context);
vm.runInContext(specifiedTaskSource, context);

const agyManager = context.window.agyManager;
assert.ok(agyManager, "agyManager must be attached to window");

const quotaCellHtml = (row) => {
  const match = row.innerHTML.match(/<td class="agy-quota-cell[\s\S]*?<\/td>/);
  assert.ok(match, "row must contain a remaining quota cell");
  return match[0];
};

const resetCellHtml = (row) => {
  const match = row.innerHTML.match(/<td class="agy-reset-cell[\s\S]*?<\/td>/);
  assert.ok(match, "row must contain a reset time cell");
  return match[0];
};

const countdownCellHtml = (row) => {
  const matches = row.innerHTML.match(/<td class="agy-countdown-cell[\s\S]*?<\/td>/g) || [];
  assert.equal(matches.length, 2, "row must contain separate weekly and 5h countdown cells");
  return matches.join("\n");
};

const countdownWeeklyCellHtml = (row) => {
  const match = row.innerHTML.match(/<td class="agy-countdown-cell agy-countdown-weekly-cell[\s\S]*?<\/td>/);
  assert.ok(match, "row must contain a weekly countdown cell");
  return match[0];
};

const countdown5hCellHtml = (row) => {
  const match = row.innerHTML.match(/<td class="agy-countdown-cell agy-countdown-5h-cell[\s\S]*?<\/td>/);
  assert.ok(match, "row must contain a 5h countdown cell");
  return match[0];
};

const assertGeminiAboveClaude = (cellHtml, label) => {
  const geminiIndex = cellHtml.indexOf('data-quota-provider="gemini"');
  const claudeIndex = cellHtml.indexOf('data-quota-provider="claude"');
  assert.ok(geminiIndex >= 0 && claudeIndex > geminiIndex, `${label} must render Gemini above Claude`);
};

assert.match(indexHtml, /agy-col-actions[^>]*>操作<[\s\S]*?agy-col-plan[^>]*>套餐<[\s\S]*?agy-col-name[^>]*>名称</, "Plan column must precede the account name column");
assert.match(indexHtml, /id="agy-sort-weekly"[\s\S]*?周倒计时[\s\S]*?id="agy-sort-5h"[\s\S]*?5h倒计时/, "Weekly and 5h countdown headers must be separately sortable");

// Sample Google response where Gemini is only in models
const sampleModelsOnly = {
  ok: true,
  models: {
    "gemini-2.5-pro": {
      displayName: "Gemini 2.5 Pro",
      quotaInfo: {
        remainingFraction: 0.908,
        resetTime: "2026-11-12T18:00:00Z",
      },
    },
    "gemini-4-neon-disabled": {
      displayName: "Gemini 4 Neon",
      disabled: true,
    },
    "gemini-4-hydrogen-sonar": {
      displayName: "Gemini 4 Hydrogen (Sonar)",
      quotaInfo: {
        remainingFraction: 1,
        resetTime: "2026-11-12T18:00:00Z",
      },
    },
    "claude-opus-4-6-thinking": {
      displayName: "Claude Opus 4.6 (Thinking)",
      quotaInfo: {
        resetTime: "2026-11-18T23:42:21Z",
      },
    },
  },
  quotaSummary: {
    groups: [
      {
        displayName: "Claude and GPT models",
        description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
        buckets: [
          {
            bucketId: "3p-weekly",
            window: "weekly",
            remainingFraction: 0.0,
            resetTime: "2026-11-18T23:42:21Z",
          },
          {
            bucketId: "3p-5h",
            window: "5h",
            remainingFraction: 0.5,
            resetTime: "2026-11-12T19:00:00Z",
          },
        ],
      },
    ],
  },
};

// Test renderRow with item using models fallback
const row = agyManager.renderRow({
  id: "agy-test",
  name: "Test Account",
  email: "test@example.com",
  valid: true,
  current: false,
  quota_cache: sampleModelsOnly,
  quota_cached_at: 1700000000,
});

assert.ok(row, "renderRow should return element");
assert.match(row.innerHTML, /Gemini/, "HTML must contain Gemini label");
assert.match(row.innerHTML, /Claude/, "HTML must contain Claude label");
assert.match(row.innerHTML, /agy-plan-badge free[^>]*>免费 Pro/, "Enabled Hydrogen and disabled Neon must identify free Pro");
assert.match(row.innerHTML, /<td class="agy-col-plan[\s\S]*?免费 Pro[\s\S]*?<td class="agy-col-name/, "Plan badge must use the standalone column before account name");
assert.match(row.innerHTML, /90\.8%/, "HTML must display Gemini remaining percentage");
assert.match(row.innerHTML, /<span class="agy-quota-window">周<\/span>-/, "HTML must display '-' when Gemini weekly fraction is absent");
assert.match(
  quotaCellHtml(row),
  /data-quota-provider="claude"[\s\S]*<span class="agy-quota-window">周<\/span>[\s\S]*0\.0%[\s\S]*<span class="agy-quota-window">5h<\/span>[\s\S]*0\.0%/,
  "When Claude weekly is 0, 5h must be forced to 0.0% instead of 50.0%",
);
assert.doesNotMatch(quotaCellHtml(row), /data-quota-provider="claude"[\s\S]*50\.0%/, "Claude 5h 50.0% must not display when weekly is 0");
assert.doesNotMatch(row.innerHTML, /Gemini[\s\S]*?没有数据/, "Gemini row must not say 没有数据 when models has quotaInfo");
assert.doesNotMatch(quotaCellHtml(row), /Argon/, "Non-pro account without Argon must not render Argon quota row");

// Test account with Argon quota
const sampleWithArgon = {
  ok: true,
  models: {
    "gemini-2.5-pro": {
      displayName: "Gemini 2.5 Pro",
      quotaInfo: {
        remainingFraction: 0.854,
        resetTime: "2026-11-12T12:30:00Z",
      },
    },
    "gemini-4-argon": {
      displayName: "Gemini 4 Argon",
      quotaInfo: {
        remainingFraction: 0.4054,
        resetTime: "2026-11-19T07:24:00Z",
      },
    },
  },
  quotaSummary: {
    groups: [
      {
        displayName: "Gemini Models",
        description: "Models within this group: Gemini Flash, Gemini Pro",
        buckets: [
          {
            bucketId: "gemini-weekly",
            window: "weekly",
            remainingFraction: 0.9509,
            resetTime: "2026-11-19T07:30:00Z",
          },
          {
            bucketId: "gemini-5h",
            window: "5h",
            remainingFraction: 0.8540,
            resetTime: "2026-11-12T12:30:00Z",
          },
        ],
      },
      {
        displayName: "Claude and GPT models",
        description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
        buckets: [
          {
            bucketId: "3p-weekly",
            window: "weekly",
            remainingFraction: 0.9905,
            resetTime: "2026-11-19T07:35:00Z",
          },
          {
            bucketId: "3p-5h",
            window: "5h",
            remainingFraction: 0.9810,
            resetTime: "2026-11-12T12:35:00Z",
          },
        ],
      },
      {
        displayName: "Gemini 4 Argon",
        description: "For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra",
        buckets: [
          {
            bucketId: "argon-weekly",
            displayName: "Gemini 4 Argon Weekly Limit",
            window: "weekly",
            remainingFraction: 0.4054,
            resetTime: "2026-11-19T07:24:00Z",
          },
        ],
      },
    ],
  },
};

const proRow = agyManager.renderRow({
  id: "agy-pro",
  name: "Pro Account",
  email: "beyondcy@gmail.com",
  valid: true,
  current: true,
  quota_cache: sampleWithArgon,
  quota_cached_at: 1700000000,
});

assert.ok(proRow, "proRow must exist");
assert.match(proRow.innerHTML, /Claude/, "Pro account HTML must contain Claude label");
assert.match(proRow.innerHTML, /agy-plan-badge paid[^>]*>付费 Pro/, "Enabled Argon must identify paid Pro");
assert.match(proRow.innerHTML, /Gemini/, "Pro account HTML must contain Gemini label");
assert.doesNotMatch(quotaCellHtml(proRow), /Argon/, "Remaining quota must not contain Argon label");
assert.match(proRow.innerHTML, /95\.1%/, "Pro account HTML must display Gemini weekly percentage 95.1%");
assert.match(proRow.innerHTML, /85\.4%/, "Pro account HTML must display Gemini 5h percentage 85.4%");
const proQuotaHtml = quotaCellHtml(proRow);
assertGeminiAboveClaude(proQuotaHtml, "Remaining quota");
assertGeminiAboveClaude(resetCellHtml(proRow), "Reset time");
assertGeminiAboveClaude(countdownWeeklyCellHtml(proRow), "Weekly countdown");
assertGeminiAboveClaude(countdown5hCellHtml(proRow), "5h countdown");
assert.doesNotMatch(resetCellHtml(proRow), /Argon/, "Reset time must not contain Argon");
assert.doesNotMatch(countdownCellHtml(proRow), /Argon/, "Countdown must not contain Argon");
assert.doesNotMatch(quotaCellHtml(proRow), /40\.5%/, "Remaining quota must not display Argon weekly percentage");

// Test account with Argon quota in pure CLI snake_case format
const sampleWithArgonCli = {
  ok: true,
  quotaSummary: {
    groups: [
      {
        name: "Gemini Models",
        description: "Models within this group: Gemini Flash, Gemini Pro",
        buckets: [
          {
            id: "gemini-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remaining_fraction: 0.9509,
            reset_time: "2026-11-19T07:30:00Z",
          },
          {
            id: "gemini-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remaining_fraction: 0.8540,
            reset_time: "2026-11-12T12:30:00Z",
          },
        ],
      },
      {
        name: "Claude and GPT models",
        description: "Models within this group: Claude Opus, Claude Sonnet, GPT-OSS",
        buckets: [
          {
            id: "3p-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remaining_fraction: 0.9905,
            reset_time: "2026-11-19T07:35:00Z",
          },
          {
            id: "3p-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remaining_fraction: 0.9810,
            reset_time: "2026-11-12T12:35:00Z",
          },
        ],
      },
      {
        name: "Gemini 4 Argon",
        description: "For paid Pro plans, Argon quota is separate.",
        buckets: [
          {
            id: "gemini-argon-wtu-weekly",
            name: "Gemini 4 Argon Weekly Limit",
            window: "weekly",
            remaining_fraction: 0.066,
            reset_time: "2026-11-19T07:16:18Z",
          },
        ],
      },
    ],
  },
};

const cliRow = agyManager.renderRow({
  id: "agy-cli",
  name: "CLI Account",
  email: "cli@gmail.com",
  valid: true,
  current: true,
  quota_cache: sampleWithArgonCli,
  quota_cached_at: 1700000000,
});

assert.ok(cliRow, "cliRow must exist");
assert.match(cliRow.innerHTML, /Claude/, "CLI row must contain Claude label");
assert.match(cliRow.innerHTML, /agy-plan-badge paid[^>]*>付费 Pro/, "Summary-only Neon/Carbon/Argon access must identify paid Pro");
assert.match(cliRow.innerHTML, /Gemini/, "CLI row must contain Gemini label");
assert.doesNotMatch(quotaCellHtml(cliRow), /Argon/, "CLI remaining quota must not contain Argon label");
assert.doesNotMatch(quotaCellHtml(cliRow), /6\.6%/, "CLI remaining quota must not display Argon percentage");
assert.doesNotMatch(resetCellHtml(cliRow), /Argon/, "CLI reset time must not contain Argon");
assert.doesNotMatch(countdownCellHtml(cliRow), /Argon/, "CLI countdown must not contain Argon");

// Test terminalSpecifiedTaskQuotaPercent
const quotaPercent = vm.runInContext("terminalSpecifiedTaskQuotaPercent", context)(sampleModelsOnly);
assert.equal(quotaPercent, 0, "When 3p-weekly is 0, minimum fraction is 0%");

const sampleGeminiOnly = {
  ok: true,
  models: {
    "gemini-2.5-pro": {
      quotaInfo: {
        remainingFraction: 0.85,
        resetTime: "2026-11-12T18:00:00Z",
      },
    },
  },
};
const geminiOnlyPercent = vm.runInContext("terminalSpecifiedTaskQuotaPercent", context)(sampleGeminiOnly);
assert.equal(geminiOnlyPercent, 85, "Gemini-only fallback should return 85%");

// Test terminalSpecifiedTaskAgyQuotaLabel multi-quota formatting
const agyQuotaLabel = vm.runInContext("terminalSpecifiedTaskAgyQuotaLabel", context);
const modelsOnlyLabel = agyQuotaLabel(sampleModelsOnly);
assert.match(modelsOnlyLabel, /Claude 周0% 5h0%/, "modelsOnlyLabel must force Claude 5h to 0% when weekly is 0%");
assert.match(modelsOnlyLabel, /Gemini/, "modelsOnlyLabel must display Gemini");

const argonLabel = agyQuotaLabel(sampleWithArgon);
assert.match(argonLabel, /Claude 周99\.1% 5h98\.1%/, "argonLabel must display Claude weekly and 5h");
assert.match(argonLabel, /Gemini 周95\.1% 5h85\.4%/, "argonLabel must display Gemini weekly and 5h");
assert.match(argonLabel, /Argon 周40\.5%/, "argonLabel must display Argon weekly");

const argonCliLabel = agyQuotaLabel(sampleWithArgonCli);
assert.match(argonCliLabel, /Claude 周99\.1% 5h98\.1%/, "argonCliLabel must display Claude weekly and 5h");
assert.match(argonCliLabel, /Gemini 周95\.1% 5h85\.4%/, "argonCliLabel must display Gemini weekly and 5h");
assert.match(argonCliLabel, /Argon 周6\.6%/, "argonCliLabel must display Argon weekly 6.6%");

// Test terminalSpecifiedTaskAccountPreset sets full multi-quota label for AGY
const accountPresetFn = vm.runInContext("terminalSpecifiedTaskAccountPreset", context);
const accountOptionTextFn = vm.runInContext("terminalSpecifiedTaskAccountOptionText", context);

const agyPreset = accountPresetFn({
  id: "agy-test-multi",
  name: "test-user",
  current: true,
  quota_cache: sampleWithArgonCli,
  quota_cached_at: 1700000000,
}, "agy");

assert.ok(agyPreset.creditsLabel, "creditsLabel must be populated");
assert.match(agyPreset.creditsLabel, /Claude/, "creditsLabel must contain Claude");
assert.match(agyPreset.creditsLabel, /Gemini/, "creditsLabel must contain Gemini");
assert.match(agyPreset.creditsLabel, /Argon/, "creditsLabel must contain Argon");

const optionText = accountOptionTextFn(agyPreset, "agy", Date.now());
assert.match(optionText, /Claude/, "optionText must contain Claude quota");
assert.match(optionText, /Gemini/, "optionText must contain Gemini quota");
assert.match(optionText, /Argon/, "optionText must contain Argon quota");

// Test partial Argon (36.72%) from retrieveUserQuotaSummary
const samplePartialArgon = {
  ok: true,
  quotaSummary: {
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.9321, resetTime: "2026-11-24T11:11:20Z" },
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.7688, resetTime: "2026-11-17T16:11:20Z" },
        ],
      },
      {
        displayName: "Gemini 4 Argon",
        buckets: [
          { bucketId: "gemini-argon-wtu-weekly", window: "weekly", remainingFraction: 0.3672, resetTime: "2026-11-24T11:11:35Z" },
        ],
      },
    ],
  },
};
const partialArgonRow = agyManager.renderRow({
  id: "agy-argon-partial",
  name: "Partial Argon",
  email: "partial@example.com",
  valid: true,
  current: true,
  quota_cache: samplePartialArgon,
  quota_cached_at: 1700000000,
});
assert.doesNotMatch(quotaCellHtml(partialArgonRow), /Argon/, "Remaining quota must ignore legacy partial Argon data");
assert.doesNotMatch(quotaCellHtml(partialArgonRow), /36\.7%/, "Remaining quota must not display legacy Argon percentage");
assert.match(agyQuotaLabel(samplePartialArgon), /Argon 周36\.7%/, "Terminal label must display Argon 周36.7%");

// Test exhausted Argon where fetchAvailableModels omits remainingFraction while keeping resetTime
const sampleExhaustedArgonModels = {
  ok: true,
  models: {
    "gemini-4-argon-low": {
      displayName: "Gemini 4 Argon (Low)",
      quotaInfo: { resetTime: "2026-11-22T07:26:26Z" },
    },
  },
  quotaSummary: {
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.2723, resetTime: "2026-11-21T02:24:52Z" },
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.9924, resetTime: "2026-11-17T15:53:46Z" },
        ],
      },
    ],
  },
};
const exhaustedArgonRow = agyManager.renderRow({
  id: "agy-argon-exhausted",
  name: "Exhausted Argon",
  email: "exhausted@example.com",
  valid: true,
  current: false,
  quota_cache: sampleExhaustedArgonModels,
  quota_cached_at: 1700000000,
});
assert.doesNotMatch(quotaCellHtml(exhaustedArgonRow), /Argon/, "Remaining quota must ignore legacy exhausted Argon data");
assert.doesNotMatch(quotaCellHtml(exhaustedArgonRow), /0\.0%/, "Remaining quota must not display exhausted Argon percentage");
assert.match(agyQuotaLabel(sampleExhaustedArgonModels), /Argon 周0%/, "Terminal label must display Argon 周0%");

// Test disabled Argon model (gemini-4-argon-disabled) is ignored
const sampleDisabledArgon = {
  ok: true,
  models: {
    "gemini-4-argon-disabled": {
      displayName: "Gemini 4 Argon",
      disabled: true,
    },
  },
  quotaSummary: {
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.8691, resetTime: "2026-11-22T04:42:22Z" },
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 1, resetTime: "2026-11-17T17:34:12Z" },
        ],
      },
    ],
  },
};
const disabledArgonRow = agyManager.renderRow({
  id: "agy-no-argon-disabled",
  name: "Pro Without Feature",
  email: "disabled@example.com",
  valid: true,
  current: false,
  quota_cache: sampleDisabledArgon,
  quota_cached_at: 1700000000,
});
assert.doesNotMatch(quotaCellHtml(disabledArgonRow), /Argon/, "Disabled Argon must not render Argon quota row");
assert.match(disabledArgonRow.innerHTML, /agy-plan-badge free[^>]*>免费 Pro/, "Disabled paid models must not identify paid Pro");
assert.doesNotMatch(agyQuotaLabel(sampleDisabledArgon), /Argon/, "Disabled Argon must not appear in terminal label");

// Countdown sorting uses the nearest valid Claude/Gemini reset, keeps missing data last,
// and keeps disabled accounts at the bottom in both directions.
const countdownAccount = (id, weeklyHours, h5Hours, provider = "claude") => {
  const gemini = provider === "gemini";
  const resetAt = (hours) => new Date(Date.now() + hours * 3600000).toISOString();
  return {
    id,
    name: id,
    quota_cache: {
      ok: true,
      quotaSummary: {
        groups: [{
          displayName: gemini ? "Gemini Models" : "Claude and GPT models",
          buckets: [
            { bucketId: gemini ? "gemini-weekly" : "3p-weekly", window: "weekly", resetTime: resetAt(weeklyHours) },
            { bucketId: gemini ? "gemini-5h" : "3p-5h", window: "5h", resetTime: resetAt(h5Hours) },
          ],
        }],
      },
    },
  };
};
const slow = countdownAccount("slow", 10, 10);
const fast = countdownAccount("fast", 2, 1, "gemini");
fast.quota_cache.quotaSummary.groups.push(countdownAccount("slow-claude", 100, 100).quota_cache.quotaSummary.groups[0]);
const expired = countdownAccount("expired", -1, -2);
const missing = { id: "missing", quota_cache: { ok: true, quotaSummary: { groups: [] } } };
const disabled = { ...countdownAccount("disabled", 0.1, 0.1), disabled: true };
const sortableAccounts = [slow, missing, fast, disabled, expired];
const sortedIds = (items, key, direction) => Array.from(
  agyManager.sortAccounts(items, key, direction),
  (item) => item.id,
);
assert.deepEqual(sortedIds(sortableAccounts, "weekly", 1), ["expired", "fast", "slow", "missing", "disabled"]);
assert.deepEqual(sortedIds(sortableAccounts, "weekly", -1), ["slow", "fast", "expired", "missing", "disabled"]);
assert.deepEqual(sortedIds(sortableAccounts, "5h", 1), ["expired", "fast", "slow", "missing", "disabled"]);
assert.deepEqual(sortedIds(sortableAccounts, "5h", -1), ["slow", "fast", "expired", "missing", "disabled"]);

const freeItem = {
  id: "free-item",
  quota_cache: { ok: true, models: { "gemini-4-hydrogen-high": { quotaInfo: { remainingFraction: 1 } } } },
};
const paidItem = {
  id: "paid-item",
  quota_cache: { ok: true, models: { "gemini-4-neon-high": { quotaInfo: { remainingFraction: 0.4 } } } },
};
const disabledPaid = {
  id: "disabled-paid",
  disabled: true,
  quota_cache: { ok: true, models: { "gemini-4-neon-high": { quotaInfo: { remainingFraction: 1 } } } },
};
assert.deepEqual(sortedIds([freeItem, disabledPaid, paidItem], "", 1), ["paid-item", "free-item", "disabled-paid"]);

// Stale sessionStorage quota error must be cleared when server returns newer ok quota_cache
{
  const storageMap = new Map();
  storageMap.set("webclx:agy-quota-errors", JSON.stringify({
    "agy-stale": { message: "请求 loadCodeAssist 失败", at: 1700000000000 },
    "agy-fresh-err": { message: "请求 loadCodeAssist 失败", at: 1700000500000 },
  }));
  const mockStorage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
  };
  const presetRows = [
    {
      id: "agy-stale",
      name: "stale-ok",
      email: "stale@example.com",
      valid: true,
      quota_cached_at: 1700000100,
      quota_cache: sampleModelsOnly,
    },
    {
      id: "agy-fresh-err",
      name: "fresh-err",
      email: "fresh@example.com",
      valid: true,
      quota_cached_at: 1700000100,
      quota_cache: sampleModelsOnly,
    },
  ];
  const listEl = new MockElement("tbody");
  listEl.addEventListener = () => {};
  const ctx2 = {
    document: {
      getElementById: (id) => (id === "agy-preset-list" ? listEl : null),
      createElement: (tag) => new MockElement(tag),
    },
    sessionStorage: mockStorage,
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { localStorage: { getItem: () => null, setItem: () => {} } },
    fetch: async () => ({ ok: true, json: async () => presetRows }),
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
  };
  vm.createContext(ctx2);
  vm.runInContext(agyManagerSource, ctx2);
  await ctx2.window.agyManager.load();

  const persistedErrors = JSON.parse(storageMap.get("webclx:agy-quota-errors"));
  assert.equal("agy-stale" in persistedErrors, false, "Stale sessionStorage quota error must be cleared when server cache is newer");
  assert.equal("agy-fresh-err" in persistedErrors, true, "Newer sessionStorage quota error must be preserved");

  const staleRow = ctx2.window.agyManager.renderRow(presetRows[0]);
  assert.doesNotMatch(staleRow.innerHTML, /请求 loadCodeAssist 失败/, "Cleared stale error must not render");
  assert.doesNotMatch(staleRow.innerHTML, /account-error-badge/, "Cleared stale error must not show error badge");

  const freshErrRow = ctx2.window.agyManager.renderRow(presetRows[1]);
  assert.match(freshErrRow.innerHTML, /请求 loadCodeAssist 失败/, "Newer quota error must still render");
}

// Reset time and 5h/weekly countdowns must populate from buckets + models fallback when querying quota,
// show '-' (not '已重置') when weekly resetTime is absent, and always place Gemini above Claude.
{
  const future5hGemini = new Date(Date.now() + 2 * 3600000 + 15 * 60000).toISOString();
  const futureWeeklyGemini = new Date(Date.now() + 5 * 86400000 + 3 * 3600000).toISOString();
  const future5hClaude = new Date(Date.now() + 4 * 3600000 + 20 * 60000).toISOString();
  const liveQuotaPayload = {
    ok: true,
    updatedAt: Math.floor(Date.now() / 1000),
    models: {
      "gemini-2.5-flash": { quotaInfo: { remainingFraction: 0.7, resetTime: future5hGemini } },
      "claude-opus-5-5-high": { quotaInfo: { remainingFraction: 1, resetTime: future5hClaude } },
    },
    quotaSummary: {
      groups: [
        {
          displayName: "Claude and GPT models",
          buckets: [
            { bucketId: "3p-weekly", window: "weekly", remainingFraction: 1, resetTime: null },
            { bucketId: "3p-5h", window: "5h", remainingFraction: 1, resetTime: null },
          ],
        },
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.8, resetTime: futureWeeklyGemini },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.7, resetTime: future5hGemini },
          ],
        },
      ],
    },
  };

  const rendered = agyManager.renderRow({
    id: "agy-live-reset",
    name: "Live Reset",
    email: "live@example.com",
    valid: true,
    current: false,
    quota_cache: liveQuotaPayload,
    quota_cached_at: liveQuotaPayload.updatedAt,
  });
  const resetHtml = resetCellHtml(rendered);
  const weeklyHtml = countdownWeeklyCellHtml(rendered);
  const h5Html = countdown5hCellHtml(rendered);
  assertGeminiAboveClaude(resetHtml, "Live reset cell");
  assertGeminiAboveClaude(weeklyHtml, "Live weekly countdown cell");
  assertGeminiAboveClaude(h5Html, "Live 5h countdown cell");
  assert.doesNotMatch(resetHtml, /Claude[\s\S]*5h -/, "Claude 5h reset time must fall back to models when 3p-5h resetTime is null");
  assert.doesNotMatch(weeklyHtml, /已重置/, "Missing weekly resetTime must render '-' instead of 已重置");
  assert.match(weeklyHtml, /Gemini[\s\S]*5天/, "Gemini weekly countdown must render");
  assert.match(h5Html, /Gemini[\s\S]*2小时/, "Gemini 5h countdown must render instead of '-'");
  assert.match(h5Html, /Claude[\s\S]*4小时/, "Claude 5h countdown must render from models fallback instead of '-'");

  // Also verify single-account quota(id) updates reset and both countdown cells in DOM
  const cellMap = {
    ".agy-quota-cell": new MockElement("td"),
    ".agy-reset-cell": new MockElement("td"),
    ".agy-countdown-weekly-cell": new MockElement("td"),
    ".agy-countdown-5h-cell": new MockElement("td"),
    ".agy-quota-at-cell": new MockElement("td"),
  };
  const listEl3 = {
    addEventListener() {},
    querySelector: (selector) => {
      const entry = Object.entries(cellMap).find(([cls]) => selector.includes(cls));
      return entry ? entry[1] : null;
    },
    innerHTML: "",
    appendChild() {},
  };
  const ctx3 = {
    document: {
      getElementById: (id) => (id === "agy-preset-list" ? listEl3 : null),
      createElement: (tag) => new MockElement(tag),
    },
    CSS: { escape: (v) => v },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { localStorage: { getItem: () => null, setItem: () => {} } },
    fetch: async (url) => {
      if (url === "/api/agy/presets") {
        return { ok: true, json: async () => [{ id: "agy-q1", name: "Q1", valid: true }] };
      }
      if (url === "/api/agy/presets/agy-q1/quota") {
        return { ok: true, json: async () => liveQuotaPayload };
      }
      return { ok: true, json: async () => ({}) };
    },
    console,
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
  };
  vm.createContext(ctx3);
  vm.runInContext(agyManagerSource, ctx3);
  await ctx3.window.agyManager.load();
  await ctx3.window.agyManager.quota("agy-q1");
  assertGeminiAboveClaude(cellMap[".agy-reset-cell"].innerHTML, "quota() updated reset cell");
  assertGeminiAboveClaude(cellMap[".agy-countdown-weekly-cell"].innerHTML, "quota() updated weekly countdown cell");
  assertGeminiAboveClaude(cellMap[".agy-countdown-5h-cell"].innerHTML, "quota() updated 5h countdown cell");
  assert.match(cellMap[".agy-countdown-5h-cell"].innerHTML, /Gemini[\s\S]*2小时[\s\S]*Claude[\s\S]*4小时/);

  // Disabled 3p-5h bucket (when weekly limit is exhausted) must not borrow models resetTime
  const disabled5hRow = agyManager.renderRow({
    id: "agy-disabled-5h",
    name: "Disabled 5h",
    email: "disabled5h@example.com",
    valid: true,
    current: false,
    quota_cache: {
      ok: true,
      models: {
        "claude-opus-5-5-high": { quotaInfo: { remainingFraction: 1, resetTime: future5hClaude } },
        "gemini-2.5-flash": { quotaInfo: { remainingFraction: 0.4, resetTime: future5hGemini } },
      },
      quotaSummary: {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.2, resetTime: futureWeeklyGemini },
              { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.4, resetTime: future5hGemini },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0, resetTime: future5hGemini },
              { bucketId: "3p-5h", window: "5h", disabled: true, remainingFraction: 1 },
            ],
          },
        ],
      },
    },
  });
  assertGeminiAboveClaude(resetCellHtml(disabled5hRow), "Disabled 5h reset cell");
  assert.match(
    quotaCellHtml(disabled5hRow),
    /data-quota-provider="claude"[\s\S]*<span class="agy-quota-window">周<\/span>[\s\S]*0\.0%[\s\S]*<span class="agy-quota-window">5h<\/span>[\s\S]*0\.0%/,
    "Disabled 3p-5h bucket when 3p-weekly is 0 must display 0.0% for both weekly and 5h",
  );
  assert.match(resetCellHtml(disabled5hRow), /Claude[\s\S]*5h -/, "Disabled 3p-5h bucket must keep 5h - in reset cell");
  assert.match(countdown5hCellHtml(disabled5hRow), /Claude[\s\S]*>-\s*<\/span>/, "Disabled 3p-5h bucket must render '-' in 5h countdown cell");
}

// Exhausted weekly quota forces 5h to 0% for Gemini (both explicit 0 and Proto3 omitted remainingFraction),
// keeps Gemini 5h intact when weekly is null/unknown, and renders Argon weekly 0% without inventing 5h.
{
  const geminiExplicitZero = {
    ok: true,
    models: {
      "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.75, resetTime: "2026-12-10T12:00:00Z" } },
      "gemini-4-argon": { quotaInfo: { remainingFraction: 0.0, resetTime: "2026-12-12T00:00:00Z" } },
    },
    quotaSummary: {
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0, resetTime: "2026-12-12T00:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.75, resetTime: "2026-12-10T12:00:00Z" },
          ],
        },
        {
          displayName: "Gemini 4 Argon",
          buckets: [
            { bucketId: "argon-weekly", window: "weekly", remainingFraction: 0, resetTime: "2026-12-12T00:00:00Z" },
          ],
        },
      ],
    },
  };
  const gemZeroRow = agyManager.renderRow({
    id: "agy-gem-zero",
    name: "Gemini Weekly Zero",
    email: "gemzero@example.com",
    valid: true,
    current: false,
    quota_cache: geminiExplicitZero,
    quota_cached_at: 1700000000,
  });
  assert.match(
    quotaCellHtml(gemZeroRow),
    /data-quota-provider="gemini"[\s\S]*<span class="agy-quota-window">周<\/span>[\s\S]*0\.0%[\s\S]*<span class="agy-quota-window">5h<\/span>[\s\S]*0\.0%/,
    "Gemini weekly=0 must force Gemini 5h to 0.0%",
  );
  const gemZeroLabel = agyQuotaLabel(geminiExplicitZero);
  assert.match(gemZeroLabel, /Gemini 周0% 5h0%/, "Gemini weekly=0 must force 5h0% in terminal label");
  assert.match(gemZeroLabel, /Argon 周0%(?! 5h)/, "Argon weekly=0 must render Argon 周0% without 5h");

  const geminiProto3Zero = {
    ok: true,
    models: {
      "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.65, resetTime: "2026-12-10T12:00:00Z" } },
    },
    quotaSummary: {
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", window: "weekly", resetTime: "2026-12-12T00:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.65, resetTime: "2026-12-10T12:00:00Z" },
          ],
        },
      ],
    },
  };
  const proto3ZeroRow = agyManager.renderRow({
    id: "agy-proto3-zero",
    name: "Gemini Proto3 Zero",
    email: "proto3zero@example.com",
    valid: true,
    current: false,
    quota_cache: geminiProto3Zero,
    quota_cached_at: 1700000000,
  });
  assert.match(
    quotaCellHtml(proto3ZeroRow),
    /data-quota-provider="gemini"[\s\S]*<span class="agy-quota-window">周<\/span>[\s\S]*0\.0%[\s\S]*<span class="agy-quota-window">5h<\/span>[\s\S]*0\.0%/,
    "Proto3-omitted weekly fraction with resetTime must force Gemini 5h to 0.0%",
  );
  assert.match(agyQuotaLabel(geminiProto3Zero), /Gemini 周0% 5h0%/, "Proto3-omitted weekly fraction must force 5h0% in terminal label");

  const geminiUnknownWeekly = {
    ok: true,
    models: {
      "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.65, resetTime: "2026-12-10T12:00:00Z" } },
    },
    quotaSummary: {
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: null, resetTime: "2026-12-12T00:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.65, resetTime: "2026-12-10T12:00:00Z" },
          ],
        },
      ],
    },
  };
  const unknownWeeklyRow = agyManager.renderRow({
    id: "agy-unknown-weekly",
    name: "Gemini Unknown Weekly",
    email: "unknownweekly@example.com",
    valid: true,
    current: false,
    quota_cache: geminiUnknownWeekly,
    quota_cached_at: 1700000000,
  });
  assert.match(
    quotaCellHtml(unknownWeeklyRow),
    /data-quota-provider="gemini"[\s\S]*<span class="agy-quota-window">周<\/span>-[\s\S]*<span class="agy-quota-window">5h<\/span>[\s\S]*65\.0%/,
    "Explicit null weekly fraction must stay '-' and keep Gemini 5h at 65.0%",
  );
}

// Refreshing AGY quota computes per-window percentage deltas, renders them above percentage values for 8s,
// preserves other accounts' active deltas across incremental load() updates, and clears after 8s or 0-delta refresh.
{
  const makeCache = ({ gemWeekly, gem5h, claudeWeekly, claude5h }) => ({
    ok: true,
    models: {},
    quotaSummary: {
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [
            { bucketId: "gemini-weekly", window: "weekly", remainingFraction: gemWeekly, resetTime: "2026-12-10T00:00:00Z" },
            { bucketId: "gemini-5h", window: "5h", remainingFraction: gem5h, resetTime: "2026-12-03T18:00:00Z" },
          ],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [
            { bucketId: "3p-weekly", window: "weekly", remainingFraction: claudeWeekly, resetTime: "2026-12-06T00:00:00Z" },
            { bucketId: "3p-5h", window: "5h", remainingFraction: claude5h, resetTime: "2026-12-03T18:00:00Z" },
          ],
        },
      ],
    },
  });

  let presetSeq = 0;
  const presetsResponses = [
    // 1. Cold initial load(): no delta must be rendered
    [
      {
        id: "agy-a",
        name: "Account A",
        valid: true,
        quota_cached_at: 1000,
        quota_cache: makeCache({ gemWeekly: 0.8, gem5h: 0.7, claudeWeekly: 0.5, claude5h: 1.0 }),
      },
      {
        id: "agy-b",
        name: "Account B",
        valid: true,
        quota_cached_at: 1000,
        quota_cache: makeCache({ gemWeekly: 0.6, gem5h: 0.5, claudeWeekly: 0.4, claude5h: 0.9 }),
      },
    ],
    // 2. load() when Account A refreshes with Gemini unchanged (both windows 0 delta) and Claude changed
    [
      {
        id: "agy-a",
        name: "Account A",
        valid: true,
        quota_cached_at: 1100,
        quota_cache: makeCache({ gemWeekly: 0.755, gem5h: 0.906, claudeWeekly: 0.5, claude5h: 0.88 }),
      },
      {
        id: "agy-b",
        name: "Account B",
        valid: true,
        quota_cached_at: 1000,
        quota_cache: makeCache({ gemWeekly: 0.6, gem5h: 0.5, claudeWeekly: 0.4, claude5h: 0.9 }),
      },
    ],
    // 3. load() when Account B refreshes while Account A is unchanged (must keep A's active delta)
    [
      {
        id: "agy-a",
        name: "Account A",
        valid: true,
        quota_cached_at: 1100,
        quota_cache: makeCache({ gemWeekly: 0.755, gem5h: 0.906, claudeWeekly: 0.5, claude5h: 0.88 }),
      },
      {
        id: "agy-b",
        name: "Account B",
        valid: true,
        quota_cached_at: 1150,
        quota_cache: makeCache({ gemWeekly: 0.6, gem5h: 0.5, claudeWeekly: 0.45, claude5h: 0.9 }),
      },
    ],
    // 4. load() where Account A's cached_at advances with 0% change -> clears A's delta
    [
      {
        id: "agy-a",
        name: "Account A",
        valid: true,
        quota_cached_at: 1200,
        quota_cache: makeCache({ gemWeekly: 0.755, gem5h: 0.906, claudeWeekly: 0.5, claude5h: 0.88 }),
      },
      {
        id: "agy-b",
        name: "Account B",
        valid: true,
        quota_cached_at: 1150,
        quota_cache: makeCache({ gemWeekly: 0.6, gem5h: 0.5, claudeWeekly: 0.45, claude5h: 0.9 }),
      },
    ],
  ];

  const singleQuotaResponse = {
    ok: true,
    updatedAt: 1050,
    ...makeCache({ gemWeekly: 0.755, gem5h: 0.906, claudeWeekly: 0.5, claude5h: 0.88 }),
  };

  let fakeNow = 1_700_000_000_000;
  let nextTimerId = 1;
  const scheduledTimers = new Map();
  const fakeSetTimeout = (fn, delay) => {
    const tid = nextTimerId++;
    scheduledTimers.set(tid, { fn, delay: Number(delay), cleared: false });
    return tid;
  };
  const fakeClearTimeout = (tid) => {
    const rec = scheduledTimers.get(tid);
    if (rec) rec.cleared = true;
    scheduledTimers.delete(tid);
  };
  const FakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeNow);
      else super(...args);
    }
    static now() {
      return fakeNow;
    }
  };

  let renderedRows = [];
  const quotaCellById = new Map();
  const listEl4 = {
    addEventListener() {},
    set innerHTML(v) {
      if (v === "") renderedRows = [];
    },
    appendChild(row) {
      renderedRows.push(row);
      const id = row.dataset?.agyId;
      if (id) {
        const match = row.innerHTML.match(/<td class="agy-quota-cell[\s\S]*?<\/td>/);
        const existing = quotaCellById.get(id) || new MockElement("td");
        existing.innerHTML = match ? match[0] : "";
        quotaCellById.set(id, existing);
      }
    },
    querySelector(selector) {
      const m = selector.match(/\.agy-quota-cell\[data-quota-id="([^"]+)"\]/);
      if (m) return quotaCellById.get(m[1]) || null;
      return null;
    },
  };

  const ctx4 = {
    document: {
      getElementById: (id) => (id === "agy-preset-list" ? listEl4 : null),
      createElement: (tag) => new MockElement(tag),
    },
    CSS: { escape: (v) => v },
    sessionStorage: { getItem: () => null, setItem: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { localStorage: { getItem: () => null, setItem: () => {} } },
    fetch: async (url) => {
      if (url === "/api/agy/presets") {
        const payload = presetsResponses[Math.min(presetSeq, presetsResponses.length - 1)];
        presetSeq += 1;
        return { ok: true, json: async () => payload };
      }
      if (url === "/api/agy/presets/agy-a/quota") {
        return { ok: true, json: async () => singleQuotaResponse };
      }
      return { ok: true, json: async () => ({}) };
    },
    console,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    Date: FakeDate,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
  };
  vm.createContext(ctx4);
  vm.runInContext(agyManagerSource, ctx4);

  assert.equal(ctx4.window.agyManager.QUOTA_DELTA_DISPLAY_MS, 8000, "Delta display duration must be 8000ms");

  // Step 1: cold load() must NOT emit any delta badges
  await ctx4.window.agyManager.load({ skipTaskSync: true });
  assert.equal(renderedRows.length, 2);
  assert.doesNotMatch(quotaCellById.get("agy-a").innerHTML, /agy-quota-delta/, "Cold load must not render delta badges");

  // Step 2: single-account quota(id) renders changed deltas with correct signs, classes, and 8s timer
  await ctx4.window.agyManager.quota("agy-a");
  const quotaHtmlAfterSingle = quotaCellById.get("agy-a").innerHTML;
  assert.match(quotaHtmlAfterSingle, /agy-time-row has-quota-delta" data-quota-provider="gemini"/, "Changed Gemini row must carry has-quota-delta");
  assert.match(quotaHtmlAfterSingle, /agy-time-row has-quota-delta" data-quota-provider="claude"/, "Changed Claude row must carry has-quota-delta");
  assert.match(quotaHtmlAfterSingle, /<span class="agy-quota-delta is-down" data-quota-delta="-4\.5%">-4\.5%<\/span><span class="agy-quota-value">75\.5%<\/span>/);
  assert.match(quotaHtmlAfterSingle, /<span class="agy-quota-delta is-up" data-quota-delta="\+20\.6%">\+20\.6%<\/span><span class="agy-quota-value">90\.6%<\/span>/);
  assert.match(quotaHtmlAfterSingle, /<span class="agy-quota-delta is-down" data-quota-delta="-12\.0%">-12\.0%<\/span><span class="agy-quota-value">88\.0%<\/span>/);
  // Unchanged Claude weekly (50.0% -> 50.0%) must NOT have a delta badge
  assert.match(quotaHtmlAfterSingle, /data-quota-provider="claude"[\s\S]*?<span class="agy-quota-window">周<\/span><span class="agy-quota-bar ok">[\s\S]*?<\/span>50\.0%<\/span>/);

  const deltaTimers = Array.from(scheduledTimers.values()).filter((t) => t.delay === 8000 && !t.cleared);
  assert.equal(deltaTimers.length, 1, "Single-account refresh must schedule one 8000ms clear timer");

  // Fire 8s expiry timer
  fakeNow += 8000;
  deltaTimers[0].fn();
  const quotaHtmlAfterExpiry = quotaCellById.get("agy-a").innerHTML;
  assert.doesNotMatch(quotaHtmlAfterExpiry, /agy-quota-delta/, "Delta badges must clear after 8000ms timer fires");
  assert.doesNotMatch(quotaHtmlAfterExpiry, /has-quota-delta/, "has-quota-delta class must clear after 8000ms timer fires");
  const rerenderedAfterExpiry = ctx4.window.agyManager.renderRow({
    id: "agy-a",
    name: "Account A",
    valid: true,
    quota_cached_at: 1050,
    quota_cache: singleQuotaResponse,
  });
  assert.doesNotMatch(quotaCellHtml(rerenderedAfterExpiry), /agy-quota-delta/, "Subsequent renderRow after 8s must stay clean");

  // Reset to initial state and test incremental load() (quotaAll / #agy-refresh flow)
  presetSeq = 0;
  scheduledTimers.clear();
  const ctx5 = { ...ctx4, window: { localStorage: { getItem: () => null, setItem: () => {} } } };
  vm.createContext(ctx5);
  vm.runInContext(agyManagerSource, ctx5);

  await ctx5.window.agyManager.load({ skipTaskSync: true }); // baseline: seq 0
  await ctx5.window.agyManager.load({ skipTaskSync: true }); // A changes: seq 1
  assert.match(quotaCellById.get("agy-a").innerHTML, /data-quota-delta="-4\.5%"/, "Batch/refresh load() must show delta for updated Account A");
  assert.doesNotMatch(quotaCellById.get("agy-b").innerHTML, /agy-quota-delta/, "Unchanged Account B must not show delta yet");

  // Another load() updates Account B only (Gemini unchanged -> no has-quota-delta on gemini row; Claude weekly 40%->45% +5.0%)
  await ctx5.window.agyManager.load({ skipTaskSync: true }); // seq 2
  const aHtmlWhileBUpdated = quotaCellById.get("agy-a").innerHTML;
  const bHtmlAfterBUpdated = quotaCellById.get("agy-b").innerHTML;
  assert.match(aHtmlWhileBUpdated, /data-quota-delta="-4\.5%"/, "Updating B while A cached_at unchanged must keep A's active 8s delta");
  assert.match(bHtmlAfterBUpdated, /<div class="agy-time-row" data-quota-provider="gemini">/, "Unchanged Gemini provider row must not get has-quota-delta");
  assert.match(bHtmlAfterBUpdated, /<div class="agy-time-row has-quota-delta" data-quota-provider="claude">/, "Changed Claude provider row must get has-quota-delta");
  assert.match(bHtmlAfterBUpdated, /data-quota-delta="\+5\.0%"/);

  // Load where A's cached_at advances with 0% change -> clears A's delta while keeping B's delta
  await ctx5.window.agyManager.load({ skipTaskSync: true }); // seq 3
  assert.doesNotMatch(quotaCellById.get("agy-a").innerHTML, /agy-quota-delta/, "0-delta refresh with newer cached_at must clear Account A's prior delta");
  assert.match(quotaCellById.get("agy-b").innerHTML, /data-quota-delta="\+5\.0%"/, "Account B's untouched 8s delta must remain until its own 8s expires");
}

// When AGY quota result has no Claude information (or no Gemini information), do not render that provider row
{
  for (const [label, sample] of [
    ["partialArgon", samplePartialArgon],
    ["exhaustedArgonModels", sampleExhaustedArgonModels],
    ["disabledArgon", sampleDisabledArgon],
    ["geminiOnly", sampleGeminiOnly],
    [
      "emptyClaudeGroup",
      {
        ok: true,
        models: {
          "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.72, resetTime: "2026-12-10T12:00:00Z" } },
          "claude-opus-4-6-disabled": { disabled: true },
        },
        quotaSummary: {
          groups: [
            {
              displayName: "Gemini Models",
              buckets: [
                { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.88, resetTime: "2026-12-12T00:00:00Z" },
                { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.72, resetTime: "2026-12-10T12:00:00Z" },
              ],
            },
            {
              displayName: "Claude and GPT models",
              buckets: [
                { bucketId: "3p-weekly", window: "weekly" },
                { bucketId: "3p-5h", window: "5h" },
              ],
            },
          ],
        },
      },
    ],
    [
      "gptWithoutClaudeAndNoSummaryGroups",
      {
        ok: true,
        models: {
          "gemini-2.5-pro": { quotaInfo: { remainingFraction: 0.65, resetTime: "2026-12-10T12:00:00Z" } },
          "gpt-oss-120b": { quotaInfo: { remainingFraction: 0.9, resetTime: "2026-12-10T12:00:00Z" } },
        },
        quotaSummary: { groups: [] },
      },
    ],
  ]) {
    const noClaudeRow = agyManager.renderRow({
      id: `agy-no-claude-${label}`,
      name: `No Claude (${label})`,
      email: "no-claude@example.com",
      valid: true,
      current: false,
      quota_cache: sample,
      quota_cached_at: 1700000000,
    });
    assert.match(quotaCellHtml(noClaudeRow), /Gemini/, `${label} must render Gemini row`);
    assert.doesNotMatch(quotaCellHtml(noClaudeRow), />Claude<|data-quota-provider="claude"/, `${label} must not render Claude row in quota cell`);
    assert.doesNotMatch(resetCellHtml(noClaudeRow), />Claude<|data-quota-provider="claude"/, `${label} must not render Claude row in reset cell`);
    assert.doesNotMatch(countdownWeeklyCellHtml(noClaudeRow), />Claude<|data-quota-provider="claude"/, `${label} must not render Claude row in weekly countdown cell`);
    assert.doesNotMatch(countdown5hCellHtml(noClaudeRow), />Claude<|data-quota-provider="claude"/, `${label} must not render Claude row in 5h countdown cell`);
    assert.doesNotMatch(agyQuotaLabel(sample), /Claude/, `${label} terminal label must not contain Claude`);
  }

  // Claude-only quota must hide Gemini row
  const claudeOnlySample = {
    ok: true,
    models: {
      "claude-opus-4-6": { quotaInfo: { remainingFraction: 0.55, resetTime: "2026-12-10T12:00:00Z" } },
    },
    quotaSummary: {
      groups: [
        {
          displayName: "Claude and GPT models",
          buckets: [
            { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.8, resetTime: "2026-12-12T00:00:00Z" },
            { bucketId: "3p-5h", window: "5h", remainingFraction: 0.55, resetTime: "2026-12-10T12:00:00Z" },
          ],
        },
      ],
    },
  };
  const claudeOnlyRow = agyManager.renderRow({
    id: "agy-claude-only",
    name: "Claude Only",
    email: "claude-only@example.com",
    valid: true,
    current: false,
    quota_cache: claudeOnlySample,
    quota_cached_at: 1700000000,
  });
  assert.match(quotaCellHtml(claudeOnlyRow), /Claude/, "Claude-only account must render Claude row");
  assert.doesNotMatch(quotaCellHtml(claudeOnlyRow), /Gemini|data-quota-provider="gemini"/, "Claude-only account must not render Gemini row in quota cell");
  assert.doesNotMatch(resetCellHtml(claudeOnlyRow), /Gemini|data-quota-provider="gemini"/, "Claude-only account must not render Gemini row in reset cell");

  const statusCellHtml = (row) => {
    const match = row.innerHTML.match(/<td class="agy-col-status[\s\S]*?<\/td>/);
    assert.ok(match, "row must contain status cell");
    return match[0];
  };
  const planCellHtml = (row) => {
    const match = row.innerHTML.match(/<td class="agy-col-plan[\s\S]*?<\/td>/);
    assert.ok(match, "row must contain plan cell");
    return match[0];
  };

  const errored403Row = agyManager.renderRow({
    id: "agy-verify-err",
    name: "elissaondricka13",
    email: "elissaondricka13@gmail.com",
    valid: true,
    current: false,
    quota_cache: { ok: false, error: { code: 403, message: "Verify your account to continue." } },
    quota_cached_at: 1700000000,
  });
  const erroredStatus = statusCellHtml(errored403Row);
  assert.match(erroredStatus, /status-badge error[^>]*>不可用</, "Errored account status column must render 不可用");
  assert.doesNotMatch(erroredStatus, />可用</, "Errored account status column must not render 可用");
  assert.match(quotaCellHtml(errored403Row), /Verify your account to continue\./, "Errored account must show error message in quota cell");
  assert.match(planCellHtml(errored403Row), />-<\/span><\/td>/, "Errored account plan badge slot must render '-'");

  const invalidRow = agyManager.renderRow({
    id: "agy-invalid",
    name: "Invalid",
    email: "invalid@example.com",
    valid: false,
    current: false,
  });
  assert.match(statusCellHtml(invalidRow), /status-badge error[^>]*>无效</, "Invalid token account must keep 无效 status badge");
}

console.log("AGY Gemini quota parsing unit tests passed successfully!");
