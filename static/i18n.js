(() => {
  "use strict";

  const STORAGE_KEY = "webclx:locale";
  const COOKIE_NAME = "hqcode_locale";
  const DEFAULT_LOCALE = "zh-CN";
  const supportedLocales = ["zh-CN", "en"];
  const localeLabels = Object.assign(Object.create(null), {
    "zh-CN": "中文",
    en: "English",
    "zh-TW": "繁體中文",
    ja: "日本語",
    ko: "한국어",
  });
  const translatedAttributes = ["aria-label", "aria-description", "placeholder", "title", "alt"];
  const VALUE_TRANSLATED_INPUT_TYPES = new Set(["button", "submit", "reset"]);

  const baseEnglish = Object.freeze({
    "终端管理": "Terminals",
    "工作区": "Workspace",
    "历史工作区": "Workspace history",
    "设置": "Settings",
    "远程桌面": "Remote desktop",
    "归档列表": "Archives",
    "归档": "Archive",
    "闲置": "Idle",
    "选择闲置终端": "Choose idle terminal",
    "编译产物": "Build artifacts",
    "目录浏览": "Files",
    "当前目录：": "Current directory:",
    "当前目录路径": "Current directory path",
    "复制当前目录路径": "Copy current directory path",
    "复制历史工作区当前目录路径": "Copy workspace history current directory path",
    "点击复制当前路径": "Copy the current path",
    "当前目录终端": "Open terminal here",
    "跳转收藏": "Open favorite",
    "切换终端": "Switch terminal",
    "正在读取当前目录终端会话…": "Loading terminal sessions...",
    "直接在当前页面显示的目录新建终端，不跟随下拉框切换": "Create a terminal in the displayed directory without following the selector",
    "显示隐藏文件": "Show hidden files",
    "操作": "Actions",
    "收藏": "Favorite",
    "图标": "Icon",
    "名称": "Name",
    "大小": "Size",
    "目录": "Directory",
    "标题": "Title",
    "匹配": "Match",
    "进入": "Open",
    "编辑": "Edit",
    "改名": "Rename",
    "结束": "End",
    "指定": "Choose",
    "文本编辑": "Text editor",
    "尚未打开文件": "No file open",
    "仅支持 UTF-8 文本文件": "UTF-8 text files only",
    "剪贴板导入": "Import clipboard",
    "保存文件": "Save file",
    "点击左侧文件可在这里查看和修改内容。": "Select a file to view and edit it here.",
    "系统": "System",
    "终端": "Terminal",
    "终端工具": "Terminal tools",
    "移动端终端特殊按键": "Mobile terminal special keys",
    "webClx 顶级导航": "Primary navigation",
    "HQCode 顶级导航": "Primary navigation",
    "输入": "Input",
    "工作流": "Workflows",
    "外观": "Appearance",
    "任务": "Tasks",
    "构建": "Build",
    "智能体": "Agents",
    "大模型类型": "Model type",
    "网络": "Network",
    "维护": "Maintenance",
    "菜单": "Menu",
    "保存": "Save",
    "取消": "Cancel",
    "关闭": "Close",
    "确认": "Confirm",
    "删除": "Delete",
    "刷新": "Refresh",
    "刷新终端": "Refresh terminals",
    "清除": "Clear",
    "搜索": "Search",
    "搜索终端输出": "Search terminal output",
    "选择活动终端": "Choose active terminal",
    "全部终端会话": "All terminal sessions",
    "新建终端": "New terminal",
    "新开终端": "Open new terminal",
    "新开终端默认行为": "Default behavior for opening a new terminal",
    "通过对话框新开": "Open through dialog",
    "直接新开": "Open directly",
    "对话框会复用现有预设启动界面，并默认选择新会话和当前默认预设。": "The dialog reuses the preset launcher and defaults to a new session with the current default preset.",
    "打开终端": "Open terminal",
    "复制": "Copy",
    "复制终端名": "Copy terminal name",
    "替换终端名": "Replace terminal name",
    "复制全部": "Copy all",
    "复制当前窗口": "Copy current window",
    "复制整个终端": "Copy entire terminal",
    "新开": "Open new",
    "工作目录": "Working directory",
    "选择历史工作区": "Choose a recent workspace",
    "浏览…": "Browse...",
    "浏览并选择工作目录": "Browse for a working directory",
    "目录路径": "Directory path",
    "选择目录": "Choose directory",
    "此目录下没有子目录。": "This directory has no subdirectories.",
    "终端名称": "Terminal name",
    "执行方式": "Execution mode",
    "预设作用范围": "Preset scope",
    "会话动作": "Session action",
    "初始提示词": "Initial prompt",
    "快速后缀": "Quick suffix",
    "原终端名": "Original terminal name",
    "交互终端": "Interactive terminal",
    "终端任务": "Terminal task",
    "仅本终端使用该预设": "Use this preset only in this terminal",
    "全局切换到该预设": "Switch globally to this preset",
    "指定预设终端": "Terminal with selected preset",
    "指定预设+fork": "Selected preset + fork",
    "指定预设+resume": "Selected preset + resume",
    "输入后自动添加到编号后": "Appended after the automatic number",
    "提取原后缀": "Extract original suffix",
    "导入标题": "Import title",
    "新建": "New",
    "新建会话": "New session",
    "+ 新建会话": "+ New session",
    "+ 新建": "+ New",
    "Agent 会话": "Agent sessions",
    "新 Agent 会话": "New Agent session",
    "新建智能体": "New agent",
    "新建智能体会话": "New agent session",
    "打开": "Open",
    "打开最近的智能体会话": "Open the latest agent session",
    "或点击左上角菜单查看已有会话": "Or use the top-left menu to view existing sessions",
    "通过自然语言驱动 Codex skill 和命令执行": "Use natural language to run Codex Skills and commands",
    "代理设置": "Proxy setup",
    "工作代理": "Work agent",
    "智能体工厂": "Agent factory",
    "检查并配置本机 Mihomo 代理，处理节点、连通性和代理环境问题。": "Inspect and configure the local Mihomo proxy, including nodes, connectivity, and proxy environment issues.",
    "在 /home/third_party 中接收并处理通用开发与运维任务。": "Handle general development and operations tasks in the workspace.",
    "根据需求创建、修改和检查终端智能体，并维护预设、目录、Skill 与初始任务配置。": "Create, update, and inspect terminal agents, including presets, directories, Skills, and initial tasks.",
    "内置 Agent 可检查和修改工作区、运行验证，也能按需使用专项 skill。": "The built-in Agent can inspect and edit the workspace, run verification, and use specialized Skills.",
    "发送": "Send",
    "发送消息": "Send message",
    "停止": "Stop",
    "继续": "Continue",
    "加载中…": "Loading...",
    "运行中": "Running",
    "工作中": "Working",
    "待查看": "Ready to review",
    "空闲": "Idle",
    "已完成": "Completed",
    "失败": "Failed",
    "错误": "Error",
    "账号": "Username",
    "密码": "Password",
    "登录": "Sign in",
    "登录中…": "Signing in...",
    "请输入账号和密码": "Enter your username and password",
    "用户名不能为空": "Username cannot be empty",
    "用户名或密码错误": "Invalid username or password",
    "登录失败，请检查账号和密码": "Sign-in failed. Check your username and password.",
    "登录请求过多，请稍后重试": "Too many sign-in requests. Try again shortly.",
    "密码校验请求过多，请稍后重试": "Too many password verification requests. Try again shortly.",
    "网络错误，请稍后重试": "Network error. Try again shortly.",
    "跨实例免登录失败": "Cross-instance sign-in failed",
    "跨实例免登录网络错误": "Network error during cross-instance sign-in",
    "跨实例免登录未启用": "Cross-instance sign-in is not enabled",
    "跨实例凭证无效": "Invalid cross-instance sign-in ticket",
    "跨实例凭证已过期或不适用于本服务器": "Cross-instance ticket has expired or is not valid for this server",
    "退出登录": "Sign out",
    "服务控制与账号": "Service controls and account",
    "登录会话保持天数（1–365，默认 30）": "Login session duration in days (1-365, default 30)",
    "登录密码最小字符数（0 表示不限制）": "Minimum login password length (0 means unrestricted)",
    "WebUI 登录密码": "WebUI login password",
    "当前密码": "Current password",
    "当前密码错误": "Current password is incorrect",
    "新密码": "New password",
    "新密码不能为空": "New password cannot be empty",
    "请输入当前密码": "Please enter your current password",
    "确认新密码": "Confirm new password",
    "更新密码": "Update password",
    "修改成功后，所有现有会话都会失效并要求重新登录。": "After a successful change, all existing sessions are revoked and must sign in again.",
    "两次输入的新密码不一致。": "The new passwords do not match.",
    "正在验证并更新密码…": "Verifying and updating password...",
    "WebUI 登录密码已更新，请重新登录。": "The WebUI login password was updated. Sign in again.",
    "选择命令": "Choose command",
    "当前项目指令": "Current project command",
    "项目管理": "Project",
    "项目指令": "Project command",
    "多终端讨论": "Multi-terminal discussion",
    "切换服务器": "Switch server",
    "项目 URL": "Project URL",
    "下载中心": "Downloads",
    "文档": "Docs",
    "永久切换预设": "Switch preset permanently",
    "指定（临时）": "Choose preset (temporary)",
    "终端内临时切换预设": "Switch preset in terminal",
    "指定预设临时终端": "Temporary terminal with preset",
    "永久": "Permanent",
    "临时": "Temporary",
    "临时/新终端/fork": "Temporary/New terminal/Fork",
    "临时/新终端/resume": "Temporary/New terminal/Resume",
    "临时/原地/resume": "Temporary/Same terminal/Resume",
    "临时/原地/新对话": "Temporary/Same terminal/New conversation",
    "临时/新终端/新对话": "Temporary/New terminal/New conversation",
    "维护命令": "Maintenance commands",
    "快捷操作": "Quick actions",
    "底部快捷操作": "Bottom quick actions",
    "快捷": "Shortcuts",
    "快捷命令": "Quick commands",
    "全能": "All",
    "全能命令": "All commands",
    "数": "Numbers",
    "键盘": "Keyboard",
    "显示软键盘": "Show soft keyboard",
    "定时消息": "Scheduled message",
    "跳顶部": "Jump to top",
    "跳底部": "Jump to bottom",
    "对话史": "History",
    "路径": "Path",
    "短按发送 ^C，长按发送 Esc": "Press to send ^C; hold to send Esc",
    "后退": "Back",
    "前进": "Forward",
    "顶部快捷操作": "Top actions",
    "回到页面顶部": "Back to top",
    "发送数字": "Send number",
    "终端列表": "Terminal list",
    "会话详情": "Session details",
    "发送终端消息": "Send terminal message",
    "目标终端": "Target terminal",
    "消息": "Message",
    "发送并提交": "Send and submit",
    "消息内容": "Message",
    "目标终端（勾选，或按整组选中）": "Target terminals (check one, or select a whole group)",
    "分组名称": "Group name",
    "分组颜色": "Group color",
    "清空选择": "Clear selection",
    "附带发送方终端名": "Prefix sender terminal name",
    "等待 Agent 确认投递": "Wait for agent delivery confirmation",
    "终端消息": "Terminal message",
    "未选择目标": "No target selected",
    "没有可用的终端。": "No terminal available.",
    "正在读取终端…": "Loading terminals…",
    "请输入要发送的消息。": "Enter the message to send.",
    "请至少选择一个目标终端。": "Select at least one target terminal.",
    "读取终端失败": "Failed to load terminals",
    "已确认投递": "Confirmed deliveries",
    "已送达": "Delivered",
    "未获 Agent 确认": "Not confirmed by agent",
    "发送批次": "Send batch",
    "提交未获终端确认": "Delivery not confirmed by the terminal",
    "对话历史": "Conversation history",
    "本终端对话历史": "Terminal conversation history",
    "删除终端消息": "Delete Terminal Messages",
    "清除所有对话史": "Clear All History",
    "扫描选项": "Scan options",
    "显示隐藏目录": "Show hidden directories",
    "新建文档": "New document",
    "新建文档名": "New document name",
    "当前目录没有 AGENTS.MD，保存后会创建该文件。": "No AGENTS.MD exists here. Saving will create it.",
    "语言": "Language",
    "中文": "Chinese",
    "英文": "English",
  });

  const packsByLocale = Object.create(null);

  function canonicalLocaleTag(value) {
    const raw = String(value || "").trim().toLowerCase().replace(/_/g, "-");
    if (!raw) return "";
    if (raw === "en" || raw.startsWith("en-")) return "en";
    if (raw === "ja" || raw.startsWith("ja-")) return "ja";
    if (raw === "ko" || raw.startsWith("ko-")) return "ko";
    if (
      raw === "zh-tw"
      || raw === "zh-hk"
      || raw === "zh-mo"
      || raw.startsWith("zh-hant")
    ) {
      return "zh-TW";
    }
    if (raw === "zh" || raw.startsWith("zh-")) return DEFAULT_LOCALE;
    return "";
  }

  function ensureLocalePack(targetLocale) {
    const tag = canonicalLocaleTag(targetLocale);
    if (!tag || tag === DEFAULT_LOCALE) return null;
    if (!packsByLocale[tag]) {
      packsByLocale[tag] = {
        entries: Object.create(null),
        reverse: Object.create(null),
        templates: [],
      };
    }
    return packsByLocale[tag];
  }

  function indexReverse(pack, entries) {
    for (const [zh, translated] of Object.entries(entries)) {
      if (typeof translated === "string" && translated && !(translated in pack.reverse)) {
        pack.reverse[translated] = zh;
      }
    }
  }

  const enPack = ensureLocalePack("en");
  Object.assign(enPack.entries, baseEnglish);
  indexReverse(enPack, baseEnglish);

  const originalText = new WeakMap();
  const renderedText = new WeakMap();
  const originalAttributes = new WeakMap();
  const originalInputValue = new WeakMap();
  const storedLocale = safeStorageGet(STORAGE_KEY);
  let locale = normalizeLocale(storedLocale || navigator.language || navigator.languages?.[0]);
  let applying = false;
  let started = false;
  let originalTitle = typeof document.title === "string" ? document.title : "";

  function safeStorageGet(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  function safeStorageSet(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  function syncLocaleCookie(nextLocale) {
    try {
      document.cookie = `${COOKIE_NAME}=${encodeURIComponent(nextLocale)}; path=/; SameSite=Lax`;
    } catch {}
  }

  syncLocaleCookie(locale);

  function normalizeLocale(value) {
    const tag = canonicalLocaleTag(value);
    if (!tag || tag === DEFAULT_LOCALE) return DEFAULT_LOCALE;
    if (supportedLocales.includes(tag) || Boolean(packsByLocale[tag])) {
      return tag;
    }
    return DEFAULT_LOCALE;
  }

  function translate(value, requestedLocale = locale) {
    if (typeof value !== "string") return value;
    const trimmed = value.trim();
    if (!trimmed) return value;
    const target = normalizeLocale(requestedLocale);
    if (target === DEFAULT_LOCALE) {
      for (const candidateLocale of supportedLocales) {
        if (candidateLocale === DEFAULT_LOCALE) continue;
        const pack = packsByLocale[candidateLocale];
        const reversed = pack?.reverse?.[trimmed];
        if (reversed && trimmed.length >= 10) {
          const start = value.indexOf(trimmed);
          return `${value.slice(0, start)}${reversed}${value.slice(start + trimmed.length)}`;
        }
      }
      return value;
    }
    const pack = packsByLocale[target];
    if (!pack) return value;
    const translated = pack.entries[trimmed] || translateTemplate(trimmed, target, pack);
    if (!translated) return value;
    const start = value.indexOf(trimmed);
    return `${value.slice(0, start)}${translated}${value.slice(start + trimmed.length)}`;
  }

  function interpolateVars(text, vars) {
    if (!vars || typeof vars !== "object" || typeof text !== "string") return text;
    return text.replace(/\{([A-Za-z0-9_]+)\}/g, (match, key) =>
      Object.prototype.hasOwnProperty.call(vars, key) && vars[key] !== undefined && vars[key] !== null
        ? String(vars[key])
        : match
    );
  }

  function t(source, vars, targetLocale = locale) {
    return interpolateVars(translate(source, targetLocale), vars);
  }

  function translateTemplate(value, targetLocale = "en", pack = packsByLocale[targetLocale]) {
    if (targetLocale === "en") {
      for (const [prefix, replacement] of [
        ["当前目录路径：", "Current directory path: "],
        ["空闲 - ", "Idle - "],
      ]) {
        if (value.startsWith(prefix)) return replacement + value.slice(prefix.length);
      }
      let match = value.match(/^发送数字 (\d+)$/);
      if (match) return `Send number ${match[1]}`;
      match = value.match(/^定时 (\d+)\/(\d+)$/);
      if (match) return `Scheduled ${match[1]}/${match[2]}`;
      match = value.match(/^维护命令（(\d+) 条）$/);
      if (match) return `Maintenance commands (${match[1]})`;
      match = value.match(/^正在向 (\d+) 个终端发送消息…$/);
      if (match) return `Sending to ${match[1]} terminals…`;
      match = value.match(/^已选 (\d+) 个目标$/);
      if (match) return `${match[1]} targets selected`;
    }

    const templates = pack?.templates || [];
    for (const rule of templates) {
      if (!rule || !rule.pattern || !rule.replace) continue;
      const m = value.match(rule.pattern);
      if (m) return rule.replace(m, (inner) => translate(inner, targetLocale));
    }
    return "";
  }

  function isIgnoredElement(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEXTAREA") return true;
    if (typeof el.hasAttribute === "function" && el.hasAttribute("data-no-i18n")) return true;
    if (el.classList && el.classList.contains("xterm")) return true;
    return false;
  }

  function isInsideProtectedZone(node) {
    let cur = node && node.nodeType === 1 ? node : node?.parentNode;
    while (cur && cur.nodeType === 1) {
      if (
        (typeof cur.hasAttribute === "function" && cur.hasAttribute("data-no-i18n"))
        || (cur.classList && cur.classList.contains("xterm"))
      ) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }

  function shouldSkipTextNode(node) {
    let cur = node?.parentNode;
    while (cur && cur.nodeType === 1) {
      if (isIgnoredElement(cur)) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function translateTextNode(node) {
    if (shouldSkipTextNode(node)) return;
    const current = node.nodeValue || "";
    const previousRendered = renderedText.get(node);
    if (!originalText.has(node) || (previousRendered !== undefined && current !== previousRendered)) {
      originalText.set(node, current);
    }
    const next = translate(originalText.get(node));
    if (current !== next) node.nodeValue = next;
    renderedText.set(node, next);
  }

  function translateElement(element) {
    if (isInsideProtectedZone(element)) return;
    let sources = originalAttributes.get(element);
    if (!sources) {
      sources = new Map();
      originalAttributes.set(element, sources);
    }
    for (const name of translatedAttributes) {
      if (!element.hasAttribute(name)) continue;
      const current = element.getAttribute(name) || "";
      const previous = sources.get(name);
      if (!previous || current !== previous.rendered) {
        sources.set(name, { source: current, rendered: current });
      }
      const active = sources.get(name);
      const next = translate(active.source);
      if (current !== next) element.setAttribute(name, next);
      active.rendered = next;
    }
    if (
      element.tagName === "INPUT"
      && VALUE_TRANSLATED_INPUT_TYPES.has(String(element.type || "").toLowerCase())
      && typeof element.value === "string"
      && element.value
    ) {
      const currentVal = element.value;
      const prevVal = originalInputValue.get(element);
      if (!prevVal || currentVal !== prevVal.rendered) {
        originalInputValue.set(element, { source: currentVal, rendered: currentVal });
      }
      const activeVal = originalInputValue.get(element);
      const nextVal = translate(activeVal.source);
      if (currentVal !== nextVal) element.value = nextVal;
      activeVal.rendered = nextVal;
    }
  }

  function applyNode(root) {
    if (!root) return;
    if (root.nodeType === Node.TEXT_NODE) return translateTextNode(root);
    if (root.nodeType !== Node.ELEMENT_NODE && root.nodeType !== Node.DOCUMENT_NODE) return;
    if (root.nodeType === Node.ELEMENT_NODE) translateElement(root);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType === Node.TEXT_NODE) translateTextNode(node);
      else translateElement(node);
    }
  }

  function translateTitle(titleValue) {
    const direct = translate(titleValue);
    if (direct !== titleValue) return direct;
    const sepIndex = titleValue.lastIndexOf(" - ");
    if (sepIndex > 0) {
      const head = titleValue.slice(0, sepIndex);
      const tail = titleValue.slice(sepIndex);
      const translatedHead = translate(head);
      if (translatedHead !== head) return translatedHead + tail;
    }
    return titleValue;
  }

  function applyTitle() {
    if (typeof document.title !== "string") return;
    if (!originalTitle && document.title) {
      originalTitle = document.title;
    }
    if (!originalTitle) return;
    const nextTitle = translateTitle(originalTitle);
    if (document.title !== nextTitle) {
      document.title = nextTitle;
    }
  }

  function apply(root = document.body) {
    applying = true;
    document.documentElement.lang = locale;
    document.documentElement.dataset.locale = locale;
    applyTitle();
    applyNode(root);
    const select = document.getElementById?.("webclx-language-select");
    if (select) select.value = locale;
    applying = false;
  }

  function isAndroid() {
    return /Android/i.test(navigator.userAgent || "") || typeof window.WebClxAndroid === "object";
  }

  function addLanguageControl() {
    if (isAndroid()) {
      if (safeStorageGet(STORAGE_KEY)) return;
      if (document.getElementById("webclx-language-welcome")) return;
      const dialog = document.createElement("dialog");
      dialog.id = "webclx-language-welcome";
      dialog.className = "webclx-language-welcome";
      dialog.setAttribute("aria-labelledby", "webclx-language-welcome-title");
      dialog.innerHTML = '<h2 id="webclx-language-welcome-title">选择语言 / Choose language</h2><p>选择后将自动记住 / Your choice will be saved</p><div><button type="button" data-locale="zh-CN" lang="zh-CN">使用中文</button><button type="button" data-locale="en" lang="en">Use English</button></div>';
      dialog.querySelectorAll("button").forEach((button) => {
        button.addEventListener("click", () => {
          setLocale(button.dataset.locale);
          dialog.close();
          dialog.remove();
        });
      });
      document.body.append(dialog);
      dialog.showModal();
      return;
    }

    if (document.getElementById("webclx-language-control")) return;
    const label = document.createElement("label");
    label.id = "webclx-language-control";
    label.className = "webclx-language-control";
    label.innerHTML = '<span class="sr-only">语言</span><select id="webclx-language-select" aria-label="语言"><option value="zh-CN">中文</option><option value="en">English</option></select>';
    const host = document.querySelector(".browser-topbar") || document.querySelector(".login-card") || document.body;
    const spacer = host.querySelector(".browser-topbar-spacer");
    if (spacer) spacer.replaceWith(label);
    else host.append(label);
    label.querySelector("select").addEventListener("change", (event) => setLocale(event.target.value));
  }

  function wrapDialogs() {
    if (typeof window === "undefined") return;
    for (const fnName of ["alert", "confirm", "prompt"]) {
      const original = window[fnName];
      if (typeof original !== "function" || original.__webclxI18nWrapped) continue;
      const wrapped = function (message, ...rest) {
        const localized = typeof message === "string" ? translate(message) : message;
        return original.call(this, localized, ...rest);
      };
      wrapped.__webclxI18nWrapped = true;
      try {
        window[fnName] = wrapped;
      } catch {}
    }
  }

  function setText(element, sourceText) {
    if (!element) return;
    const source = typeof sourceText === "string" ? sourceText : "";
    element.textContent = source;
    if (element.firstChild && element.firstChild.nodeType === Node.TEXT_NODE) {
      originalText.set(element.firstChild, source);
      renderedText.set(element.firstChild, source);
      translateTextNode(element.firstChild);
    }
  }

  function syncLanguageSelectOptions(select) {
    if (!select || typeof document.createElement !== "function") return;
    const existingValues = new Set(Array.from(select.options || []).map((opt) => opt.value));
    for (const tag of supportedLocales) {
      if (existingValues.has(tag)) continue;
      const opt = document.createElement("option");
      opt.value = tag;
      opt.textContent = localeLabels[tag] || tag;
      select.append(opt);
    }
    select.value = locale;
  }

  function registerPack(targetLocale, entries, templates, meta) {
    const tag = canonicalLocaleTag(targetLocale);
    const pack = ensureLocalePack(tag);
    if (!pack) return;
    if (!supportedLocales.includes(tag)) {
      supportedLocales.push(tag);
    }
    if (meta && typeof meta.label === "string" && meta.label.trim()) {
      localeLabels[tag] = meta.label.trim();
    }
    if (entries && typeof entries === "object") {
      Object.assign(pack.entries, entries);
      indexReverse(pack, entries);
    }
    if (Array.isArray(templates)) {
      for (const rule of templates) {
        if (rule && rule.pattern && typeof rule.replace === "function") {
          pack.templates.push(rule);
        }
      }
    }
    const select = document.getElementById?.("webclx-language-select");
    if (select) syncLanguageSelectOptions(select);
    if (canonicalLocaleTag(storedLocale) === tag && locale !== tag) {
      setLocale(tag);
    } else if (started && document.body && locale === tag) {
      apply();
    }
  }

  function setLocale(value) {
    locale = normalizeLocale(value);
    safeStorageSet(STORAGE_KEY, locale);
    syncLocaleCookie(locale);
    document.documentElement.lang = locale;
    document.documentElement.dataset.locale = locale;
    if (document.body) apply();
    window.dispatchEvent(new CustomEvent("webclx:locale-change", { detail: { locale } }));
  }

  function getLocale() {
    return locale;
  }

  function start() {
    started = true;
    wrapDialogs();
    addLanguageControl();
    apply();
    new MutationObserver((mutations) => {
      if (applying) return;
      for (const mutation of mutations) {
        if (mutation.type === "characterData") applyNode(mutation.target);
        for (const node of mutation.addedNodes || []) applyNode(node);
        if (mutation.type === "attributes") translateElement(mutation.target);
      }
    }).observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: translatedAttributes,
    });
  }

  const api = Object.freeze({
    supportedLocales,
    getLocale,
    setLocale,
    translate,
    t,
    apply,
    setText,
    registerPack,
  });
  window.webclxI18n = api;
  window.hqcodeI18n = api;

  if (Array.isArray(window.__webclxI18nPendingPacks)) {
    for (const pack of window.__webclxI18nPendingPacks) {
      if (pack && pack.locale) {
        registerPack(pack.locale, pack.entries, pack.templates, pack.meta);
      }
    }
    window.__webclxI18nPendingPacks.length = 0;
  }

  wrapDialogs();
  if (!document.body || document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();
})();
