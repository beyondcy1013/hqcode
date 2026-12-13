(function () {
  "use strict";

  const SETTING_TARGETS = [
    { id: "setting:model", title: "设置 · 账号管理与模型预设", subtitle: "/settings/model", href: "/settings/model", keywords: "agy codex claude quota account model 账号 预设 额度" },
    { id: "setting:compile", title: "设置 · 编译与部署队列", subtitle: "/settings/compile", href: "/settings/compile", keywords: "compile build deploy queue 编译 构建 部署 队列" },
    { id: "setting:tasks", title: "设置 · 定时任务全局策略", subtitle: "/settings/auto-continue-tasks", href: "/settings/auto-continue-tasks", keywords: "schedule cron auto continue task 定时 自动继续" },
    { id: "setting:tools", title: "设置 · 工作流与扩展工具", subtitle: "/settings/tools", href: "/settings/tools", keywords: "workflow tool action 工作流 武器" },
    { id: "setting:softkey", title: "设置 · 软键盘与快捷按钮", subtitle: "/settings/soft-keyboard", href: "/settings/soft-keyboard", keywords: "keyboard softkey 软键盘" },
    { id: "setting:shortcuts", title: "设置 · 万能快捷键", subtitle: "/settings/shortcuts", href: "/settings/shortcuts", keywords: "shortcut keybinding 快捷键" },
  ];

  const BUILTIN_ACTIONS = [
    { id: "action:message-basket", title: "打开消息动态", subtitle: "查看 Toast、额度变化与 AGY 激活记录", action: "open-message-basket", keywords: "toast message basket 消息动态 额度" },
    { id: "action:unified-tasks", title: "打开定时任务管理器", subtitle: "管理定时消息、自动继续、工作流与运行态队列", action: "open-unified-tasks", keywords: "task schedule cron compile agy 定时任务 统一任务" },
    { id: "action:workspace-scenes", title: "打开工作区场景快照", subtitle: "保存或恢复当前多终端工作现场", action: "open-workspace-scenes", keywords: "scene snapshot restore 工作区 场景 快照" },
    { id: "action:diagnostics", title: "打开运行健康诊断", subtitle: "查看 WebSocket、缓存终端、轮询调度与脱敏报告", action: "open-diagnostics", keywords: "diagnostics health status ws reconnect 诊断 健康" },
    { id: "action:force-reconnect", title: "强制重连当前终端", subtitle: "重置当前终端 WebSocket 重连退避并立即重连", action: "force-reconnect", keywords: "reconnect websocket terminal 重连 终端" },
    { id: "action:sync-agy", title: "同步 AGY 计时激活详情", subtitle: "拉取当前 AGY 后台任务状态", action: "sync-agy", keywords: "agy sync timer 同步 激活" },
    { id: "action:toggle-soft-keyboard", title: "开启 / 关闭终端软键盘", subtitle: "快捷按钮 Ctrl+K 对应功能", action: "toggle-soft-keyboard", keywords: "soft keyboard toggle 软键盘" },
  ];

  const CATEGORY_RANK = {
    session: 1,
    action: 2,
    scene: 3,
    setting: 4,
    message: 5,
  };

  let triggerEl = null;
  let renderedItems = [];
  let selectedIndex = 0;

  function getLiveState() {
    if (typeof globalThis !== "undefined" && globalThis.state && typeof globalThis.state === "object") {
      return globalThis.state;
    }
    if (typeof state !== "undefined" && state && typeof state === "object") {
      return state;
    }
    return { sessions: [], activeSessionId: "" };
  }

  function matchesQuickSearchShortcut(event) {
    if (!event) return false;
    if (event.isComposing || event.keyCode === 229) return false;
    const key = String(event.key || "").toLowerCase();
    if (key !== "k") return false;
    // Ctrl+Shift+K / Cmd+Shift+K
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && !event.altKey) {
      return true;
    }
    // Alt+K (strictly do NOT capture bare Ctrl+K, which toggles the soft keyboard)
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && event.altKey) {
      return true;
    }
    return false;
  }

  function buildQuickSearchItems(sources = null) {
    const resolved = sources || {
      sessions: (getLiveState()?.sessions || []).filter((s) => s && s.id && !s.idle && !s.hidden),
      scenes: typeof globalThis?.WebClxWorkspaceScenes?.list === "function"
        ? globalThis.WebClxWorkspaceScenes.list()
        : [],
      messages: typeof globalThis?.WebClxMessageBasket?.list === "function"
        ? globalThis.WebClxMessageBasket.list({ limit: 20 })
        : [],
    };

    const items = [];
    for (const s of resolved.sessions || []) {
      if (!s || !s.id || s.idle || s.hidden) continue;
      const title = String(s.name || s.title || s.id).trim();
      const pathText = String(s.display_path || s.path || "").trim();
      const subtitle = [pathText, s.group_token ? `组:${s.group_token}` : "", s.id].filter(Boolean).join(" · ");
      items.push({
        id: `session:${s.id}`,
        category: "session",
        badge: "终端",
        title,
        subtitle,
        keywords: `${s.id} ${title} ${pathText} ${s.group_token || ""}`,
        payload: { sessionId: String(s.id) },
      });
    }

    for (const act of BUILTIN_ACTIONS) {
      items.push({
        id: act.id,
        category: "action",
        badge: "操作",
        title: act.title,
        subtitle: act.subtitle,
        keywords: act.keywords,
        payload: { action: act.action },
      });
    }

    for (const scene of resolved.scenes || []) {
      if (!scene || !scene.id) continue;
      const count = Array.isArray(scene.sessions) ? scene.sessions.length : 0;
      const names = (scene.sessions || []).slice(0, 4).map((s) => s.title || s.id).filter(Boolean).join("、");
      items.push({
        id: `scene:${scene.id}`,
        category: "scene",
        badge: "场景",
        title: String(scene.name || scene.id),
        subtitle: `${count} 个终端${names ? ` · ${names}` : ""}`,
        keywords: `${scene.name || ""} ${names}`,
        payload: { sceneId: String(scene.id) },
      });
    }

    for (const setting of SETTING_TARGETS) {
      items.push({
        id: setting.id,
        category: "setting",
        badge: "设置",
        title: setting.title,
        subtitle: setting.subtitle,
        keywords: setting.keywords,
        payload: { href: setting.href },
      });
    }

    for (const msg of resolved.messages || []) {
      if (!msg || !msg.id) continue;
      items.push({
        id: `message:${msg.id}`,
        category: "message",
        badge: "消息",
        title: String(msg.message || ""),
        subtitle: [msg.sessionName, msg.category].filter(Boolean).join(" · ") || "消息动态",
        keywords: `${msg.message || ""} ${msg.sessionName || ""} ${msg.category || ""}`,
        payload: {
          messageId: String(msg.id),
          sessionId: String(msg.sessionId || ""),
          message: String(msg.message || ""),
        },
      });
    }

    return items;
  }

  function scoreItem(item, tokens) {
    const baseScore = (CATEGORY_RANK[item.category] || 99) * 10 + 1000;
    if (!tokens.length) {
      return baseScore;
    }
    const titleLower = String(item.title || "").toLowerCase();
    const haystack = `${titleLower} ${String(item.subtitle || "").toLowerCase()} ${String(item.badge || "").toLowerCase()} ${String(item.keywords || "").toLowerCase()}`;
    for (const token of tokens) {
      if (!haystack.includes(token)) {
        return -1;
      }
    }
    const joined = tokens.join(" ");
    let rank = baseScore;
    if (titleLower.startsWith(joined)) {
      rank -= 500;
    } else if (titleLower.includes(joined)) {
      rank -= 250;
    }
    return rank;
  }

  function filterQuickSearchItems(items, query = "", limit = 40) {
    const tokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matched = [];
    (Array.isArray(items) ? items : []).forEach((item, index) => {
      const score = scoreItem(item, tokens);
      if (score >= 0) {
        matched.push({ item, score, index });
      }
    });
    matched.sort((a, b) => (a.score - b.score) || (a.index - b.index));
    return matched.slice(0, limit).map((entry) => entry.item);
  }

  function executeQuickSearchItem(item) {
    if (!item) return false;
    closeDialog();
    if (item.category === "session" && item.payload?.sessionId) {
      const selectFn = typeof globalThis?.selectSession === "function"
        ? globalThis.selectSession
        : typeof selectSession === "function"
          ? selectSession
          : null;
      if (selectFn) {
        selectFn(item.payload.sessionId, { connect: true });
        return true;
      }
      return false;
    }

    if (item.category === "setting" && item.payload?.href) {
      if (typeof window !== "undefined" && window.location && typeof window.location.assign === "function") {
        window.location.assign(item.payload.href);
        return true;
      }
      return false;
    }

    if (item.category === "scene") {
      if (typeof globalThis?.WebClxWorkspaceScenes?.openDialog === "function") {
        globalThis.WebClxWorkspaceScenes.openDialog();
        return true;
      }
      return false;
    }

    if (item.category === "message") {
      if (item.payload?.sessionId) {
        const selectFn = typeof globalThis?.selectSession === "function"
          ? globalThis.selectSession
          : typeof selectSession === "function"
            ? selectSession
            : null;
        if (selectFn) {
          selectFn(item.payload.sessionId, { connect: true });
          return true;
        }
      }
      document.getElementById("terminal-message-basket-open")?.click?.();
      return true;
    }

    if (item.category === "action") {
      switch (item.payload?.action) {
        case "open-message-basket":
          document.getElementById("terminal-message-basket-open")?.click?.();
          return true;
        case "open-unified-tasks":
          if (typeof openScheduledTasksDialog === "function") {
            openScheduledTasksDialog();
          } else if (typeof globalThis?.openScheduledTasksDialog === "function") {
            globalThis.openScheduledTasksDialog();
          }
          return true;
        case "open-workspace-scenes":
          globalThis?.WebClxWorkspaceScenes?.openDialog?.();
          return true;
        case "open-diagnostics":
          globalThis?.WebClxDiagnostics?.openDialog?.();
          return true;
        case "force-reconnect":
          return Boolean(globalThis?.WebClxDiagnostics?.forceReconnectActiveTerminal?.());
        case "sync-agy":
          document.getElementById("terminal-message-basket-sync-agy")?.click?.();
          return true;
        case "toggle-soft-keyboard":
          document.getElementById("terminal-mobile-keyboard-toggle")?.click?.();
          return true;
        default:
          return false;
      }
    }
    return false;
  }

  function domRefs() {
    if (typeof document === "undefined") return {};
    return {
      openBtn: document.getElementById("terminal-quick-search-open"),
      dialog: document.getElementById("terminal-quick-search-dialog"),
      closeBtn: document.getElementById("terminal-quick-search-close"),
      input: document.getElementById("terminal-quick-search-input"),
      listEl: document.getElementById("terminal-quick-search-list"),
    };
  }

  function renderResults() {
    const { input, listEl } = domRefs();
    if (!listEl) return;
    const query = input?.value || "";
    renderedItems = filterQuickSearchItems(buildQuickSearchItems(), query, 40);
    if (selectedIndex >= renderedItems.length) {
      selectedIndex = Math.max(0, renderedItems.length - 1);
    }
    listEl.textContent = "";

    if (!renderedItems.length) {
      const empty = document.createElement("p");
      empty.className = "meta-text terminal-quick-search-empty";
      empty.textContent = "没有匹配的终端、操作、场景、设置或消息。";
      listEl.appendChild(empty);
      return;
    }

    renderedItems.forEach((item, index) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `terminal-quick-search-item${index === selectedIndex ? " is-selected" : ""}`;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", index === selectedIndex ? "true" : "false");
      btn.dataset.index = String(index);

      const badge = document.createElement("span");
      badge.className = "terminal-quick-search-badge";
      badge.dataset.category = item.category;
      badge.textContent = item.badge;

      const textWrap = document.createElement("span");
      textWrap.className = "terminal-quick-search-text";
      const titleEl = document.createElement("span");
      titleEl.className = "terminal-quick-search-item-title";
      titleEl.textContent = item.title;
      const subEl = document.createElement("span");
      subEl.className = "terminal-quick-search-item-sub meta-text";
      subEl.textContent = item.subtitle || "";
      textWrap.append(titleEl, subEl);

      btn.append(badge, textWrap);
      btn.addEventListener("click", () => {
        executeQuickSearchItem(item);
      });
      listEl.appendChild(btn);
    });
  }

  function updateSelectedVisual() {
    const { listEl } = domRefs();
    if (!listEl) return;
    Array.from(listEl.children || []).forEach((node, idx) => {
      const isSelected = idx === selectedIndex;
      node.classList?.toggle?.("is-selected", isSelected);
      node.setAttribute?.("aria-selected", isSelected ? "true" : "false");
      if (isSelected && typeof node.scrollIntoView === "function") {
        node.scrollIntoView({ block: "nearest" });
      }
    });
  }

  function openDialog(trigger = null) {
    const { dialog, input } = domRefs();
    if (!dialog) return;
    if (typeof closeTerminalToolsMenu === "function") {
      closeTerminalToolsMenu();
    }
    triggerEl = trigger || (typeof document !== "undefined" ? document.activeElement : null);
    selectedIndex = 0;
    if (input) {
      input.value = "";
    }
    renderResults();
    if (!dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.open = true;
    }
    input?.focus?.();
  }

  function closeDialog() {
    const { dialog } = domRefs();
    if (!dialog) return;
    if (typeof dialog.close === "function" && dialog.open) {
      dialog.close();
    } else {
      dialog.open = false;
    }
    triggerEl?.focus?.();
    triggerEl = null;
  }

  function handleDialogInputKeydown(event) {
    if (!event || event.isComposing || event.keyCode === 229) return;
    if (event.key === "ArrowDown") {
      if (!renderedItems.length) return;
      event.preventDefault();
      selectedIndex = (selectedIndex + 1) % renderedItems.length;
      updateSelectedVisual();
      return;
    }
    if (event.key === "ArrowUp") {
      if (!renderedItems.length) return;
      event.preventDefault();
      selectedIndex = (selectedIndex - 1 + renderedItems.length) % renderedItems.length;
      updateSelectedVisual();
      return;
    }
    if (event.key === "Enter") {
      if (!renderedItems.length) return;
      event.preventDefault();
      executeQuickSearchItem(renderedItems[selectedIndex] || renderedItems[0]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeDialog();
    }
  }

  function initQuickSearchUi() {
    const refs = domRefs();
    if (refs.openBtn) {
      refs.openBtn.addEventListener("click", (event) => {
        openDialog(event.currentTarget);
      });
    }
    refs.closeBtn?.addEventListener("click", () => {
      closeDialog();
    });
    refs.dialog?.addEventListener("close", () => {
      triggerEl = null;
    });
    refs.input?.addEventListener("input", () => {
      selectedIndex = 0;
      renderResults();
    });
    refs.input?.addEventListener("keydown", handleDialogInputKeydown);

    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("keydown", (event) => {
        if (!matchesQuickSearchShortcut(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (refs.dialog?.open) {
          closeDialog();
        } else {
          openDialog();
        }
      }, true);
    }
  }

  const api = {
    matchesQuickSearchShortcut,
    buildQuickSearchItems,
    filterQuickSearchItems,
    executeQuickSearchItem,
    handleDialogInputKeydown,
    openDialog,
    closeDialog,
  };

  if (typeof globalThis !== "undefined") {
    globalThis.WebClxQuickSearch = api;
  }
  if (typeof window !== "undefined") {
    window.WebClxQuickSearch = api;
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initQuickSearchUi);
    } else {
      initQuickSearchUi();
    }
  }
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})();
