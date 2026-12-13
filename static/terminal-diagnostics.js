(function () {
  "use strict";

  const SENSITIVE_KEY_RE = /token|secret|password|authorization|cookie|api_key|credential/i;
  let triggerEl = null;

  function getLiveState() {
    if (typeof globalThis !== "undefined" && globalThis.state && typeof globalThis.state === "object") {
      return globalThis.state;
    }
    if (typeof state !== "undefined" && state && typeof state === "object") {
      return state;
    }
    return { sessions: [], activeSessionId: "" };
  }

  function getActiveContext() {
    if (typeof globalThis !== "undefined" && globalThis.activeTerminalContext) {
      return globalThis.activeTerminalContext;
    }
    if (typeof activeTerminalContext !== "undefined") {
      return activeTerminalContext;
    }
    return null;
  }

  function wsStateLabel(socket) {
    if (!socket || typeof socket.readyState !== "number") return "NONE";
    switch (socket.readyState) {
      case 0:
        return "CONNECTING";
      case 1:
        return "OPEN";
      case 2:
        return "CLOSING";
      case 3:
        return "CLOSED";
      default:
        return `STATE_${socket.readyState}`;
    }
  }

  function sanitizeDiagnosticsPayload(payload, seen = new WeakSet()) {
    if (payload === null || payload === undefined) return payload;
    if (typeof payload !== "object") return payload;
    if (seen.has(payload)) return "[Circular]";
    seen.add(payload);

    if (Array.isArray(payload)) {
      return payload.map((item) => sanitizeDiagnosticsPayload(item, seen));
    }

    const clean = {};
    for (const key of Object.keys(payload)) {
      if (SENSITIVE_KEY_RE.test(key)) {
        clean[key] = "[REDACTED]";
      } else {
        clean[key] = sanitizeDiagnosticsPayload(payload[key], seen);
      }
    }
    return clean;
  }

  function collectSnapshot() {
    const liveState = getLiveState();
    const activeCtx = getActiveContext();
    const activeId = String(liveState?.activeSessionId || activeCtx?.sessionId || "").trim();
    const activeSessionObj = (liveState?.sessions || []).find((s) => s && s.id === activeId) || null;

    const cachedSessions = [];
    let openSockets = 0;
    let connectingSockets = 0;
    let deferredReconnects = 0;

    const iterateContexts = typeof globalThis?.forEachTerminalSessionContext === "function"
      ? globalThis.forEachTerminalSessionContext
      : typeof forEachTerminalSessionContext === "function"
        ? forEachTerminalSessionContext
        : null;

    if (iterateContexts) {
      iterateContexts((ctx) => {
        if (!ctx || ctx.disposed) return;
        const ws = wsStateLabel(ctx.socket);
        if (ws === "OPEN") openSockets += 1;
        if (ws === "CONNECTING") connectingSockets += 1;
        if (ctx.reconnectDeferred) deferredReconnects += 1;
        cachedSessions.push({
          sessionId: String(ctx.sessionId || ""),
          wsState: ws,
          reconnectAttempts: Number(ctx.reconnectAttempts) || 0,
          reconnectDeferred: Boolean(ctx.reconnectDeferred),
          disconnected: Boolean(ctx.disconnected),
        });
      });
    }

    const basketApi = globalThis?.WebClxMessageBasket || null;
    const basketCounts = typeof basketApi?.counts === "function" ? basketApi.counts() : { all: 0 };
    const pinnedCount = typeof basketApi?.list === "function"
      ? basketApi.list({ pinnedOnly: true }).length
      : 0;

    const pollStats = typeof globalThis?.WebClxPollScheduler?.listStats === "function"
      ? globalThis.WebClxPollScheduler.listStats()
      : [];

    const agyCache = typeof globalThis?.WebClxAgyTaskStatus?.getDebugState === "function"
      ? globalThis.WebClxAgyTaskStatus.getDebugState()
      : null;

    const scenesCount = typeof globalThis?.WebClxWorkspaceScenes?.list === "function"
      ? globalThis.WebClxWorkspaceScenes.list().length
      : 0;

    const perfMem = typeof performance !== "undefined" && performance.memory
      ? {
          usedMb: Math.round((Number(performance.memory.usedJSHeapSize) || 0) / (1024 * 1024)),
          totalMb: Math.round((Number(performance.memory.totalJSHeapSize) || 0) / (1024 * 1024)),
        }
      : null;

    return sanitizeDiagnosticsPayload({
      timestamp: new Date().toISOString(),
      activeTerminal: {
        id: activeId,
        title: String(activeSessionObj?.name || activeSessionObj?.title || activeId || "无"),
        wsState: wsStateLabel(activeCtx?.socket),
        reconnectAttempts: Number(activeCtx?.reconnectAttempts) || 0,
        reconnectDeferred: Boolean(activeCtx?.reconnectDeferred),
        disconnected: Boolean(activeCtx?.disconnected),
      },
      cachedContexts: {
        cachedCount: cachedSessions.length,
        openSockets,
        connectingSockets,
        deferredReconnects,
        sessions: cachedSessions,
      },
      messageBasket: {
        totalCount: Number(basketCounts?.all) || 0,
        unreadCount: typeof basketApi?.unreadCount === "function" ? basketApi.unreadCount() : 0,
        pinnedCount,
        storageDegraded: typeof basketApi?.isStorageDegraded === "function"
          ? basketApi.isStorageDegraded()
          : false,
      },
      backgroundSchedulers: {
        pollers: pollStats,
        agyStatusCache: agyCache,
        workspaceScenesCount: scenesCount,
      },
      environment: {
        online: typeof navigator !== "undefined" ? navigator.onLine !== false : true,
        visibilityState: typeof document !== "undefined" ? String(document.visibilityState || "visible") : "unknown",
        memory: perfMem,
        origin: typeof location !== "undefined" ? String(location.origin || "") : "",
      },
    });
  }

  function forceReconnectActiveTerminal() {
    const ctx = getActiveContext();
    if (!ctx || ctx.disposed || !ctx.sessionId) {
      return false;
    }
    if (ctx.reconnectTimer) {
      if (typeof window !== "undefined" && typeof window.clearTimeout === "function") {
        window.clearTimeout(ctx.reconnectTimer);
      } else {
        clearTimeout(ctx.reconnectTimer);
      }
      ctx.reconnectTimer = null;
    }
    ctx.reconnectAttempts = 0;
    ctx.reconnectDeferred = false;

    const closeCtxFn = typeof globalThis?.closeTerminalContextSocket === "function"
      ? globalThis.closeTerminalContextSocket
      : typeof closeTerminalContextSocket === "function"
        ? closeTerminalContextSocket
        : null;
    if (closeCtxFn) {
      closeCtxFn(ctx, { suppressEvents: true });
    } else if (typeof globalThis?.closeSocket === "function") {
      globalThis.closeSocket({ suppressEvents: true });
    } else if (typeof closeSocket === "function") {
      closeSocket({ suppressEvents: true });
    } else if (ctx.socket && typeof ctx.socket.close === "function") {
      try {
        ctx.socket.close();
      } catch (_) {
        // Ignore close errors.
      }
    }

    const connectFn = typeof globalThis?.connectTerminal === "function"
      ? globalThis.connectTerminal
      : typeof connectTerminal === "function"
        ? connectTerminal
        : null;
    if (!connectFn) {
      return false;
    }
    connectFn(ctx);
    return true;
  }

  function domRefs() {
    if (typeof document === "undefined" || typeof document.getElementById !== "function") return {};
    return {
      openBtn: document.getElementById("terminal-diagnostics-open"),
      dialog: document.getElementById("terminal-diagnostics-dialog"),
      closeBtn: document.getElementById("terminal-diagnostics-close"),
      refreshBtn: document.getElementById("terminal-diagnostics-refresh"),
      reconnectBtn: document.getElementById("terminal-diagnostics-reconnect"),
      copyBtn: document.getElementById("terminal-diagnostics-copy"),
      statusEl: document.getElementById("terminal-diagnostics-status"),
      cardsEl: document.getElementById("terminal-diagnostics-cards"),
      preEl: document.getElementById("terminal-diagnostics-json"),
    };
  }

  function setStatus(message, tone = "muted") {
    const { statusEl } = domRefs();
    if (!statusEl) return;
    statusEl.textContent = String(message || "");
    statusEl.dataset.tone = tone;
    statusEl.hidden = !String(message || "");
  }

  function renderMetricCard(label, value, detail = "") {
    const card = document.createElement("div");
    card.className = "terminal-diagnostics-card";
    const labelEl = document.createElement("div");
    labelEl.className = "meta-text";
    labelEl.textContent = label;
    const valEl = document.createElement("strong");
    valEl.className = "terminal-diagnostics-card-value";
    valEl.textContent = value;
    card.append(labelEl, valEl);
    if (detail) {
      const detailEl = document.createElement("div");
      detailEl.className = "meta-text mono-text";
      detailEl.textContent = detail;
      card.appendChild(detailEl);
    }
    return card;
  }

  function renderDiagnostics() {
    const { cardsEl, preEl } = domRefs();
    const snapshot = collectSnapshot();
    if (cardsEl) {
      cardsEl.textContent = "";
      cardsEl.append(
        renderMetricCard(
          "活动终端连接",
          snapshot.activeTerminal.wsState,
          `${snapshot.activeTerminal.title} · 重连次数 ${snapshot.activeTerminal.reconnectAttempts}`,
        ),
        renderMetricCard(
          "缓存终端上下文",
          `${snapshot.cachedContexts.cachedCount} 个`,
          `在线 ${snapshot.cachedContexts.openSockets} / 挂起 ${snapshot.cachedContexts.deferredReconnects}`,
        ),
        renderMetricCard(
          "消息动态健康度",
          `${snapshot.messageBasket.totalCount} 条 (未读 ${snapshot.messageBasket.unreadCount})`,
          snapshot.messageBasket.storageDegraded ? "存储降级：仅内存模式" : `置顶 ${snapshot.messageBasket.pinnedCount} 条 · 持久化正常`,
        ),
        renderMetricCard(
          "后台轮询调度",
          `${snapshot.backgroundSchedulers.pollers.length} 项`,
          snapshot.environment.online
            ? `网络在线 · ${snapshot.environment.visibilityState}${snapshot.environment.memory ? ` · JS ${snapshot.environment.memory.usedMb}MB` : ""}`
            : "网络离线",
        ),
      );
    }
    if (preEl) {
      preEl.textContent = JSON.stringify(snapshot, null, 2);
    }
    return snapshot;
  }

  function openDialog(trigger = null) {
    const { dialog, refreshBtn } = domRefs();
    if (!dialog) return;
    if (typeof closeTerminalToolsMenu === "function") {
      closeTerminalToolsMenu();
    }
    triggerEl = trigger || (typeof document !== "undefined" ? document.activeElement : null);
    setStatus("");
    renderDiagnostics();
    if (!dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.open = true;
    }
    refreshBtn?.focus?.();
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

  async function copySnapshotJson() {
    const snapshot = renderDiagnostics();
    const text = JSON.stringify(snapshot, null, 2);
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setStatus("已复制脱敏诊断 JSON 到剪贴板。", "ok");
        return true;
      }
    } catch (_) {
      // Fallback below.
    }
    setStatus("剪贴板权限不可用，请直接从下方文本框复制诊断 JSON。", "warn");
    return false;
  }

  function initDiagnosticsUi() {
    const refs = domRefs();
    if (!refs.dialog && !refs.openBtn) return;

    refs.openBtn?.addEventListener("click", (event) => {
      openDialog(event.currentTarget);
    });
    refs.closeBtn?.addEventListener("click", () => {
      closeDialog();
    });
    refs.dialog?.addEventListener("close", () => {
      triggerEl = null;
    });
    refs.refreshBtn?.addEventListener("click", () => {
      renderDiagnostics();
      setStatus("诊断快照已刷新。", "ok");
    });
    refs.reconnectBtn?.addEventListener("click", () => {
      const ok = forceReconnectActiveTerminal();
      renderDiagnostics();
      setStatus(ok ? "已触发当前终端重置并重连。" : "当前没有可重连的活动终端。", ok ? "ok" : "warn");
    });
    refs.copyBtn?.addEventListener("click", () => {
      void copySnapshotJson();
    });
  }

  const api = {
    collectSnapshot,
    sanitizeDiagnosticsPayload,
    forceReconnectActiveTerminal,
    renderDiagnostics,
    openDialog,
    closeDialog,
  };

  if (typeof globalThis !== "undefined") {
    globalThis.WebClxDiagnostics = api;
  }
  if (typeof window !== "undefined") {
    window.WebClxDiagnostics = api;
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initDiagnosticsUi);
    } else {
      initDiagnosticsUi();
    }
  }
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})();
