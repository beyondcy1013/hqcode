import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const root = path.resolve(import.meta.dirname, "..");
const indexHtml = fs.readFileSync(path.join(root, "static/index.html"), "utf8");
const noteEditorSource = fs.readFileSync(path.join(root, "static/app-account-note-editor.js"), "utf8");
const codexSource = fs.readFileSync(path.join(root, "static/app-codex-account-manager.js"), "utf8");
const agySource = fs.readFileSync(path.join(root, "static/app-agy-manager.js"), "utf8");

// 1. HTML headers and script order
assert.match(
  indexHtml,
  /<table class="[^"]*codex-account-table[^"]*">[\s\S]*?<th>名称<\/th>\s*<th class="codex-account-note-column">备注<\/th>\s*<th>账号 \/ 凭据<\/th>/,
  "codex-account-table must include 备注 column after 名称",
);
assert.match(
  indexHtml,
  /<table class="[^"]*agy-table[^"]*">[\s\S]*?<th class="agy-col-email">邮箱<\/th>\s*<th class="agy-col-note">备注<\/th>\s*<th class="agy-col-status">状态<\/th>/,
  "agy-table must include 备注 column after 邮箱",
);
const noteScriptIdx = indexHtml.indexOf("app-account-note-editor.js");
const codexScriptIdx = indexHtml.indexOf("app-codex-account-manager.js");
const agyScriptIdx = indexHtml.indexOf("app-agy-manager.js");
assert.ok(noteScriptIdx > 0 && codexScriptIdx > noteScriptIdx && agyScriptIdx > noteScriptIdx, "note editor script must load before account managers");

function makeElement(tag = "div") {
  const classes = new Set();
  const children = [];
  const attrs = new Map();
  const listeners = new Map();
  let _innerHTML = "";
  let _textContent = "";
  const el = {
    tagName: tag.toUpperCase(),
    children,
    style: {},
    dataset: {},
    hidden: false,
    disabled: false,
    tabIndex: -1,
    value: "",
    title: "",
    focused: false,
    selected: false,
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
    set textContent(v) {
      _textContent = v == null ? "" : String(v);
      children.length = 0;
      _innerHTML = _textContent;
    },
    get textContent() {
      if (_textContent) return _textContent;
      return children.map((c) => c.textContent).join("");
    },
    set innerHTML(v) {
      _innerHTML = v == null ? "" : String(v);
      _textContent = "";
    },
    get innerHTML() { return _innerHTML; },
    appendChild(child) {
      _textContent = "";
      children.push(child);
      return child;
    },
    append(...items) {
      _textContent = "";
      items.forEach((item) => children.push(item));
    },
    replaceChildren(...items) {
      _textContent = "";
      children.length = 0;
      children.push(...items);
    },
    insertAdjacentHTML(_pos, html) {
      _innerHTML += html;
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k); },
    focus() { el.focused = true; },
    select() { el.selected = true; },
    contains(node) { return node === el || children.includes(node); },
    addEventListener(type, fn) {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    async trigger(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        await fn({ preventDefault() {}, stopPropagation() {}, target: el, ...event });
      }
    },
    querySelector(selector) {
      const cls = selector.startsWith(".") ? selector.slice(1) : null;
      if (!cls) return null;
      const queue = [...children];
      while (queue.length) {
        const node = queue.shift();
        if (node?.classList?.contains(cls)) return node;
        if (Array.isArray(node?.children)) queue.push(...node.children);
      }
      return null;
    },
  };
  return el;
}

