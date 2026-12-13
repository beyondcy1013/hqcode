import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
const codexSource = fs.readFileSync(path.join(root, "static/app-codex-account-manager.js"), "utf8");
const codebuddySource = fs.readFileSync(path.join(root, "static/app-codebuddy-manager.js"), "utf8");
const agySource = fs.readFileSync(path.join(root, "static/app-agy-manager.js"), "utf8");

function makeElement(tag = "div") {
  const classes = new Set();
  const children = [];
  const attrs = new Map();
  const listeners = new Map();
  return {
    tagName: tag.toUpperCase(),
    children,
    style: {},
    dataset: {},
    hidden: false,
    disabled: false,
    value: "",
    textContent: "",
    innerHTML: "",
    classList: {
      add(...names) { names.forEach((n) => classes.add(n)); },
      remove(...names) { names.forEach((n) => classes.delete(n)); },
      contains(name) { return classes.has(name); },
      toString() { return Array.from(classes).join(" "); },
    },
    set className(val) {
      classes.clear();
      String(val || "").split(/\s+/).filter(Boolean).forEach((n) => classes.add(n));
    },
    get className() { return Array.from(classes).join(" "); },
    appendChild(child) { children.push(child); return child; },
    append(...items) { items.forEach((item) => children.push(item)); },
    replaceChildren(...items) { children.length = 0; children.push(...items); },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    async trigger(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        await fn({ preventDefault() {}, stopPropagation() {}, ...event });
      }
    },
    querySelector(selector) {
      if (selector && selector.startsWith(".")) {
        const cls = selector.slice(1);
        const queue = [...children];
        while (queue.length) {
          const node = queue.shift();
          if (node?.classList?.contains(cls)) return node;
          if (Array.isArray(node?.children)) queue.push(...node.children);
        }
      }
      return null;
    },
    querySelectorAll(selector) {
      if (selector && selector.includes(".terminal-codebuddy-switch-account")) {
        const matched = [];
        const queue = [...children];
        while (queue.length) {
          const node = queue.shift();
          if (node?.classList?.contains("terminal-codebuddy-switch-account")) matched.push(node);
          if (Array.isArray(node?.children)) queue.push(...node.children);
        }
        return matched;
      }
      return [];
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    insertAdjacentHTML() {},
  };
}

