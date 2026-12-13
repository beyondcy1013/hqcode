import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const staticRoot = new URL("../static/", import.meta.url);
const artifactsRsPath = new URL("../src/artifacts.rs", import.meta.url);
const CJK_RE = /[\u4e00-\u9fff]/;

function readStatic(fileName) {
  return fs.readFileSync(new URL(fileName, staticRoot), "utf8");
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&#10;/g, "\n")
    .replace(/&#13;/g, "\r")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function extractHtmlCjkItems(html) {
  const items = new Set();
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  for (const tagMatch of stripped.matchAll(/<([a-zA-Z0-9-]+)\b([^>]*)>/g)) {
    const attrs = tagMatch[2];
    for (const attrMatch of attrs.matchAll(
      /\b(aria-label|aria-description|placeholder|title|alt)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi,
    )) {
      const val = decodeHtmlEntities((attrMatch[2] ?? attrMatch[3] ?? "").trim());
      if (CJK_RE.test(val)) items.add(val);
    }
    if (tagMatch[1].toLowerCase() === "input") {
      const typeMatch = attrs.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
      const inputType = (typeMatch?.[1] ?? typeMatch?.[2] ?? "text").toLowerCase();
      if (["button", "submit", "reset"].includes(inputType)) {
        const valMatch = attrs.match(/\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
        const val = decodeHtmlEntities((valMatch?.[1] ?? valMatch?.[2] ?? "").trim());
        if (CJK_RE.test(val)) items.add(val);
      }
    }
  }

  const textOnly = stripped.replace(/<[^>]+>/g, "\n");
  for (const line of textOnly.split("\n")) {
    const trimmed = decodeHtmlEntities(line.trim());
    if (trimmed && CJK_RE.test(trimmed)) items.add(trimmed);
  }
  return [...items];
}

function createRuntimeContext({ locale = "en", title = "登录", stored = new Map(), onConfirm } = {}) {
  const cookies = [];
  const noopEl = () => ({
    id: "",
    className: "",
    innerHTML: "",
    options: [],
    append() {},
    replaceWith() {},
    addEventListener() {},
    querySelector() {
      return noopEl();
    },
    setAttribute() {},
  });
  const context = {
    window: null,
    document: {
      title,
      cookie: "",
      readyState: "complete",
      body: noopEl(),
      addEventListener() {},
      createElement: noopEl,
      querySelector() {
        return null;
      },
      createTreeWalker() {
        return { nextNode: () => null };
      },
      getElementById() {
        return null;
      },
      documentElement: { dataset: {}, lang: "" },
    },
    localStorage: {
      getItem(k) {
        return stored.get(k) ?? null;
      },
      setItem(k, v) {
        stored.set(k, v);
      },
    },
    navigator: { language: locale, languages: [locale] },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, DOCUMENT_NODE: 9 },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    MutationObserver: class {
      observe() {}
    },
    CustomEvent: class {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    alert(msg) {
      return msg;
    },
    confirm(msg) {
      if (onConfirm) return onConfirm(msg);
      return true;
    },
    prompt(msg, def) {
      return def ?? msg;
    },
  };
  Object.defineProperty(context.document, "cookie", {
    get() {
      return cookies.join("; ");
    },
    set(v) {
      cookies.push(String(v));
    },
  });
  context.window = context;
  context.window.dispatchEvent = () => {};

  vm.createContext(context);
  vm.runInContext(readStatic("i18n.js"), context, { filename: "i18n.js" });
  vm.runInContext(readStatic("i18n-en.js"), context, { filename: "i18n-en.js" });
  return { context, cookies, stored };
}

test("all HTML entry points and downloads page load i18n.js before i18n-en.js", () => {
  for (const page of [
    "index.html",
    "terminal.html",
    "login.html",
    "collaboration.html",
    "agent-profiles.html",
    "agent.html",
  ]) {
    const html = readStatic(page);
    assert.match(
      html,
      /<script defer src="\/assets\/i18n\.js\?v=[^"]+"><\/script>/,
      `${page} should load i18n.js with a version query`,
    );
    assert.match(
      html,
      /<script defer src="\/assets\/i18n-en\.js\?v=[^"]+"><\/script>/,
      `${page} should load i18n-en.js with a version query`,
    );
    assert.ok(
      html.indexOf("/assets/i18n.js") < html.indexOf("/assets/i18n-en.js"),
      `${page} should load i18n.js before i18n-en.js`,
    );
  }
  const artifactsRs = fs.readFileSync(artifactsRsPath, "utf8");
  assert.match(artifactsRs, /<script defer src="\/assets\/i18n\.js\?v=[^"]+"><\/script>/);
  assert.match(artifactsRs, /<script defer src="\/assets\/i18n-en\.js\?v=[^"]+"><\/script>/);
  assert.ok(artifactsRs.includes('class="browser-topbar-spacer"'));
  assert.ok(readStatic("agent.html").includes('class="browser-topbar-spacer"'));
});