// 2. Unit test shared inline editor
{
  const saves = [];
  let failSave = false;
  const ctx = {
    document: { createElement: (tag) => makeElement(tag) },
    window: { getSelection: () => null },
    globalThis: null,
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  vm.runInContext(noteEditorSource, ctx);

  const cell = ctx.createAccountNoteCell({
    note: "  初始备注  ",
    onSave: async (next) => {
      saves.push(next);
      if (failSave) throw new Error("save failed");
      return next;
    },
  });

  assert.equal(cell.textContent, "初始备注");
  assert.equal(cell.querySelector(".account-note-text")?.classList.contains("is-empty"), false);

  // Click opens input and Escape cancels without saving
  await cell.trigger("click", { detail: 1 });
  let input = cell.querySelector(".account-note-input");
  assert.ok(input && input.value === "初始备注");
  input.value = "临时修改";
  await input.trigger("keydown", { key: "Escape" });
  assert.equal(saves.length, 0, "Escape must not save");
  assert.equal(cell.textContent, "初始备注");

  // Unchanged blur does not save
  await cell.trigger("click", { detail: 1 });
  input = cell.querySelector(".account-note-input");
  await input.trigger("blur");
  assert.equal(saves.length, 0, "Unchanged value must not save");

  // IME Enter does not commit; normal Enter commits once even if blur fires right after
  await cell.trigger("click", { detail: 1 });
  input = cell.querySelector(".account-note-input");
  input.value = "  新备注内容  ";
  await input.trigger("keydown", { key: "Enter", isComposing: true });
  assert.equal(saves.length, 0, "IME composition Enter must not commit");
  await input.trigger("keydown", { key: "Enter", isComposing: false });
  await input.trigger("blur");
  assert.deepEqual(saves, ["新备注内容"], "Enter + blur must save exactly once");
  assert.equal(cell.textContent, "新备注内容");

  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  // Failed save reverts to persisted value
  failSave = true;
  await cell.trigger("click", { detail: 1 });
  input = cell.querySelector(".account-note-input");
  input.value = "失败修改";
  await input.trigger("blur");
  await flush();
  assert.equal(cell.textContent, "新备注内容", "failed save must revert to persisted value");

  // Clearing note renders '-' with .is-empty
  failSave = false;
  await cell.trigger("click", { detail: 1 });
  input = cell.querySelector(".account-note-input");
  input.value = "   ";
  await input.trigger("keydown", { key: "Enter" });
  await flush();
  assert.equal(cell.textContent, "-");
  assert.equal(cell.querySelector(".account-note-text")?.classList.contains("is-empty"), true);
}

// 3. Shared codex-account-table note rendering and endpoint routing for all account kinds
{
  const calls = [];
  const listEl = makeElement("tbody");
  const statusEl = makeElement("div");
  const byId = {
    "codex-account-list": listEl,
    "codex-account-status": statusEl,
    "account-usage-window": { value: "48h", addEventListener() {} },
  };
  const ctx = {
    document: {
      getElementById: (id) => byId[id] || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag) => makeElement(tag),
      addEventListener() {},
    },
    window: {
      location: { pathname: "/codex_api", hash: "", search: "" },
      addEventListener() {},
      getSelection: () => null,
      history: { replaceState() {}, pushState() {} },
      localStorage: { getItem: () => null, setItem() {} },
    },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    globalThis: null,
    state: {
      claudePresets: [
        { id: "cl-1", name: "Claude 1", base_url: "https://c.test", masked_auth_token: "sk-***", note: "Claude 备注" },
      ],
    },
    createPresetActionMenu: () => makeElement("div"),
    createCurrentIndicatorCell: () => makeElement("td"),
    loadClaudePresets: async () => [],
    WebClxCodeBuddyManager: {
      loadAccounts: async () => [{ id: "cb-1", email: "cb@test", variant: "cn", note: "CB 备注" }],
      creditsTotalCell: () => makeElement("td"),
      creditsBreakdownCell: () => makeElement("td"),
      creditsExpiryCell: () => makeElement("td"),
    },
    WebClxDevinManager: {
      loadAccounts: async () => [{ id: "dv-1", name: "Devin 1", client_type: "cli", note: "Devin 备注" }],
      quotaCell: () => makeElement("td"),
      subscriptionCell: () => makeElement("td"),
    },
    requestJson: async (url, opts = {}) => {
      calls.push([opts.method || "GET", url, opts.body ? JSON.parse(opts.body) : null]);
      if (url === "/api/auth/codex-accounts") {
        return {
          accounts: [
            { kind: "oauth", id: "oa-1", name: "OAuth 1", note: "OAuth 备注" },
            { kind: "api", id: "ap-1", name: "API 1", note: "API 备注" },
          ],
        };
      }
      if (url === "/api/auth/api-presets") return { presets: [] };
      if (url === "/api/auth/presets") return { presets: [] };
      if (url === "/api/auth/qoder-accounts") {
        return { accounts: [{ id: "qd-1", name: "Qoder 1", variant: "intl", valid: true, note: "Qoder 备注" }] };
      }
      if (url.endsWith("/note")) {
        const body = JSON.parse(opts.body || "{}");
        return { ok: true, note: body.note || null };
      }
      return {};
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
    Map,
    Set,
    URL,
    URLSearchParams,
    encodeURIComponent,
  };
  const cases = [
    ["oauth", "/codex_oauth", "OAuth 备注", "/api/auth/presets/oa-1/note", "新 OAuth 备注"],
    ["api", "/codex_api", "API 备注", "/api/auth/api-presets/ap-1/note", "新 API 备注"],
    ["claude", "/claude_api", "Claude 备注", "/api/auth/claude-presets/cl-1/note", "新 Claude 备注"],
    ["codebuddy", "/codebuddy", "CB 备注", "/api/auth/codebuddy-accounts/cb-1/note", "新 CB 备注"],
    ["devin", "/devin", "Devin 备注", "/api/auth/devin-accounts/dv-1/note", "新 Devin 备注"],
    ["qoder", "/codex_api/qoder", "Qoder 备注", "/api/auth/qoder-accounts/qd-1/note", "新 Qoder 备注"],
  ];

  for (const [kind, routePath, initialNote, expectedEndpoint, nextNote] of cases) {
    listEl.replaceChildren();
    const kindCtx = {
      ...ctx,
      window: { ...ctx.window, location: { pathname: routePath, hash: "", search: "" } },
    };
    kindCtx.globalThis = kindCtx;
    vm.createContext(kindCtx);
    vm.runInContext(noteEditorSource, kindCtx);
    vm.runInContext(codexSource, kindCtx);
    await kindCtx.window.loadAccountsForKind(kind);
    assert.equal(listEl.children.length, 1, `${routePath} should render 1 account row`);
    const noteCell = listEl.children[0].querySelector(".account-note-cell");
    assert.ok(noteCell, `${routePath} must render .account-note-cell`);
    assert.equal(noteCell.textContent, initialNote, `${routePath} must display persisted note`);

    await noteCell.trigger("click", { detail: 1 });
    const input = noteCell.querySelector(".account-note-input");
    assert.ok(input, `${routePath} click must open inline input`);
    input.value = nextNote;
    await input.trigger("keydown", { key: "Enter" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.ok(
      calls.some(([m, u, b]) => m === "PUT" && u === expectedEndpoint && b?.note === nextNote),
      `${routePath} must PUT note to ${expectedEndpoint}`,
    );
    assert.equal(noteCell.textContent, nextNote, `${routePath} must show saved note`);
  }
}

// 4. AGY table note rendering and PUT /api/agy/presets/:id/note
{
  const agyCalls = [];
  const tbody = makeElement("tbody");
  const ctxAgy = {
    document: {
      getElementById: (id) => (id === "agy-preset-list" ? tbody : null),
      createElement: (tag) => makeElement(tag),
    },
    window: {
      localStorage: { getItem: () => null, setItem() {} },
      getSelection: () => null,
    },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    globalThis: null,
    fetch: async (url, opts = {}) => {
      agyCalls.push([opts.method || "GET", url, opts.body ? JSON.parse(opts.body) : null]);
      if (url === "/api/agy/presets") {
        return {
          ok: true,
          json: async () => [{
            id: "agy-1",
            name: "AGY 1",
            email: "agy@test",
            valid: true,
            note: "AGY 原备注",
          }],
        };
      }
      if (url === "/api/agy/presets/agy-1/note") {
        const body = JSON.parse(opts.body || "{}");
        return { ok: true, json: async () => ({ ok: true, id: "agy-1", note: body.note || null }) };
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
    encodeURIComponent,
  };
  ctxAgy.globalThis = ctxAgy;
  vm.createContext(ctxAgy);
  vm.runInContext(noteEditorSource, ctxAgy);
  vm.runInContext(agySource, ctxAgy);

  await ctxAgy.window.agyManager.load({ skipTaskSync: true });
  assert.equal(tbody.children.length, 1);
  const agyRow = tbody.children[0];
  assert.match(agyRow.innerHTML, /<td class="agy-col-note account-note-cell"[^>]*>[\s\S]*AGY 原备注/, "AGY row must render 备注 cell");
}

console.log("All LLM account note column tests passed!");