function testCodexAccountManagerDisabled() {
  const statusEl = makeElement("div");
  const listEl = makeElement("tbody");
  const refreshAllBtn = makeElement("button");
  const elements = {
    "codex-account-status": statusEl,
    "codex-account-list": listEl,
    "account-refresh-all-quotas": refreshAllBtn,
  };
  const calls = [];
  const menuItemsCaptured = [];

  const sandbox = {
    window: {
      location: { pathname: "/codex_oauth", hash: "" },
      addEventListener() {},
      confirm: () => true,
      WebClxDevinManager: {
        loadAccounts: async () => [
          { id: "dev-1", name: "Devin1", client_type: "cli", active: false, disabled: true },
          { id: "dev-2", name: "Devin2", client_type: "cli", active: false, disabled: false },
          { id: "dev-3", name: "Devin3", client_type: "cli", active: true, disabled: false },
          { id: "dev-4", name: "Devin4", client_type: "cli", active: true, disabled: true },
        ],
        switchAccount: async (acc) => { calls.push(["devin-switch", acc.id]); },
        queryQuota: async (acc) => { calls.push(["devin-quota", acc.id]); return { ok: true }; },
        quotaCell: () => makeElement("td"),
        subscriptionCell: () => makeElement("td"),
      },
      WebClxCodeBuddyManager: {
        loadAccounts: async () => [
          { id: "cb-1", email: "cb1@test", variant: "cn", active: false, disabled: true },
          { id: "cb-2", email: "cb2@test", variant: "cn", active: false, disabled: false },
          { id: "cb-3", email: "cb3@test", variant: "cn", active: true, disabled: false },
          { id: "cb-4", email: "cb4@test", variant: "cn", active: true, disabled: true },
        ],
        switchAccount: async (acc) => { calls.push(["codebuddy-switch", acc.id]); },
      },
    },
    document: {
      getElementById: (id) => elements[id] || null,
      querySelectorAll: () => [],
      createElement: (tag) => makeElement(tag),
      addEventListener() {},
    },
    localStorage: { getItem: () => null, setItem() {} },
    state: {
      claudePresets: [
        { id: "cl-1", name: "Claude1", active: false, disabled: true, base_url: "https://a.test" },
        { id: "cl-2", name: "Claude2", active: false, disabled: false, base_url: "https://b.test" },
        { id: "cl-3", name: "Claude3", active: true, disabled: false, base_url: "https://c.test" },
        { id: "cl-4", name: "Claude4", active: true, disabled: true, base_url: "https://d.test" },
      ],
    },
    createCurrentIndicatorCell: () => makeElement("td"),
    createPresetActionMenu: (items) => {
      menuItemsCaptured.push(items);
      return makeElement("div");
    },
    actionButton: (text) => { const b = makeElement("button"); b.textContent = text; return b; },
    applyClaudePreset: async (id) => { calls.push(["claude-apply", id]); },
    detectUsagePlatform: () => "sub2api",
    queryApiPresetUsage: async (acc) => { calls.push(["api-quota", acc.id]); return { ok: true }; },
    loadClaudePresets: async () => sandbox.state.claudePresets,
    requestJson: async (url, opts = {}) => {
      calls.push([opts.method || "GET", url, opts.body || null]);
      if (url === "/api/auth/codex-accounts") {
        return {
          accounts: [
            { kind: "oauth", id: "oa-1", name: "OA1", active: false, disabled: true },
            { kind: "oauth", id: "oa-2", name: "OA2", active: false, disabled: false },
            { kind: "oauth", id: "oa-3", name: "OA3", active: true, disabled: false },
            { kind: "oauth", id: "oa-4", name: "OA4", active: true, disabled: true },
            { kind: "api", id: "ap-1", name: "AP1", active: false, disabled: true, endpoint: "https://api.minimaxi.com/v1" },
            { kind: "api", id: "ap-2", name: "AP2", active: false, disabled: false, endpoint: "https://api.minimaxi.com/v1" },
            { kind: "api", id: "ap-3", name: "AP3", active: true, disabled: false, endpoint: "https://api.minimaxi.com/v1" },
            { kind: "api", id: "ap-4", name: "AP4", active: true, disabled: true, endpoint: "https://api.minimaxi.com/v1" },
          ],
        };
      }
      if (url === "/api/auth/presets") {
        return {
          presets: [
            { id: "oa-1", name: "OA1", disabled: true, details: {} },
            { id: "oa-2", name: "OA2", disabled: false, details: {} },
            { id: "oa-3", name: "OA3", disabled: false, details: {} },
            { id: "oa-4", name: "OA4", disabled: true, details: {} },
          ],
        };
      }
      if (url === "/api/auth/api-presets") {
        return {
          presets: [
            { id: "ap-1", name: "AP1", disabled: true, base_url: "https://api.minimaxi.com/v1", api_key: "key-1" },
            { id: "ap-2", name: "AP2", disabled: false, base_url: "https://api.minimaxi.com/v1", api_key: "key-2" },
            { id: "ap-3", name: "AP3", disabled: false, base_url: "https://api.minimaxi.com/v1", api_key: "key-3" },
            { id: "ap-4", name: "AP4", disabled: true, base_url: "https://api.minimaxi.com/v1", api_key: "key-4" },
          ],
        };
      }
      if (url === "/api/auth/qoder-accounts") {
        return {
          accounts: [
            { id: "qd-1", name: "QD1", variant: "cn", active: false, disabled: true, valid: true },
            { id: "qd-2", name: "QD2", variant: "cn", active: false, disabled: false, valid: true },
            { id: "qd-3", name: "QD3", variant: "cn", active: true, disabled: false, valid: true },
            { id: "qd-4", name: "QD4", variant: "cn", active: true, disabled: true, valid: true },
          ],
        };
      }
      if (url.endsWith("/refresh-quota")) {
        return { ok: true };
      }
      if (url.endsWith("/disabled")) {
        const parsed = JSON.parse(opts.body || "{}");
        return { ok: true, disabled: parsed.disabled };
      }
      return { ok: true };
    },
    setTimeout,
    clearTimeout,
    URL,
    URLSearchParams,
    Promise,
    Set,
    Map,
    Array,
    Object,
    JSON,
    Number,
    String,
    Boolean,
    Math,
    Date,
    console,
  };
  sandbox.window.WebClxDevinManager && (sandbox.WebClxDevinManager = sandbox.window.WebClxDevinManager);
  sandbox.window.WebClxCodeBuddyManager && (sandbox.WebClxCodeBuddyManager = sandbox.window.WebClxCodeBuddyManager);
  vm.createContext(sandbox);
  vm.runInContext(codexSource, sandbox);

  return (async () => {
    // 1. Verify OAuth quota refresh skips disabled account oa-1, keeps disabled rows below,
    // and renders active enabled oa-3 with clickable "重新切换到此账号".
    sandbox.state.authRefreshErrorsByPresetId = new Map([["oa-2", "refresh_token expired"]]);
    menuItemsCaptured.length = 0;
    await sandbox.window.loadAccountsForKind("oauth");
    assert.equal(listEl.children.length, 4);
    assert.ok(!listEl.children[0].classList.contains("disabled-row"), "enabled oauth row 0 is rendered first");
    assert.ok(!listEl.children[1].classList.contains("disabled-row"), "enabled oauth row 1 is rendered first");
    assert.ok(listEl.children[2].classList.contains("disabled-row"), "disabled oauth row 2 is rendered below");
    assert.ok(listEl.children[3].classList.contains("disabled-row"), "disabled oauth row 3 is rendered below");
    const erroredRow = listEl.children.find((r) => r.classList.contains("error-row"));
    assert.ok(erroredRow, "errored oauth row has error-row class");
    const statusCellOa2 = erroredRow.children[3];
    assert.ok(String(statusCellOa2.title || "").includes("refresh_token expired"), "hover title includes detailed error");

    const oauthReswitch = menuItemsCaptured.find((items) => items[0].label === "重新切换到此账号" && !items[0].disabled);
    const oauthReswitchDisabled = menuItemsCaptured.find((items) => items[0].label === "重新切换到此账号" && items[0].disabled);
    const oauthInactive = menuItemsCaptured.find((items) => items[0].label === "切换到此账号" && !items[0].disabled);
    const oauthInactiveDisabled = menuItemsCaptured.find((items) => items[0].label === "切换到此账号" && items[0].disabled);
    assert.ok(oauthReswitch, "active enabled oauth account renders clickable '重新切换到此账号'");
    assert.ok(oauthReswitchDisabled, "active disabled oauth account renders disabled '重新切换到此账号'");
    assert.ok(oauthInactive, "inactive enabled oauth account renders clickable '切换到此账号'");
    assert.ok(oauthInactiveDisabled, "inactive disabled oauth account renders disabled '切换到此账号'");
    assert.equal(oauthReswitchDisabled.find((i) => i.label === "启用")?.label, "启用");
    assert.equal(oauthInactive.find((i) => i.label === "禁用")?.label, "禁用");

    calls.length = 0;
    await oauthReswitch[0].handler();
    assert.ok(
      calls.some(([m, u]) => m === "PUT" && u === "/api/auth/codex-accounts/oauth/oa-3/apply"),
      "clicking '重新切换到此账号' on active oauth account triggers apply endpoint",
    );

    // Toggle disabled oauth account oa-1 to enabled
    const enableAction = oauthInactiveDisabled.find((i) => i.label === "启用");
    await enableAction.handler();
    assert.ok(
      calls.some(([m, u, b]) => m === "PUT" && u === "/api/auth/presets/oa-1/disabled" && b === '{"disabled":false}'),
      "toggling disabled calls oauth disabled endpoint",
    );

    // Verify active/disabled menu items & re-switch handlers across api, claude, codebuddy, devin, qoder
    const kindExpectations = [
      { kind: "api", path: "/codex_api", inactiveLabel: "切换到此账号", checkCall: () => calls.some(([m, u]) => m === "PUT" && u === "/api/auth/codex-accounts/api/ap-3/apply") },
      { kind: "claude", path: "/claude_api", inactiveLabel: "切换到此账号", checkCall: () => calls.some(([k, id]) => k === "claude-apply" && id === "cl-3") },
      { kind: "codebuddy", path: "/codebuddy", inactiveLabel: "切换到此账号", checkCall: () => calls.some(([k, id]) => k === "codebuddy-switch" && id === "cb-3") },
      { kind: "devin", path: "/devin", inactiveLabel: "应用到 Devin CLI（新进程生效）", checkCall: () => calls.some(([k, id]) => k === "devin-switch" && id === "dev-3") },
      { kind: "qoder", path: "/codex_api/qoder", inactiveLabel: "切换到此账号", checkCall: () => calls.some(([m, u]) => m === "PUT" && u === "/api/auth/qoder-accounts/qd-3/switch") },
    ];
    for (const spec of kindExpectations) {
      menuItemsCaptured.length = 0;
      const kindSandbox = {
        ...sandbox,
        window: { ...sandbox.window, location: { pathname: spec.path, hash: "" } },
      };
      vm.createContext(kindSandbox);
      vm.runInContext(codexSource, kindSandbox);
      await kindSandbox.window.loadAccountsForKind(spec.kind);
      const reswitchEnabled = menuItemsCaptured.find((items) => items[0].label === "重新切换到此账号" && !items[0].disabled);
      const reswitchDisabled = menuItemsCaptured.find((items) => items[0].label === "重新切换到此账号" && items[0].disabled);
      const inactiveEnabled = menuItemsCaptured.find((items) => items[0].label === spec.inactiveLabel && !items[0].disabled);
      assert.ok(reswitchEnabled, `${spec.kind}: active enabled row exposes clickable '重新切换到此账号'`);
      assert.ok(reswitchDisabled, `${spec.kind}: active disabled row exposes disabled '重新切换到此账号'`);
      assert.ok(inactiveEnabled, `${spec.kind}: inactive enabled row exposes clickable '${spec.inactiveLabel}'`);
      calls.length = 0;
      await reswitchEnabled[0].handler();
      assert.ok(spec.checkCall(), `${spec.kind}: clicking '重新切换到此账号' runs the switch/apply flow`);
    }

    // Refresh all quotas on api skips ap-1 and ap-4 (disabled)
    // Re-evaluate in a context whose initial URL is /codex_api so activeKind === "api"
    const apiSandbox = { ...sandbox, window: { ...sandbox.window, location: { pathname: "/codex_api", hash: "" } } };
    vm.createContext(apiSandbox);
    vm.runInContext(codexSource, apiSandbox);
    calls.length = 0;
    await apiSandbox.window.refreshCurrentSubtabAccounts();
    const apiQuotaCalls = calls.filter(([, u]) => String(u).startsWith("/api/quota/query")).map(([, u]) => u);
    assert.ok(apiQuotaCalls.length >= 2, "API refresh queries enabled ap-2 and ap-3");
    assert.ok(apiQuotaCalls.every((u) => u.includes("api_key=key-2") || u.includes("api_key=key-3")), "API refresh skips disabled accounts");
    assert.ok(!apiQuotaCalls.some((u) => u.includes("api_key=key-1") || u.includes("api_key=key-4")), "API refresh skips disabled ap-1/ap-4");
  })();
}