test("every static HTML CJK label, attribute, and title translates cleanly in English mode", () => {
  const { context } = createRuntimeContext({ locale: "en" });
  const pages = [
    "index.html",
    "terminal.html",
    "login.html",
    "collaboration.html",
    "agent-profiles.html",
    "agent.html",
  ];

  const untranslated = [];
  for (const page of pages) {
    const items = extractHtmlCjkItems(readStatic(page));
    assert.ok(items.length > 0, `${page} should yield extractable CJK UI strings`);
    for (const item of items) {
      const translated = context.webclxI18n.translate(item, "en");
      if (CJK_RE.test(translated)) {
        untranslated.push(`${page}: ${JSON.stringify(item)} -> ${JSON.stringify(translated)}`);
      }
    }
  }
  assert.deepEqual(untranslated, [], `Untranslated HTML items:\n${untranslated.join("\n")}`);
});

test("native dialogs, login errors, document.title, and cookie sync work bidirectionally", () => {
  let seenConfirm = "";
  const { context, cookies } = createRuntimeContext({
    locale: "en",
    onConfirm(msg) {
      seenConfirm = msg;
      return true;
    },
  });

  assert.ok(cookies.some((c) => c.includes("hqcode_locale=en")));
  assert.equal(context.webclxI18n.translate("用户名或密码错误", "en"), "Invalid username or password");
  assert.equal(
    context.webclxI18n.translate("Invalid username or password", "zh-CN"),
    "用户名或密码错误",
  );
  assert.equal(
    context.webclxI18n.translate("WebUI 登录密码已更新，请重新登录。", "en"),
    "The WebUI login password was updated. Sign in again.",
  );

  context.window.confirm('确定删除预设"demo-preset"吗？');
  assert.equal(seenConfirm, 'Delete preset "demo-preset"?');

  for (const sample of [
    "删除这个 AGY 预设？",
    '确定删除智能体“reviewer”吗？',
    "确定导入 3 个 AGY 账号吗？相同邮箱会更新已有 refresh token。",
    "确定导入 2 个 CodeBuddy 账号吗？",
    "删除选中的 4 个 frpc 节点？",
    "从本机导入 5 个工作流条目，将替换当前列表，确定继续吗？",
    "确定要清除本终端的所有对话史吗？清除后不可恢复。",
    "共 3 个项目，12 个产物",
    "15 分钟前",
    "请先选择一个终端会话。",
    "正在创建新终端…",
    "codex-1 (离线)",
    "reviewer · 正在启动",
    "docs/todo.md（未创建）",
    "· 7 处",
    "term-2 已放入隐藏专区，10 秒后关闭（按 Ctrl+Alt+Z 撤回）…",
  ]) {
    const out = context.webclxI18n.translate(sample, "en");
    assert.equal(CJK_RE.test(out), false, `Expected full translation for ${sample}, got ${out}`);
  }

  context.webclxI18n.setLocale("zh-CN");
  assert.ok(cookies[cookies.length - 1].includes("hqcode_locale=zh-CN"));
  assert.equal(context.webclxI18n.translate("设置", "zh-CN"), "设置");
});

test("i18n runtime translates document.title even with server hostname suffix", () => {
  const { context } = createRuntimeContext({
    locale: "zh-CN",
    title: "登录 · HQCode - my-linux-host",
  });
  context.webclxI18n.setLocale("en");
  assert.equal(context.document.title, "Sign in · HQCode - my-linux-host");
  context.webclxI18n.setLocale("zh-CN");
  assert.equal(context.document.title, "登录 · HQCode - my-linux-host");
});

test("i18n runtime ignores script/style/textarea/.xterm/data-no-i18n text nodes", () => {
  const { context } = createRuntimeContext({ locale: "en" });

  const makeEl = (tagName, classList = [], attrs = {}) => ({
    nodeType: 1,
    tagName,
    parentNode: null,
    classList: { contains: (c) => classList.includes(c) },
    hasAttribute: (k) => k in attrs,
    getAttribute: (k) => attrs[k] ?? null,
    setAttribute(k, v) {
      attrs[k] = v;
    },
  });
  const makeText = (parent, value) => ({ nodeType: 3, parentNode: parent, nodeValue: value });

  const xtermRoot = makeEl("DIV", ["xterm"]);
  const xtermText = makeText(xtermRoot, "设置");
  const scriptEl = makeEl("SCRIPT");
  const scriptText = makeText(scriptEl, "设置");
  const textareaEl = makeEl("TEXTAREA", [], { placeholder: "输入或粘贴要定时发送的内容（支持多行）..." });
  const textareaText = makeText(textareaEl, "设置");
  const buttonEl = makeEl("BUTTON");
  const buttonText = makeText(buttonEl, "设置");

  context.document.createTreeWalker = () => ({ nextNode: () => null });
  for (const node of [xtermText, scriptText, textareaText, buttonText]) {
    context.webclxI18n.apply(node);
  }
  context.webclxI18n.apply(textareaEl);

  assert.equal(xtermText.nodeValue, "设置");
  assert.equal(scriptText.nodeValue, "设置");
  assert.equal(textareaText.nodeValue, "设置");
  assert.equal(buttonText.nodeValue, "Settings");
  assert.equal(
    textareaEl.getAttribute("placeholder"),
    "Enter or paste scheduled message (multiline supported)...",
  );
});
