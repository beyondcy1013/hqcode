// CodeBuddy 账号额度查询：全能菜单里的紧凑入口。
// 数据只读，来自 /api/auth/codebuddy-accounts（账号库 + 积分快照），
// 不触发账号切换、签到或积分刷新，避免改变共享账号状态。
(() => {
  "use strict";

  const DIALOG_ID = "terminal-codebuddy-account-dialog";
  const TRIGGER_ID = "terminal-codebuddy-account-button";
  const BODY_ID = "terminal-codebuddy-account-body";
  const REFRESH_ID = "terminal-codebuddy-account-refresh";
  const CLOSE_ID = "terminal-codebuddy-account-close";
  const UPDATED_ID = "terminal-codebuddy-account-updated";
  const ENDPOINT = "/api/auth/codebuddy-accounts";
  const CACHE_TTL_MS = 60 * 1000;
  const MAX_GROUP_ROWS = 3;

  const cache = { at: 0, accounts: null };
  let inFlight = null;
  let accounts = [];
  let viewIndex = -1;
  let busy = false;
  let anchorOnLoad = false;
  let statusText = "";
  let statusTone = "ok";
  let statusTimer = 0;

  const byId = (id) => document.getElementById(id);

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function formatNumber(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return "—";
    return num.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
  }

  function toDate(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return null;
    const date = new Date(num);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  function pad(value) {
    return String(value).padStart(2, "0");
  }

  function formatDay(value) {
    const date = toDate(value);
    if (!date) return "";
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function formatStamp(value) {
    const date = toDate(value);
    if (!date) return "";
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  }

  function daysLeft(value) {
    const date = toDate(value);
    if (!date) return null;
    return Math.ceil((date.getTime() - Date.now()) / 86400000);
  }

  function shortId(value) {
    const text = String(value || "");
    return text.length > 12 ? `${text.slice(0, 8)}…` : text;
  }

  function displayName(account) {
    const name = String(account.nickname || "").trim();
    if (name) return name;
    const email = String(account.email || "").trim();
    if (email) return email;
    return shortId(account.id) || "未知账号";
  }

  function buildSwitcher(index, total) {
    const nav = element("div", "terminal-codebuddy-switch");
    const prev = element("button", "terminal-codebuddy-switch-btn", "\u2039");
    prev.type = "button";
    prev.setAttribute("aria-label", "上一个账号");
    prev.title = "上一个账号";
    prev.addEventListener("click", () => stepAccount(-1));
    const next = element("button", "terminal-codebuddy-switch-btn", "\u203a");
    next.type = "button";
    next.setAttribute("aria-label", "下一个账号");
    next.title = "下一个账号";
    next.addEventListener("click", () => stepAccount(1));
    nav.append(prev, element("span", "terminal-codebuddy-switch-count", `${index + 1}/${total}`), next);
    return nav;
  }

  function appendIdentity(body, account, index, total) {
    const row = element("div", "terminal-codebuddy-identity");
    row.append(element("span", "terminal-codebuddy-name", displayName(account)));
    if (account.needsRelogin) {
      row.append(element("span", "terminal-codebuddy-badge is-warn", "需重新登录"));
    } else if (account.active === true) {
      row.append(element("span", "terminal-codebuddy-badge is-active", "当前"));
    } else {
      row.append(element("span", "terminal-codebuddy-badge is-muted", "非当前"));
    }
    const variant = String(account.variantLabel || "").trim();
    if (variant) row.append(element("span", "terminal-codebuddy-variant", variant));
    if (total > 1) row.append(buildSwitcher(index, total));
    body.append(row);

    const meta = element("div", "terminal-codebuddy-meta");
    const idText = String(account.uid || account.id || "");
    const idNode = element("span", "terminal-codebuddy-id", `ID ${shortId(idText)}`);
    if (idText) idNode.title = idText;
    meta.append(idNode);
    const tokenExpiry = formatStamp(account.expiresAt);
    if (tokenExpiry) {
      meta.append(
        element(
          "span",
          account.needsRelogin ? "terminal-codebuddy-token is-warn" : "terminal-codebuddy-token",
          `令牌 ${tokenExpiry}`,
        ),
      );
    }
    body.append(meta);
  }

  function appendQuota(body, credits) {
    const quota = element("div", "terminal-codebuddy-quota");
    const head = element("div", "terminal-codebuddy-quota-head");
    head.append(element("span", "terminal-codebuddy-quota-label", "积分余额"));
    quota.append(head);

    if (!credits || credits.ok === false) {
      head.append(element("span", "terminal-codebuddy-quota-value is-muted", "暂无快照"));
      quota.append(
        element("p", "terminal-codebuddy-hint", "未取到积分数据，刷新或到账号管理刷新积分。"),
      );
      body.append(quota);
      return;
    }

    const remaining = Number(credits.totalRemaining);
    const capacity = Number(credits.totalCapacity);
    const hasNumbers = Number.isFinite(remaining) && Number.isFinite(capacity);
    const valueNode = element("span", "terminal-codebuddy-quota-value");
    if (hasNumbers) {
      valueNode.append(element("strong", "", formatNumber(remaining)));
      valueNode.append(document.createTextNode(` / ${formatNumber(capacity)}`));
    } else {
      valueNode.textContent = "—";
    }
    head.append(valueNode);

    const ratio = hasNumbers && capacity > 0 ? Math.min(Math.max(remaining / capacity, 0), 1) : 0;
    const bar = element("div", "terminal-codebuddy-bar");
    const fill = element("span", "terminal-codebuddy-bar-fill");
    fill.style.width = `${Math.round(ratio * 1000) / 10}%`;
    if (ratio <= 0.1) fill.dataset.tone = "danger";
    else if (ratio <= 0.25) fill.dataset.tone = "warn";
    bar.append(fill);
    quota.append(bar);

    const sub = element("div", "terminal-codebuddy-sub");
    const soon = Number(credits.expiringSoonRemaining);
    const expired = Number(credits.expiredRemaining);
    if (Number.isFinite(soon) && soon > 0) {
      sub.append(
        element("span", "terminal-codebuddy-sub-item is-warn", `临期 ${formatNumber(soon)}`),
      );
    }
    if (Number.isFinite(expired) && expired > 0) {
      sub.append(
        element("span", "terminal-codebuddy-sub-item is-danger", `已过期 ${formatNumber(expired)}`),
      );
    }
    const expiry = formatDay(credits.soonestExpireAt);
    if (expiry) {
      const left = daysLeft(credits.soonestExpireAt);
      const suffix = left === null ? "" : left <= 0 ? "（已到期）" : `（${left} 天）`;
      sub.append(element("span", "terminal-codebuddy-sub-item", `最快到期 ${expiry}${suffix}`));
    } else {
      sub.append(element("span", "terminal-codebuddy-sub-item", "长期有效"));
    }
    quota.append(sub);

    const groups = Array.isArray(credits.groups) ? credits.groups : [];
    if (groups.length > 1) {
      const list = element("div", "terminal-codebuddy-groups");
      groups.slice(0, MAX_GROUP_ROWS).forEach((group) => {
        const line = element("div", "terminal-codebuddy-group-row");
        line.append(element("span", "terminal-codebuddy-group-label", group.label || group.category || "积分"));
        line.append(
          element(
            "span",
            "terminal-codebuddy-group-value",
            `${formatNumber(group.remaining)} / ${formatNumber(group.total)}`,
          ),
        );
        list.append(line);
      });
      quota.append(list);
    }

    body.append(quota);
  }

  function renderAccounts(list, options) {
    const anchor = Boolean(options && options.anchor);
    const body = byId(BODY_ID);
    const updated = byId(UPDATED_ID);
    if (!body) return;
    body.replaceChildren();
    if (updated) updated.textContent = "";

    accounts = Array.isArray(list) ? list : [];
    if (!accounts.length) {
      viewIndex = -1;
      body.append(
        element("p", "terminal-codebuddy-hint", "账号库为空，请到账号管理添加 CodeBuddy 账号。"),
      );
      return;
    }

    if (anchor || viewIndex < 0 || viewIndex >= accounts.length) {
      const activeIndex = accounts.findIndex((item) => item && item.active === true);
      viewIndex = activeIndex >= 0 ? activeIndex : 0;
    }
    renderView();
  }

  // 只切换“查看哪个账号”，不改 CLI 当前账号。
  function renderView() {
    const body = byId(BODY_ID);
    const updated = byId(UPDATED_ID);
    const account = accounts[viewIndex];
    if (!body || !account) return;

    body.replaceChildren();
    appendIdentity(body, account, viewIndex, accounts.length);
    appendQuota(body, account.credits);
    appendSwitchAction(body, account);
    syncFooter();
  }

  function appendSwitchAction(body, account) {
    const isActive = account.active === true;
    const row = element("div", "terminal-codebuddy-actions");
    const button = element(
      "button",
      "terminal-codebuddy-switch-account",
      isActive ? "重新切换到此账号" : "切换到此账号",
    );
    button.type = "button";
    button.dataset.accountDisabled = account.disabled ? "true" : "false";
    button.disabled = busy || Boolean(account.disabled);
    button.title = account.disabled
      ? "账号已禁用，请先启用后再切换"
      : isActive
        ? "已是当前账号，点击强制重新写入 CodeBuddy CLI 登录配置"
        : "把 CodeBuddy CLI 登录切换到该账号，会改写共享配置";
    button.addEventListener("click", () => {
      void switchToAccount(account);
    });
    row.append(button);
    body.append(row);
  }

  // 底部左侧：优先显示最近一次操作结果，否则显示积分快照时间。
  function syncFooter() {
    const updated = byId(UPDATED_ID);
    if (!updated) return;
    if (statusText) {
      updated.textContent = statusText;
      updated.dataset.tone = statusTone;
      return;
    }
    delete updated.dataset.tone;
    const account = accounts[viewIndex];
    const stamp = formatStamp(account && account.credits && account.credits.updatedAt);
    updated.textContent = stamp
      ? `积分更新 ${stamp} · 共 ${accounts.length} 个账号`
      : `共 ${accounts.length} 个账号`;
  }

  function setStatus(text, tone) {
    statusText = text || "";
    statusTone = tone || "ok";
    if (statusTimer) window.clearTimeout(statusTimer);
    statusTimer = 0;
    if (statusText) {
      statusTimer = window.setTimeout(() => {
        statusText = "";
        statusTimer = 0;
        syncFooter();
      }, statusTone === "error" ? 8000 : 5000);
    }
    syncFooter();
  }

  function stepAccount(delta) {
    if (accounts.length < 2) return;
    viewIndex = (viewIndex + delta + accounts.length) % accounts.length;
    statusText = "";
    renderView();
  }

  // 现查单个账号积分并落盘：服务端会写回状态文件，本地列表同步更新。
  async function fetchCredits(account) {
    const response = await fetch(`${ENDPOINT}/${encodeURIComponent(account.id)}/credits`, {
      credentials: "same-origin",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const credits = await response.json();
    if (!credits || typeof credits !== "object" || Array.isArray(credits)) {
      throw new Error("积分响应格式异常");
    }
    account.credits = credits;
    const target = accounts.find((item) => item && item.id === account.id);
    if (target) target.credits = credits;
    cache.at = 0;
    return credits;
  }

  function setBusy(next) {
    busy = next;
    const refresh = byId(REFRESH_ID);
    if (refresh) refresh.disabled = next;
    document
      .querySelectorAll("#" + DIALOG_ID + " .terminal-codebuddy-switch-account")
      .forEach((button) => {
        button.disabled = next || button.dataset.accountDisabled === "true";
      });
  }

  function errorText(error) {
    return error instanceof Error ? error.message : String(error);
  }

  async function refreshDisplayed() {
    if (busy) return;
    const account = accounts[viewIndex];
    if (!account) {
      await loadAccounts(true);
      return;
    }
    setBusy(true);
    setStatus("正在刷新积分…", "info");
    try {
      await fetchCredits(account);
      renderView();
      setStatus("积分已刷新", "ok");
    } catch (error) {
      setStatus(`刷新失败：${errorText(error)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  async function switchToAccount(account) {
    if (busy) return;
    const name = displayName(account);
    const actionVerb = account.active === true ? "重新切换到" : "切换到";
    const confirmed = window.confirm(
      `${actionVerb} ${name}？会改写 CodeBuddy CLI 登录配置，新启动的终端使用该账号。`,
    );
    if (!confirmed) return;

    setBusy(true);
    setStatus("正在切换账号…", "info");
    try {
      const response = await fetch(`${ENDPOINT}/${encodeURIComponent(account.id)}/switch`, {
        method: "PUT",
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload.detail || payload.error || `HTTP ${response.status}`);
      }
      // 切换成功后同步刷新该账号积分，再按新的 active 重载列表。
      try {
        await fetchCredits(account);
      } catch (error) {
        /* 积分查询失败不覆盖切换结果 */
      }
      viewIndex = -1;
      cache.at = 0;
      await loadAccounts(true);
      setStatus(`已切换到 ${name}，积分已同步`, "ok");
    } catch (error) {
      setStatus(`切换失败：${errorText(error)}`, "error");
    } finally {
      setBusy(false);
    }
  }

  function renderMessage(text, tone) {
    const body = byId(BODY_ID);
    if (!body) return;
    body.replaceChildren();
    body.append(
      element("p", tone === "error" ? "terminal-codebuddy-error" : "terminal-codebuddy-hint", text),
    );
  }

  async function loadAccounts(force) {
    const body = byId(BODY_ID);
    if (!body) return;
    if (!force && cache.accounts && Date.now() - cache.at < CACHE_TTL_MS) {
      renderAccounts(cache.accounts);
      return;
    }
    if (inFlight) {
      await inFlight.catch(() => {});
      return;
    }
    if (!cache.accounts) renderMessage("正在查询…", "muted");

    inFlight = (async () => {
      const response = await fetch(ENDPOINT, {
        credentials: "same-origin",
        cache: "no-store",
        headers: { accept: "application/json" },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      cache.at = Date.now();
      cache.accounts = Array.isArray(payload) ? payload : [];
      renderAccounts(cache.accounts, { anchor: anchorOnLoad });
      anchorOnLoad = false;
    })();

    try {
      await inFlight;
    } catch (error) {
      cache.accounts = null;
      const message = error instanceof Error ? error.message : String(error);
      renderMessage(`查询失败：${message}`, "error");
    } finally {
      inFlight = null;
    }
  }

  function openDialog() {
    const dialog = byId(DIALOG_ID);
    if (!dialog) return;
    if (typeof window.closeTerminalFunctionCommandMenu === "function") {
      try {
        window.closeTerminalFunctionCommandMenu();
      } catch (error) {
        /* 关闭菜单失败不影响查询 */
      }
    }
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    // 每次打开都从当前账号开始，方向切换只影响本次查看位置。
    viewIndex = -1;
    statusText = "";
    anchorOnLoad = true;
    // 先用缓存即时出图，再强制回源，保证别处切换过的账号在这里同步。
    if (cache.accounts) renderAccounts(cache.accounts);
    void loadAccounts(true);
  }

  function bind() {
    const trigger = byId(TRIGGER_ID);
    const dialog = byId(DIALOG_ID);
    if (!trigger || !dialog) return;

    trigger.addEventListener("click", (event) => {
      event.preventDefault();
      openDialog();
    });

    byId(REFRESH_ID)?.addEventListener("click", () => {
      void refreshDisplayed();
    });
    byId(CLOSE_ID)?.addEventListener("click", () => {
      dialog.close();
    });
    dialog.addEventListener("keydown", (event) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        event.preventDefault();
        stepAccount(-1);
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        event.preventDefault();
        stepAccount(1);
      }
    });
    dialog.addEventListener("close", () => {
      if (typeof trigger.focus === "function") trigger.focus({ preventScroll: true });
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bind, { once: true });
  } else {
    bind();
  }
})();
