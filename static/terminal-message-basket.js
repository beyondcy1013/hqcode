(function () {
  "use strict";

  const CATEGORY_LABELS = {
    all: "全部",
    quota: "额度变化",
    window_close: "窗口关闭",
    agy_timer: "AGY 计时",
    warn: "警告/失败",
    general: "其他",
  };

  const TONE_LABELS = {
    info: "通知",
    ok: "成功",
    warn: "警告",
    muted: "提示",
  };

  let activeCategory = "all";
  let activeSessionFilter = "";
  let searchQuery = "";
  let basketTriggerEl = null;
  let syncingAgySnapshot = false;
  let lastRenderSignature = "";
  let renderRafId = 0;
  let searchDebounceTimer = 0;
  const userDetailsOpenState = new Map();

  function basketApi() {
    return typeof window !== "undefined" ? window.WebClxMessageBasket : null;
  }

  function domRefs() {
    return {
      openBtn: document.getElementById("terminal-message-basket-open"),
      badge: document.getElementById("terminal-message-basket-badge"),
      dialog: document.getElementById("terminal-message-basket-dialog"),
      countEl: document.getElementById("terminal-message-basket-count"),
      syncAgyBtn: document.getElementById("terminal-message-basket-sync-agy"),
      clearBtn: document.getElementById("terminal-message-basket-clear"),
      closeBtn: document.getElementById("terminal-message-basket-close"),
      filtersEl: document.getElementById("terminal-message-basket-filters"),
      searchInput: document.getElementById("terminal-message-basket-search"),
      sessionFilter: document.getElementById("terminal-message-basket-session-filter"),
      listEl: document.getElementById("terminal-message-basket-list"),
    };
  }

  function formatEntryTime(ts) {
    const ms = Number(ts) || 0;
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n) => String(n).padStart(2, "0");
    const now = new Date();
    const sameDay =
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate();
    const hms = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    if (sameDay) {
      return hms;
    }
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hms}`;
  }

  function updateBadge() {
    const api = basketApi();
    const { badge } = domRefs();
    if (!api || !badge) return;
    const unread = api.unreadCount();
    badge.hidden = unread <= 0;
    badge.textContent = unread > 99 ? "99+" : String(unread);
  }

  function renderFilterCounts() {
    const api = basketApi();
    const { filtersEl } = domRefs();
    if (!api || !filtersEl) return;
    const countMap = api.counts();
    filtersEl.querySelectorAll("button[data-category]").forEach((btn) => {
      const cat = btn.dataset.category || "all";
      const label = CATEGORY_LABELS[cat] || cat;
      const n = Number(countMap[cat]) || 0;
      btn.textContent = n > 0 ? `${label} (${n})` : label;
      btn.classList.toggle("is-active", cat === activeCategory);
      btn.setAttribute("aria-pressed", cat === activeCategory ? "true" : "false");
    });
  }

  async function copyEntryText(entry, btn) {
    const textParts = [entry.message];
    if (entry.details) {
      textParts.push(entry.details);
    }
    const text = textParts.join("\n");
    try {
      if (typeof copyTextToClipboard === "function") {
        await copyTextToClipboard(text);
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      }
      if (btn) {
        const orig = btn.textContent;
        btn.textContent = "已复制";
        window.setTimeout(() => {
          btn.textContent = orig;
        }, 1200);
      }
    } catch (_) {
      if (btn) {
        btn.textContent = "复制失败";
      }
    }
  }

  function parseSessionFilter(raw) {
    const val = String(raw || "");
    if (val.startsWith("id:")) {
      return { sessionId: val.slice(3), sessionName: "" };
    }
    if (val.startsWith("name:")) {
      return { sessionId: "", sessionName: val.slice(5) };
    }
    return { sessionId: "", sessionName: "" };
  }

  function renderSessionFilter() {
    const api = basketApi();
    const { sessionFilter } = domRefs();
    if (!api || !sessionFilter || typeof api.sessions !== "function") return;
    const list = api.sessions();
    const validKeys = new Set(list.map((item) => item.key));
    if (activeSessionFilter && !validKeys.has(activeSessionFilter)) {
      activeSessionFilter = "";
    }
    sessionFilter.textContent = "";
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = list.length > 0 ? `全部终端 (${list.length})` : "全部终端";
    sessionFilter.appendChild(allOpt);
    list.forEach((item) => {
      const opt = document.createElement("option");
      opt.value = item.key;
      opt.textContent = `${item.sessionName} (${item.count})`;
      sessionFilter.appendChild(opt);
    });
    sessionFilter.value = activeSessionFilter;
  }

  function buildEntryQuickActions(entry) {
    const actions = [];
    if (entry.sessionId && typeof selectSession === "function") {
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "terminal-message-basket-action";
      jumpBtn.dataset.action = "jump-session";
      jumpBtn.textContent = "定位终端";
      jumpBtn.addEventListener("click", () => {
        closeMessageBasketDialog();
        selectSession(entry.sessionId, { connect: true });
      });
      actions.push(jumpBtn);
    }
    if (entry.category === "quota") {
      const link = document.createElement("a");
      link.className = "terminal-message-basket-action";
      link.dataset.action = "open-accounts";
      link.href = "/settings/model";
      link.textContent = "账号管理";
      actions.push(link);
    }
    if (entry.category === "agy_timer") {
      const syncBtn = document.createElement("button");
      syncBtn.type = "button";
      syncBtn.className = "terminal-message-basket-action";
      syncBtn.dataset.action = "sync-agy";
      syncBtn.textContent = "同步 AGY";
      syncBtn.addEventListener("click", () => {
        void syncAgyActivateTimersSnapshot({ manual: true });
      });
      actions.push(syncBtn);
    }
    if (/编译|部署/.test(entry.message)) {
      const compileLink = document.createElement("a");
      compileLink.className = "terminal-message-basket-action";
      compileLink.dataset.action = "open-compile";
      compileLink.href = "/settings/compile";
      compileLink.textContent = "编译任务";
      actions.push(compileLink);
    }
    if (/定时|排程/.test(entry.message)) {
      const scheduleLink = document.createElement("a");
      scheduleLink.className = "terminal-message-basket-action";
      scheduleLink.dataset.action = "open-schedules";
      scheduleLink.href = "/settings/auto-continue-tasks";
      scheduleLink.textContent = "定时任务";
      actions.push(scheduleLink);
    }
    if (actions.length === 0) return null;
    const bar = document.createElement("div");
    bar.className = "terminal-message-basket-actions";
    actions.forEach((el) => bar.appendChild(el));
    return bar;
  }

  function buildRenderSignature(items, degraded) {
    const itemKey = items
      .map(
        (entry) =>
          `${entry.id}:${entry.pinned ? 1 : 0}:${entry.updatedAt || entry.timestamp}:${entry.count}:${entry.message.length}:${(entry.details || "").length}`,
      )
      .join("|");
    return `${activeCategory}::${activeSessionFilter}::${searchQuery}::${degraded ? "1" : "0"}::${itemKey}`;
  }

  function scheduleRenderList() {
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      if (renderRafId) return;
      renderRafId = window.requestAnimationFrame(() => {
        renderRafId = 0;
        renderList();
      });
      return;
    }
    renderList();
  }

  function renderList({ force = false } = {}) {
    const api = basketApi();
    const { dialog, listEl, countEl } = domRefs();
    updateBadge();
    if (!api || !dialog || !dialog.open || !listEl) return;

    renderFilterCounts();
    renderSessionFilter();
    const sessionCriteria = parseSessionFilter(activeSessionFilter);
    const items = api.list({
      category: activeCategory,
      query: searchQuery,
      sessionId: sessionCriteria.sessionId,
      sessionName: sessionCriteria.sessionName,
    });
    const degraded = Boolean(api.isStorageDegraded?.());
    if (countEl) {
      const total = api.counts().all;
      const baseText =
        items.length === total
          ? `共 ${total} 条消息`
          : `显示 ${items.length} / 共 ${total} 条`;
      countEl.textContent = degraded
        ? `${baseText} · 仅内存模式（存储不可写）`
        : baseText;
    }

    const signature = buildRenderSignature(items, degraded);
    if (!force && signature === lastRenderSignature && listEl.children.length > 0) {
      return;
    }
    lastRenderSignature = signature;

    const prevScrollTop = listEl.scrollTop || 0;
    listEl.textContent = "";
    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "meta-text terminal-message-basket-empty";
      empty.textContent = searchQuery || activeCategory !== "all" || activeSessionFilter
        ? "没有符合当前筛选条件的消息。"
        : "暂无消息记录。页面上的 Toast 提示、额度变化、窗口关闭与 AGY 计时激活都会自动收纳到这里。";
      listEl.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    items.forEach((entry) => {
      const card = document.createElement("article");
      card.className = "terminal-message-basket-item";
      card.dataset.tone = entry.tone || "info";
      card.dataset.category = entry.category || "general";
      if (entry.pinned) {
        card.dataset.pinned = "true";
      }

      const meta = document.createElement("div");
      meta.className = "terminal-message-basket-meta";

      const toneBadge = document.createElement("span");
      toneBadge.className = "terminal-message-basket-pill";
      toneBadge.dataset.tone = entry.tone || "info";
      toneBadge.textContent = TONE_LABELS[entry.tone] || "通知";
      meta.appendChild(toneBadge);

      const catBadge = document.createElement("span");
      catBadge.className = "terminal-message-basket-category";
      catBadge.textContent = CATEGORY_LABELS[entry.category] || "其他";
      meta.appendChild(catBadge);

      if (entry.sessionName) {
        const sessionTag = document.createElement("span");
        sessionTag.className = "terminal-message-basket-session";
        sessionTag.textContent = entry.sessionName;
        meta.appendChild(sessionTag);
      }

      if (entry.count > 1) {
        const repeatTag = document.createElement("span");
        repeatTag.className = "terminal-message-basket-repeat";
        repeatTag.textContent = `×${entry.count}`;
        meta.appendChild(repeatTag);
      }

      const spacer = document.createElement("span");
      spacer.className = "terminal-message-basket-spacer";
      meta.appendChild(spacer);

      const timeEl = document.createElement("time");
      timeEl.className = "terminal-message-basket-time";
      timeEl.textContent = formatEntryTime(entry.updatedAt || entry.timestamp);
      meta.appendChild(timeEl);

      if (typeof api.togglePin === "function") {
        const pinBtn = document.createElement("button");
        pinBtn.type = "button";
        pinBtn.className = `terminal-message-basket-copy terminal-message-basket-pin${entry.pinned ? " is-pinned" : ""}`;
        pinBtn.textContent = entry.pinned ? "已置顶" : "置顶";
        pinBtn.setAttribute("aria-pressed", entry.pinned ? "true" : "false");
        pinBtn.addEventListener("click", () => {
          api.togglePin(entry.id);
          renderList({ force: true });
        });
        meta.appendChild(pinBtn);
      }

      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "terminal-message-basket-copy";
      copyBtn.textContent = "复制";
      copyBtn.addEventListener("click", () => {
        void copyEntryText(entry, copyBtn);
      });
      meta.appendChild(copyBtn);

      if (typeof api.remove === "function") {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "terminal-message-basket-copy terminal-message-basket-remove";
        removeBtn.textContent = "删除";
        removeBtn.addEventListener("click", () => {
          userDetailsOpenState.delete(entry.id);
          api.remove(entry.id);
          renderList({ force: true });
        });
        meta.appendChild(removeBtn);
      }

      const body = document.createElement("div");
      body.className = "terminal-message-basket-text";
      body.textContent = entry.message;

      card.append(meta, body);

      const quickActionsBar = buildEntryQuickActions(entry);
      if (quickActionsBar) {
        card.appendChild(quickActionsBar);
      }

      if (entry.details) {
        const detailsEl = document.createElement("details");
        detailsEl.className = "terminal-message-basket-details";
        const rememberedOpen = userDetailsOpenState.get(entry.id);
        detailsEl.open = rememberedOpen !== undefined
          ? rememberedOpen
          : entry.category === "agy_timer";
        detailsEl.addEventListener("toggle", () => {
          userDetailsOpenState.set(entry.id, Boolean(detailsEl.open));
        });
        const summary = document.createElement("summary");
        summary.textContent = "查看详情";
        const pre = document.createElement("pre");
        pre.className = "terminal-message-basket-pre";
        pre.textContent = entry.details;
        detailsEl.append(summary, pre);
        card.appendChild(detailsEl);
      }

      frag.appendChild(card);
    });

    listEl.appendChild(frag);
    listEl.scrollTop = prevScrollTop;
  }

  async function syncAgyActivateTimersSnapshot({ manual = false } = {}) {
    const api = basketApi();
    if (!api || syncingAgySnapshot) return;
    syncingAgySnapshot = true;
    const { syncAgyBtn } = domRefs();
    if (manual && syncAgyBtn) {
      syncAgyBtn.disabled = true;
      syncAgyBtn.textContent = "同步中…";
    }
    try {
      const taskStatusHelper = typeof window !== "undefined" ? window.WebClxAgyTaskStatus : null;
      const res = taskStatusHelper
        ? await taskStatusHelper.fetch({
            force: manual,
            ttlMs: 1500,
            skipWhenHidden: !manual,
          })
        : (typeof requestJson === "function"
            ? await requestJson("/api/agy/tasks/status")
            : await fetch("/api/agy/tasks/status").then((r) => (r.ok ? r.json() : null)));
      const task = res?.activate_timers || null;
      if (task && !task.running && Number(task.total) > 0) {
        api.recordAgyActivateTimersResult(task);
      }
    } catch (_) {
      // Fail-silent on background/passive sync.
    } finally {
      syncingAgySnapshot = false;
      if (manual && syncAgyBtn) {
        syncAgyBtn.disabled = false;
        syncAgyBtn.textContent = "同步 AGY 详情";
      }
      renderList();
    }
  }

  function openMessageBasketDialog(triggerEl = null) {
    const api = basketApi();
    const { dialog } = domRefs();
    if (!dialog) return;
    basketTriggerEl = triggerEl || null;
    if (typeof closeTerminalToolsMenu === "function") {
      closeTerminalToolsMenu();
    }
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else {
      dialog.setAttribute("open", "");
    }
    api?.markAllRead({ silent: true });
    renderList();
    void syncAgyActivateTimersSnapshot();
  }

  function closeMessageBasketDialog() {
    const { dialog } = domRefs();
    if (!dialog) return;
    if (dialog.open) {
      dialog.close();
    } else {
      dialog.removeAttribute("open");
    }
    basketTriggerEl?.focus?.({ preventScroll: true });
    basketTriggerEl = null;
  }

  function initMessageBasketUi() {
    const api = basketApi();
    const refs = domRefs();
    if (!api) return;

    api.subscribe(() => {
      if (refs.dialog?.open) {
        api.markAllRead({ silent: true });
        scheduleRenderList();
      } else {
        updateBadge();
      }
    });

    refs.openBtn?.addEventListener("click", (event) => {
      openMessageBasketDialog(event.currentTarget);
    });

    refs.closeBtn?.addEventListener("click", () => {
      closeMessageBasketDialog();
    });

    refs.dialog?.addEventListener("close", () => {
      basketTriggerEl = null;
      updateBadge();
    });

    refs.syncAgyBtn?.addEventListener("click", () => {
      void syncAgyActivateTimersSnapshot({ manual: true });
    });

    refs.clearBtn?.addEventListener("click", () => {
      userDetailsOpenState.clear();
      activeSessionFilter = "";
      lastRenderSignature = "";
      api.clear();
      renderList({ force: true });
    });

    refs.filtersEl?.addEventListener("click", (event) => {
      const btn = event.target instanceof Element
        ? event.target.closest("button[data-category]")
        : null;
      if (!btn) return;
      activeCategory = btn.dataset.category || "all";
      renderList();
    });

    refs.sessionFilter?.addEventListener("change", () => {
      activeSessionFilter = refs.sessionFilter.value || "";
      renderList();
    });

    refs.searchInput?.addEventListener("input", () => {
      const nextQuery = refs.searchInput.value || "";
      if (searchDebounceTimer) {
        window.clearTimeout(searchDebounceTimer);
      }
      searchDebounceTimer = window.setTimeout(() => {
        searchDebounceTimer = 0;
        searchQuery = nextQuery;
        renderList();
      }, 120);
    });

    updateBadge();
    window.setTimeout(() => {
      void syncAgyActivateTimersSnapshot();
    }, 2000);
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initMessageBasketUi);
    } else {
      initMessageBasketUi();
    }
  }
})();