function testCodeBuddyDisabled() {
  const statusEl = makeElement("div");
  const elements = { "codex-account-status": statusEl };
  const queriedIds = [];
  const sandbox = {
    window: { addEventListener() {} },
    document: { getElementById: (id) => elements[id] || null },
    requestJson: async (url) => {
      if (url === "/api/auth/codebuddy-accounts") {
        return [
          { id: "cb-disabled", email: "d@test", disabled: true },
          { id: "cb-enabled", email: "e@test", disabled: false },
        ];
      }
      if (url.includes("/credits")) {
        queriedIds.push(url.split("/")[4]);
        return { ok: true };
      }
      return { ok: true };
    },
    loadCodexAccounts: async () => {},
    setTimeout,
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Date,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(codebuddySource, sandbox);
  return sandbox.window.WebClxCodeBuddyManager.runAllCredits().then((count) => {
    assert.equal(count, 1);
    assert.deepEqual(queriedIds, ["cb-enabled"], "CodeBuddy runAllCredits skips disabled accounts");
  });
}

function testAgyDisabled() {
  const listEl = makeElement("tbody");
  const quotaAllBtn = makeElement("button");
  const testAllBtn = makeElement("button");
  const statusEl = makeElement("div");
  const handlers = {};
  quotaAllBtn.addEventListener = (ev, fn) => { handlers[`quotaAll:${ev}`] = fn; };
  testAllBtn.addEventListener = (ev, fn) => { handlers[`testAll:${ev}`] = fn; };
  const elements = {
    "agy-list": listEl,
    "agy-preset-list": listEl,
    "agy-quota-all": quotaAllBtn,
    "agy-test-all": testAllBtn,
    "agy-status": statusEl,
    "agy-name": makeElement("input"),
    "agy-input": makeElement("textarea"),
    "agy-detect-summary": makeElement("div"),
  };
  const calls = [];
  const menuItems = [];
  const sandbox = {
    window: { addEventListener() {}, confirm: () => true },
    document: {
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeElement(tag),
      addEventListener() {},
    },
    createPresetActionMenu: (items) => { menuItems.push(items); return makeElement("div"); },
    localStorage: { getItem: () => null, setItem() {} },
    fetch: async (url, opts = {}) => {
      calls.push([opts.method || "GET", String(url)]);
      const data = String(url) === "/api/agy/presets"
        ? [
          { id: "agy-1", name: "A1", email: "a1@test", current: false, disabled: true, valid: true },
          { id: "agy-2", name: "A2", email: "a2@test", current: false, disabled: false, valid: true },
        ]
        : { ok: true };
      return {
        ok: true,
        status: 200,
        headers: { get: () => "application/json" },
        json: async () => data,
        text: async () => JSON.stringify(data),
      };
    },
    setTimeout,
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Date,
    Array,
    Object,
    CSS: { escape: (v) => String(v) },
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(agySource, sandbox);

  const rowDisabled = sandbox.window.agyManager.renderRow({
    id: "agy-1", name: "A1", email: "a1@test", current: false, disabled: true, valid: true,
  });
  assert.ok(rowDisabled.classList.contains("disabled-row"), "AGY disabled row has disabled-row");
  assert.equal(menuItems[0][0].disabled, true, "AGY switch disabled for disabled account");
  assert.equal(menuItems[0].find((i) => i.label === "启用")?.label, "启用");

  const rowActiveEnabled = sandbox.window.agyManager.renderRow({
    id: "agy-active", name: "A3", email: "a3@test", current: true, disabled: false, valid: true,
  });
  assert.ok(rowActiveEnabled.classList.contains("current-row"), "AGY active row has current-row");
  assert.equal(menuItems[1][0].label, "重新切换到此账号");
  assert.equal(menuItems[1][0].disabled, false, "AGY active enabled account allows re-switch");

  const rowActiveDisabled = sandbox.window.agyManager.renderRow({
    id: "agy-active-dis", name: "A4", email: "a4@test", current: true, disabled: true, valid: true,
  });
  assert.ok(rowActiveDisabled.classList.contains("disabled-row"), "AGY active disabled row has disabled-row");
  assert.equal(menuItems[2][0].label, "重新切换到此账号");
  assert.equal(menuItems[2][0].disabled, true, "AGY active disabled account keeps re-switch disabled");

  const rowErrored = sandbox.window.agyManager.renderRow({
    id: "agy-err", name: "AErr", email: "err@test", current: false, disabled: false, valid: true,
    quota_cache: { ok: false, error: "401 Unauthorized" },
  });
  assert.ok(rowErrored.classList.contains("error-row"), "AGY errored row has error-row");

  return (async () => {
    await sandbox.window.agyManager.load();
    assert.equal(listEl.children.length, 2);
    assert.ok(!listEl.children[0].classList.contains("disabled-row"), "AGY enabled row is rendered first");
    assert.ok(listEl.children[1].classList.contains("disabled-row"), "AGY disabled row is rendered below");

    calls.length = 0;
    await sandbox.window.agyManager.quotaAll();
    assert.ok(calls.some(([, u]) => u === "/api/agy/presets/agy-2/quota"));
    assert.ok(!calls.some(([, u]) => u === "/api/agy/presets/agy-1/quota"), "AGY quotaAll skips disabled");

    calls.length = 0;
    await handlers["testAll:click"]();
    assert.ok(calls.some(([, u]) => u === "/api/agy/presets/agy-2/test"));
    assert.ok(!calls.some(([, u]) => u === "/api/agy/presets/agy-1/test"), "AGY testAll skips disabled");
  })();
}

async function testTerminalCodeBuddyReswitch() {
  const terminalCodebuddySource = fs.readFileSync(
    path.join(root, "static/terminal-codebuddy-account.js"),
    "utf8",
  );
  const dialog = makeElement("dialog");
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const body = makeElement("div");
  dialog.append(body);
  const trigger = makeElement("button");
  const refreshBtn = makeElement("button");
  const closeBtn = makeElement("button");
  const updatedEl = makeElement("span");
  const elements = {
    "terminal-codebuddy-account-dialog": dialog,
    "terminal-codebuddy-account-button": trigger,
    "terminal-codebuddy-account-body": body,
    "terminal-codebuddy-account-refresh": refreshBtn,
    "terminal-codebuddy-account-close": closeBtn,
    "terminal-codebuddy-account-updated": updatedEl,
  };
  const confirmMessages = [];
  const fetchCalls = [];
  const sandbox = {
    window: {
      confirm: (msg) => { confirmMessages.push(msg); return true; },
      setTimeout,
      clearTimeout,
    },
    document: {
      readyState: "complete",
      getElementById: (id) => elements[id] || null,
      createElement: (tag) => makeElement(tag),
      querySelectorAll: (selector) => (
        String(selector).includes("terminal-codebuddy-account-dialog")
          ? dialog.querySelectorAll(selector)
          : []
      ),
      addEventListener() {},
    },
    fetch: async (url, opts = {}) => {
      fetchCalls.push([opts.method || "GET", String(url)]);
      let payload = { ok: true };
      if (String(url) === "/api/auth/codebuddy-accounts") {
        payload = [
          { id: "cb-active-enabled", email: "active@test", active: true, disabled: false, credits: { totalRemaining: 100 } },
          { id: "cb-active-disabled", email: "active-dis@test", active: true, disabled: true, credits: { totalRemaining: 50 } },
          { id: "cb-inactive-enabled", email: "inactive@test", active: false, disabled: false, credits: { totalRemaining: 80 } },
        ];
      } else if (String(url).endsWith("/credits")) {
        payload = { ok: true, totalRemaining: 100 };
      }
      return {
        ok: true,
        status: 200,
        json: async () => payload,
      };
    },
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date,
    Math,
    Error,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(terminalCodebuddySource, sandbox);

  await trigger.trigger("click");
  await new Promise((r) => setTimeout(r, 10));

  const switchBtn0 = body.querySelector(".terminal-codebuddy-switch-account");
  assert.ok(switchBtn0, "active enabled CodeBuddy account should render switch button");
  assert.equal(switchBtn0.textContent, "重新切换到此账号");
  assert.equal(switchBtn0.disabled, false);

  await switchBtn0.trigger("click");
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    confirmMessages.some((m) => String(m).startsWith("重新切换到 ")),
    "re-switch confirmation prompt should say '重新切换到'",
  );
  assert.ok(
    fetchCalls.some(([m, u]) => m === "PUT" && u === "/api/auth/codebuddy-accounts/cb-active-enabled/switch"),
    "clicking '重新切换到此账号' in terminal CodeBuddy popover calls switch API",
  );

  // Advance to cb-active-disabled
  const nav0 = body.querySelector(".terminal-codebuddy-switch");
  await nav0.children[2].trigger("click");
  const switchBtn1 = body.querySelector(".terminal-codebuddy-switch-account");
  assert.equal(switchBtn1.textContent, "重新切换到此账号");
  assert.equal(switchBtn1.disabled, true, "active disabled CodeBuddy button must stay disabled");

  // Refreshing while busy ends must preserve disabled state for disabled account
  await refreshBtn.trigger("click");
  await new Promise((r) => setTimeout(r, 10));
  const switchBtn1AfterRefresh = body.querySelector(".terminal-codebuddy-switch-account");
  assert.equal(switchBtn1AfterRefresh.disabled, true, "disabled CodeBuddy button stays disabled after setBusy(false)");

  // Advance to cb-inactive-enabled
  const nav1 = body.querySelector(".terminal-codebuddy-switch");
  await nav1.children[2].trigger("click");
  const switchBtn2 = body.querySelector(".terminal-codebuddy-switch-account");
  assert.equal(switchBtn2.textContent, "切换到此账号");
  assert.equal(switchBtn2.disabled, false);
}

await testCodexAccountManagerDisabled();
await testCodeBuddyDisabled();
await testAgyDisabled();
await testTerminalCodeBuddyReswitch();
console.log("PASS account-disabled: all 7 agent account types support disabled state, gray styling, clickable active re-switch, and skip batch refresh/test.");
