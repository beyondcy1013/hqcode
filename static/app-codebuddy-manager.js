(() => {
  "use strict";

  let oauthPollTimer = null;
  let oauthPollSeq = 0;
  let stopOauthWakeup = null;
  let reloginPollTimer = null;
  let reloginPollSeq = 0;
  let stopReloginWakeup = null;
  const MAX_OAUTH_POLL_ERRORS = 15;
  const PENDING_OAUTH_STORAGE_KEY = "webclx:codebuddy-pending-oauth";
  const COMPLETED_OAUTH_STORAGE_KEY = "webclx:codebuddy-oauth-completed";
  const PENDING_OAUTH_MAX_AGE_MS = 20 * 60 * 1000;
  const seenCompletedOauthIds = new Set();
  let oauthStatusSyncInFlight = false;
  const LOGIN_HOST_SUFFIXES = ["codebuddy.ai", "codebuddy.cn", "workbuddy.ai", "workbuddy.cn"];

  function readPendingOauth() {
    try {
      const raw = window.localStorage?.getItem(PENDING_OAUTH_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed?.loginId) return null;
      if (parsed.startedAt && Date.now() - Number(parsed.startedAt) > PENDING_OAUTH_MAX_AGE_MS) {
        window.localStorage?.removeItem(PENDING_OAUTH_STORAGE_KEY);
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  function savePendingOauth(entry) {
    try {
      window.localStorage?.setItem(PENDING_OAUTH_STORAGE_KEY, JSON.stringify(entry));
    } catch {
      // 忽略禁用存储环境下的写入失败
    }
  }

  function clearPendingOauth(loginId) {
    try {
      const current = readPendingOauth();
      if (!loginId || !current || current.loginId === loginId) {
        window.localStorage?.removeItem(PENDING_OAUTH_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  }

  function broadcastOauthCompleted(payload) {
    try {
      window.localStorage?.setItem(
        COMPLETED_OAUTH_STORAGE_KEY,
        JSON.stringify({ ...payload, ts: Date.now() }),
      );
    } catch {
      // ignore
    }
  }

  async function handleOauthLoginSuccess({
    loginId,
    mode = "relogin",
    accountId = "",
    accountName = "",
    resultAccount = null,
    fromStorage = false,
  } = {}) {
    const idKey = String(loginId || "").trim();
    if (idKey) {
      if (seenCompletedOauthIds.has(idKey)) return;
      seenCompletedOauthIds.add(idKey);
    }
    clearPendingOauth(idKey);
    if (!fromStorage && idKey) {
      broadcastOauthCompleted({
        loginId: idKey,
        mode,
        accountId,
        accountName,
        resultAccount,
      });
    }

    const targetId = String(resultAccount?.id || accountId || "").trim();
    const displayName =
      resultAccount?.email || resultAccount?.nickname || accountName || targetId || "账号";

    if (targetId) {
      window.clearCodeBuddyCreditsError?.(targetId);
      window.clearAccountError?.("codebuddy", targetId);
    }

    if (mode === "add") {
      setAddStatus(`已添加账号 ${displayName}。`, "ok");
      closeAddDialog();
      if (typeof showToast === "function") {
        showToast(`已添加 CodeBuddy 账号 ${displayName}。`, "ok");
      }
      if (typeof loadCodexAccounts === "function") {
        await loadCodexAccounts();
      }
    } else {
      showReloginStatus(`已更新 ${displayName} 的授权。`, "ok");
      if (typeof showToast === "function") {
        showToast(`已更新 ${displayName} 的授权。`, "ok");
      }
      if (typeof loadCodexAccounts === "function") {
        await loadCodexAccounts("codebuddy");
      }
    }

    const taskDialog = el("terminal-specified-task-dialog");
    if (
      taskDialog?.open
      && typeof terminalSpecifiedTaskAgent === "function"
      && terminalSpecifiedTaskAgent() === "codebuddy"
      && typeof loadTerminalSpecifiedTaskPresets === "function"
    ) {
      void loadTerminalSpecifiedTaskPresets();
    }

    if (targetId) {
      try {
        const creditsRes = await requestJson(
          `/api/auth/codebuddy-accounts/${encodeURIComponent(targetId)}/credits`,
        );
        if (creditsRes?.ok) {
          window.clearCodeBuddyCreditsError?.(targetId);
          window.clearAccountError?.("codebuddy", targetId);
          if (typeof window.recordAccountRefreshed === "function") {
            window.recordAccountRefreshed(
              "codebuddy",
              targetId,
              Number(creditsRes.updatedAt) || Date.now(),
            );
          }
          if (typeof loadCodexAccounts === "function") {
            await loadCodexAccounts("codebuddy");
          }
        }
      } catch {
        // 静默同步积分失败不影响已更新的登录成功状态
      }
    }
  }

  function bindPollWakeup(onWakeup) {
    const cleanups = [];
    if (typeof document?.addEventListener === "function") {
      const onVisibilityChange = () => {
        if (!document.hidden) {
          onWakeup();
        }
      };
      document.addEventListener("visibilitychange", onVisibilityChange);
      cleanups.push(() => {
        document.removeEventListener?.("visibilitychange", onVisibilityChange);
      });
    }
    if (typeof window?.addEventListener === "function") {
      const onFocus = () => {
        onWakeup();
      };
      window.addEventListener("focus", onFocus);
      cleanups.push(() => {
        window.removeEventListener?.("focus", onFocus);
      });
    }
    return () => {
      while (cleanups.length > 0) {
        cleanups.pop()();
      }
    };
  }

  function el(id) {
    return document.getElementById(id);
  }

  function showStatus(message, tone = "info", elementId = "codex-account-status") {
    const element = el(elementId);
    if (!element) return;
    element.hidden = !message;
    element.textContent = message;
    element.dataset.tone = tone;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function loadAccounts() {
    try {
      const response = await requestJson("/api/auth/codebuddy-accounts");
      const list = Array.isArray(response) ? response : [];
      return list.sort((a, b) => {
        const aIntl = (a.variant || "").toLowerCase() === "ai" || (a.variantLabel || "").includes("国际版") ? 1 : 0;
        const bIntl = (b.variant || "").toLowerCase() === "ai" || (b.variantLabel || "").includes("国际版") ? 1 : 0;
        return aIntl - bIntl;
      });
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // 添加账号（OAuth 扫码 / 手动 token）
  // ---------------------------------------------------------------------------

  function setAddStatus(message, tone = "info") {
    showStatus(message, tone, "codebuddy-add-status");
  }

  function openAddDialog() {
    const dialog = el("codebuddy-add-dialog");
    if (!dialog) return;
    stopOauthPolling();
    ["codebuddy-add-access-token", "codebuddy-add-refresh-token", "codebuddy-add-name"].forEach(
      (id) => {
        if (el(id)) el(id).value = "";
      },
    );
    if (el("codebuddy-add-variant")) el("codebuddy-add-variant").value = "cn";
    const linkRow = el("codebuddy-oauth-link-row");
    if (linkRow) linkRow.hidden = true;
    setAddStatus("", "muted");
    if (!dialog.open) dialog.showModal();
  }

  function closeAddDialog() {
    const dialog = el("codebuddy-add-dialog");
    stopOauthPolling();
    if (dialog?.open) dialog.close();
  }

  function stopOauthPolling() {
    oauthPollSeq += 1;
    if (oauthPollTimer) {
      clearTimeout(oauthPollTimer);
      oauthPollTimer = null;
    }
    if (stopOauthWakeup) {
      stopOauthWakeup();
      stopOauthWakeup = null;
    }
  }

  async function startOauthLogin() {
    stopOauthPolling();
    const variantSelect = el("codebuddy-add-variant");
    const variant = variantSelect?.value || "cn";
    const variantLabel = variant === "ai" ? "国际版" : "国内版";
    setAddStatus(`正在申请 ${variantLabel} 登录链接…`, "info");
    try {
      const result = await requestJson("/api/auth/codebuddy-accounts/oauth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variant }),
      });
      const link = el("codebuddy-oauth-link");
      const linkRow = el("codebuddy-oauth-link-row");
      if (link && linkRow) {
        link.href = result.verificationUri || "";
        linkRow.hidden = false;
      }
      setAddStatus(`请在浏览器打开 ${variantLabel} 链接完成登录，登录成功后自动加入账号库。`, "info");
      savePendingOauth({
        loginId: result.loginId,
        mode: "add",
        accountId: "",
        accountName: "",
        variant,
        link: result.verificationUri || "",
        startedAt: Date.now(),
      });
      pollOauthLogin(result.loginId);
    } catch (error) {
      setAddStatus(error.message || "申请登录链接失败。", "warn");
    }
  }

  function pollOauthLogin(loginId) {
    if (!loginId) return;
    stopOauthPolling();
    const seq = ++oauthPollSeq;
    let consecutiveErrors = 0;
    let inFlight = false;
    const tick = async () => {
      if (seq !== oauthPollSeq || inFlight) return;
      inFlight = true;
      let nextDelay = 2000;
      try {
        const result = await requestJson("/api/auth/codebuddy-accounts/oauth/poll", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ login_id: loginId }),
        });
        if (seq !== oauthPollSeq) return;
        consecutiveErrors = 0;
        if (result?.done) {
          stopOauthPolling();
          if (result.error) {
            seenCompletedOauthIds.add(loginId);
            clearPendingOauth(loginId);
            setAddStatus(result.error, "warn");
          } else {
            await handleOauthLoginSuccess({
              loginId,
              mode: "add",
              resultAccount: result.account || null,
            });
          }
          return;
        }
        if (result?.status === "finalizing") {
          setAddStatus("已收到登录授权，正在同步账号信息…", "info");
        }
      } catch (error) {
        if (seq !== oauthPollSeq) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_OAUTH_POLL_ERRORS) {
          stopOauthPolling();
          setAddStatus(
            `轮询登录状态多次失败：${error.message || "网络异常"}，若已完成登录请稍后刷新账号列表。`,
            "warn",
          );
          return;
        }
        setAddStatus(`网络波动，正在继续检查登录状态（第 ${consecutiveErrors} 次重试）…`, "info");
        nextDelay = Math.min(2000 * consecutiveErrors, 5000);
      } finally {
        inFlight = false;
      }
      if (seq === oauthPollSeq) {
        oauthPollTimer = setTimeout(tick, nextDelay);
      }
    };
    stopOauthWakeup = bindPollWakeup(() => {
      if (seq === oauthPollSeq && !inFlight) {
        if (oauthPollTimer) {
          clearTimeout(oauthPollTimer);
          oauthPollTimer = null;
        }
        void tick();
      }
    });
    oauthPollTimer = setTimeout(tick, 1500);
  }

  // ---------------------------------------------------------------------------
  // 已有账号重新登录（OAuth 更新授权，不新增账号）
  // ---------------------------------------------------------------------------

  function stopReloginPolling() {
    reloginPollSeq += 1;
    if (reloginPollTimer) {
      clearTimeout(reloginPollTimer);
      reloginPollTimer = null;
    }
    if (stopReloginWakeup) {
      stopReloginWakeup();
      stopReloginWakeup = null;
    }
  }

  function safeLoginUrl(raw) {
    try {
      const url = new URL(String(raw || ""));
      if (url.protocol !== "https:") return "";
      const host = url.hostname.toLowerCase();
      const allowed = LOGIN_HOST_SUFFIXES.some(
        (suffix) => host === suffix || host.endsWith("." + suffix),
      );
      return allowed ? url.toString() : "";
    } catch {
      return "";
    }
  }

  function showReloginStatus(message, tone, url) {
    const element = el("codex-account-status");
    if (!element) return;
    element.hidden = false;
    element.dataset.tone = tone;
    element.textContent = message;
    const link = safeLoginUrl(url);
    if (link) {
      element.appendChild(document.createTextNode(" "));
      const anchor = document.createElement("a");
      anchor.href = link;
      anchor.target = "_blank";
      anchor.rel = "noopener noreferrer";
      anchor.textContent = "打开登录页";
      element.appendChild(anchor);
    }
  }

  function pollRelogin(account, loginId, loginUrl = "") {
    if (!loginId) return;
    stopReloginPolling();
    const seq = ++reloginPollSeq;
    let consecutiveErrors = 0;
    let inFlight = false;
    const tick = async () => {
      if (seq !== reloginPollSeq || inFlight) return;
      inFlight = true;
      let nextDelay = 2000;
      try {
        const result = await requestJson("/api/auth/codebuddy-accounts/oauth/poll", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ login_id: loginId }),
        });
        if (seq !== reloginPollSeq) return;
        consecutiveErrors = 0;
        if (result?.done) {
          stopReloginPolling();
          if (result.error) {
            seenCompletedOauthIds.add(loginId);
            clearPendingOauth(loginId);
            showReloginStatus(
              (account.name || "账号") + " 重新登录失败：" + result.error,
              "warn",
            );
          } else {
            await handleOauthLoginSuccess({
              loginId,
              mode: "relogin",
              accountId: account.id,
              accountName: account.name || "",
              resultAccount: result.account || null,
            });
          }
          return;
        }
        if (result?.status === "finalizing") {
          showReloginStatus(
            "已收到登录授权，正在同步 " + (account.name || "该账号") + " 的信息…",
            "info",
            loginUrl,
          );
        }
      } catch (error) {
        if (seq !== reloginPollSeq) return;
        consecutiveErrors += 1;
        if (consecutiveErrors >= MAX_OAUTH_POLL_ERRORS) {
          stopReloginPolling();
          showReloginStatus(
            `轮询登录状态多次失败：${error.message || "网络异常"}，若已完成登录请稍后刷新账号列表。`,
            "warn",
            loginUrl,
          );
          return;
        }
        showReloginStatus(
          `网络波动，正在继续检查登录状态（第 ${consecutiveErrors} 次重试）…`,
          "info",
          loginUrl,
        );
        nextDelay = Math.min(2000 * consecutiveErrors, 5000);
      } finally {
        inFlight = false;
      }
      if (seq === reloginPollSeq) {
        reloginPollTimer = setTimeout(tick, nextDelay);
      }
    };
    stopReloginWakeup = bindPollWakeup(() => {
      if (seq === reloginPollSeq && !inFlight) {
        if (reloginPollTimer) {
          clearTimeout(reloginPollTimer);
          reloginPollTimer = null;
        }
        void tick();
      }
    });
    reloginPollTimer = setTimeout(tick, 1500);
  }

  async function reloginAccount(account) {
    if (!account?.id) return;
    stopReloginPolling();
    const variant = (account.variant || "").toLowerCase() === "ai" ? "ai" : "cn";
    const variantLabel = variant === "ai" ? "国际版" : "国内版";
    showReloginStatus("正在申请 " + (account.name || "账号") + " 的" + variantLabel + "登录链接…", "info");
    let result;
    try {
      result = await requestJson("/api/auth/codebuddy-accounts/oauth/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ variant, account_id: account.id }),
      });
    } catch (error) {
      showReloginStatus(error.message || "申请登录链接失败。", "warn");
      return;
    }
    const link = safeLoginUrl(result?.verificationUri);
    if (!link) {
      showReloginStatus("登录服务返回了无法识别的链接，已停止。", "warn");
      return;
    }
    try {
      window.open(link, "_blank", "noopener");
    } catch {
      // 弹窗被拦截时保留下方可点击链接。
    }
    showReloginStatus(
      "请在浏览器完成 " + variantLabel + " 登录，成功后自动更新 " + (account.name || "该账号") + " 的授权。",
      "info",
      link,
    );
    savePendingOauth({
      loginId: result.loginId,
      mode: "relogin",
      accountId: account.id,
      accountName: account.name || "",
      variant,
      link,
      startedAt: Date.now(),
    });
    pollRelogin(account, result.loginId, link);
  }

  async function syncOauthStatus() {
    if (oauthStatusSyncInFlight) return;
    oauthStatusSyncInFlight = true;
    try {
      const pendingLocal = readPendingOauth();
      const statusData = await requestJson("/api/auth/codebuddy-accounts/oauth/status");
      const recentCompleted = Array.isArray(statusData?.recentCompleted)
        ? statusData.recentCompleted
        : [];
      const pendingServer = Array.isArray(statusData?.pending) ? statusData.pending : [];

      for (const entry of recentCompleted) {
        const loginId = String(entry?.loginId || "").trim();
        if (!loginId || seenCompletedOauthIds.has(loginId)) continue;
        const result = entry?.result;
        if (!result?.done) continue;
        if (!result.error) {
          const isLocalAdd = pendingLocal?.loginId === loginId && pendingLocal?.mode === "add";
          const accountId = result.account?.id || entry.accountId || (pendingLocal?.loginId === loginId ? pendingLocal.accountId : "") || "";
          const mode = isLocalAdd ? "add" : (accountId ? "relogin" : "add");
          if (pendingLocal?.loginId === loginId) {
            if (mode === "relogin") stopReloginPolling();
            else stopOauthPolling();
          }
          await handleOauthLoginSuccess({
            loginId,
            mode,
            accountId,
            accountName: pendingLocal?.loginId === loginId ? pendingLocal.accountName : "",
            resultAccount: result.account || null,
          });
        } else if (pendingLocal?.loginId === loginId) {
          seenCompletedOauthIds.add(loginId);
          clearPendingOauth(loginId);
          if (pendingLocal.mode === "add") {
            stopOauthPolling();
            setAddStatus(result.error, "warn");
          } else {
            stopReloginPolling();
            showReloginStatus(
              (pendingLocal.accountName || "账号") + " 重新登录失败：" + result.error,
              "warn",
            );
          }
        }
      }

      if (!reloginPollTimer && !oauthPollTimer) {
        const activePending = pendingServer.find(
          (entry) => entry?.loginId && !seenCompletedOauthIds.has(entry.loginId),
        );
        if (activePending) {
          const loginId = activePending.loginId;
          const matchesLocal = pendingLocal?.loginId === loginId;
          const accountId = activePending.accountId || (matchesLocal ? pendingLocal.accountId : "") || "";
          if (accountId || (matchesLocal && pendingLocal.mode === "relogin")) {
            pollRelogin(
              {
                id: accountId,
                name: (matchesLocal ? pendingLocal.accountName : "") || accountId || "账号",
                variant: activePending.variant || (matchesLocal ? pendingLocal.variant : "cn"),
              },
              loginId,
              matchesLocal ? (pendingLocal.link || "") : "",
            );
          } else {
            pollOauthLogin(loginId);
          }
        } else if (pendingLocal?.loginId && !seenCompletedOauthIds.has(pendingLocal.loginId)) {
          const matchesRecent = recentCompleted.some((e) => e?.loginId === pendingLocal.loginId);
          if (!matchesRecent) {
            clearPendingOauth(pendingLocal.loginId);
          }
        }
      }
    } catch {
      // 状态同步失败不影响已有轮询或当前列表展示
    } finally {
      oauthStatusSyncInFlight = false;
    }
  }

  async function manualAdd(event) {
    event?.preventDefault?.();
    const accessToken = el("codebuddy-add-access-token")?.value.trim() || "";
    const refreshToken = el("codebuddy-add-refresh-token")?.value.trim() || "";
    const name = el("codebuddy-add-name")?.value.trim() || "";
    const variantSelect = el("codebuddy-add-variant");
    const variant = variantSelect?.value || "cn";
    if (!accessToken) {
      setAddStatus("请粘贴 access_token。", "warn");
      return;
    }
    setAddStatus("正在添加账号…", "info");
    try {
      const meta = await requestJson("/api/auth/codebuddy-accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, name, variant }),
      });
      setAddStatus(`已添加账号 ${meta?.email || meta?.nickname || meta?.id || ""}。`, "ok");
      closeAddDialog();
      if (typeof loadCodexAccounts === "function") await loadCodexAccounts();
    } catch (error) {
      setAddStatus(error.message || "添加账号失败。", "warn");
    }
  }

  // ---------------------------------------------------------------------------
  // 账号操作（切换 / 签到 / 旅行 / 积分）
  // ---------------------------------------------------------------------------

  async function switchAccount(account) {
    showStatus(`正在切换 CodeBuddy CLI 账号到 ${account.name}…`, "info");
    try {
      await requestJson(
        `/api/auth/codebuddy-accounts/${encodeURIComponent(account.id)}/switch`,
        { method: "PUT" },
      );
      window.clearAccountError?.("codebuddy", account.id);
      showStatus(`已切换到 ${account.name}，新启动的 CodeBuddy CLI 将使用该账号。`, "ok");
      await loadCodexAccounts();
      return true;
    } catch (error) {
      window.recordAccountError?.("codebuddy", account.id, `切换失败：${error.message}`);
      window.refreshCodexAccountTable?.();
      showStatus(error.message, "warn");
      return false;
    }
  }

  async function checkinAccount(account) {
    showStatus(`正在为 ${account.name} 签到…`, "info");
    try {
      const result = await requestJson(
        `/api/auth/codebuddy-accounts/${encodeURIComponent(account.id)}/checkin`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
      );
      const ok = result?.result !== "error";
      const resultText = result?.result === "already"
        ? "今日已签到"
        : result?.result === "success" ? "签到成功" : `签到失败：${result?.error || "未知错误"}`;
      showStatus(`${account.name} ${resultText}`, ok ? "ok" : "warn");
      return ok;
    } catch (error) {
      showStatus(error.message, "warn");
      return false;
    }
  }

  async function travelAccount(account, options = {}) {
    const { reload = true } = options;
    showStatus(`正在处理 ${account.name} 的旅行状态…`, "info");
    try {
      const result = await requestJson(
        `/api/auth/codebuddy-accounts/${encodeURIComponent(account.id)}/travel`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) },
      );
      let ok = false;
      if (result?.ok) {
        ok = true;
        const message = result.claimed
          ? `已领取奖励 ${result.rewardCredit ?? ""}`
          : result.dailyDone
            ? "今日旅行已完成（达到每日上限）"
            : result.state === "traveling"
              ? `旅行中${result.locationName ? `：${result.locationName}` : ""}`
              : "旅行状态已更新";
        showStatus(`${account.name} ${message}`, "ok");
      } else {
        showStatus(`${account.name} 旅行处理失败：${result?.message || "未知错误"}`, "warn");
      }
      if (reload) await loadCodexAccounts("codebuddy");
      return ok;
    } catch (error) {
      showStatus(error.message, "warn");
      return false;
    }
  }

  const creditsRefreshingIds = new Set();

  async function creditsAccount(account, options = {}) {
    const { reload = true } = options;
    if (creditsRefreshingIds.has(account.id)) {
      return { skipped: true };
    }
    creditsRefreshingIds.add(account.id);
    showStatus(`正在查询 ${account.name} 的积分…`, "info");
    try {
      const result = await requestJson(
        `/api/auth/codebuddy-accounts/${encodeURIComponent(account.id)}/credits`,
      );
      let ok = false;
      if (result?.ok) {
        ok = true;
        window.clearCodeBuddyCreditsError?.(account.id);
        window.clearAccountError?.("codebuddy", account.id);
        if (typeof window.recordAccountRefreshed === "function") {
          window.recordAccountRefreshed("codebuddy", account.id, Number(result.updatedAt) || Date.now());
        }
        const remaining = Number(result.totalRemaining || 0);
        const pad = (n) => String(n).padStart(2, "0");
        const expireDate = new Date(result.soonestExpireAt);
        const expireText = result.soonestExpireAt && !Number.isNaN(expireDate.getTime())
          ? `，最早 ${pad(expireDate.getMonth() + 1)}-${pad(expireDate.getDate())} 到期`
          : "";
        showStatus(
          `${account.name} 剩余积分 ${Number.isFinite(remaining) ? remaining.toFixed(2) : "0"}${expireText}`,
          "ok",
        );
      } else {
        const errMsg = result?.error || "未知错误";
        window.setCodeBuddyCreditsError?.(account.id, errMsg);
        window.recordAccountError?.("codebuddy", account.id, `积分查询失败：${errMsg}`);
        showStatus(`${account.name} 积分查询失败：${errMsg}`, "warn");
      }
      if (reload) await loadCodexAccounts("codebuddy");
      return ok;
    } catch (error) {
      window.setCodeBuddyCreditsError?.(account.id, error.message);
      window.recordAccountError?.("codebuddy", account.id, `积分查询失败：${error.message}`);
      window.refreshCodexAccountTable?.();
      showStatus(error.message, "warn");
      return false;
    } finally {
      creditsRefreshingIds.delete(account.id);
    }
  }

  // ---------------------------------------------------------------------------
  // 自动签到 / 自动旅行开关与批量执行
  // ---------------------------------------------------------------------------

  async function loadAutoConfig() {
    try {
      const response = await requestJson("/api/auth/codebuddy-auto");
      return {
        auto: response?.auto || {},
        lastCheckinRunMs: Number(response?.lastCheckinRunMs || 0),
        lastTravelRunMs: Number(response?.lastTravelRunMs || 0),
        lastCreditsRunMs: Number(response?.lastCreditsRunMs || 0),
        accountCount: Number(response?.accountCount || 0),
      };
    } catch {
      return null;
    }
  }

  function relativeRunText(timestamp) {
    if (!timestamp) return "尚未运行";
    const diff = Date.now() - timestamp;
    if (diff < 60_000) return "刚刚";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${Math.floor(diff / 86_400_000)} 天前`;
  }

  async function refreshAutoBar() {
    void syncOauthStatus();
    const checkinBox = el("codebuddy-auto-checkin");
    const travelBox = el("codebuddy-auto-travel");
    if (!checkinBox || !travelBox) return;
    const config = await loadAutoConfig();
    if (!config) return;
    checkinBox.checked = config.auto.checkin !== false;
    travelBox.checked = config.auto.travel !== false;
    const blockInternationalBox = el("codebuddy-auto-block-international");
    if (blockInternationalBox) blockInternationalBox.checked = config.auto.blockInternationalAutoSwitch !== false;
    const summaryText = `${config.accountCount} 个账号 · 签到 ${relativeRunText(config.lastCheckinRunMs)}`
      + ` · 旅行 ${relativeRunText(config.lastTravelRunMs)}`
      + ` · 积分 ${relativeRunText(config.lastCreditsRunMs)}`;
    const note = el("codebuddy-auto-note");
    if (note) {
      note.hidden = true;
      note.dataset.tone = "muted";
      note.textContent = summaryText;
    }
    const currentStatus = el("codex-account-status");
    if (!currentStatus || currentStatus.dataset.tone === "muted" || currentStatus.hidden || !currentStatus.textContent) {
      showStatus(summaryText, "muted");
    }
    await refreshCliOptions();
  }

  // ---------------------------------------------------------------------------
  // CLI 选项（真实 ~/.codebuddy/settings.json）
  // ---------------------------------------------------------------------------

  async function refreshCliOptions() {
    const bypassBox = el("codebuddy-option-bypass");
    const sandboxBox = el("codebuddy-option-sandbox");
    const fingerprintBox = el("codebuddy-option-device-fingerprint");
    if (!bypassBox && !sandboxBox && !fingerprintBox) return;
    try {
      const response = await requestJson("/api/auth/codebuddy-options");
      if (bypassBox) bypassBox.checked = response?.bypassPermissions === true;
      if (sandboxBox) sandboxBox.checked = response?.sandbox === true;
      if (fingerprintBox) fingerprintBox.checked = response?.deviceFingerprint !== false;
    } catch {
      // 读取失败时保留当前勾选状态。
    }
  }

  async function saveCliOptions() {
    const bypassBox = el("codebuddy-option-bypass");
    const sandboxBox = el("codebuddy-option-sandbox");
    const fingerprintBox = el("codebuddy-option-device-fingerprint");
    if (!bypassBox && !sandboxBox && !fingerprintBox) return;
    const bypassPermissions = bypassBox?.checked === true;
    const sandbox = sandboxBox?.checked === true;
    const deviceFingerprint = fingerprintBox ? fingerprintBox.checked : true;
    try {
      await requestJson("/api/auth/codebuddy-options", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ bypassPermissions, sandbox, deviceFingerprint }),
      });
      const bypassText = bypassPermissions
        ? "已开启最高权限：CodeBuddy 新会话默认 bypassPermissions，不再询问"
        : "已关闭最高权限：CodeBuddy 新会话恢复默认权限询问";
      const sandboxText = sandbox
        ? "已开启危险也不问：CODEBUDDY_IS_SANDBOX=1（已写入 ~/.bashrc，新终端会话生效）"
        : "已关闭危险也不问：已从 ~/.bashrc 移除导出";
      const fingerprintText = deviceFingerprint
        ? "已开启设备指纹隔离：切换账号自动轮换独立机器码与防检测头"
        : "已关闭设备指纹隔离";
      showStatus(`${bypassText}；${sandboxText}；${fingerprintText}。`, "ok");
    } catch (error) {
      showStatus(error.message || "保存 CodeBuddy 选项失败。", "warn");
      await refreshCliOptions();
    }
  }

  async function saveAutoConfig() {
    const checkin = el("codebuddy-auto-checkin")?.checked === true;
    const travel = el("codebuddy-auto-travel")?.checked === true;
    const blockInternationalAutoSwitch = el("codebuddy-auto-block-international")?.checked !== false;
    try {
      await requestJson("/api/auth/codebuddy-auto", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ checkin, travel, blockInternationalAutoSwitch }),
      });
      showStatus(`已保存自动任务：签到${checkin ? "开" : "关"} / 旅行${travel ? "开" : "关"}；${blockInternationalAutoSwitch ? "已禁止" : "已允许"}自动切换到国际版账号。`, "ok");
      await refreshAutoBar();
    } catch (error) {
      showStatus(error.message || "保存自动任务失败。", "warn");
      await refreshAutoBar();
    }
  }

  let batchOperationRunning = false;

  // 对全部账号顺序执行同一动作；返回成功数量。
  async function runForAllAccounts(label, action) {
    if (batchOperationRunning) return 0;
    const allAccounts = await loadAccounts();
    if (!allAccounts.length) {
      showStatus("还没有 CodeBuddy 账号。", "warn");
      return 0;
    }
    const accounts = allAccounts.filter((meta) => !meta.disabled);
    if (!accounts.length) {
      showStatus("没有已启用的 CodeBuddy 账号。", "warn");
      return 0;
    }
    const batchButtons = [
      el("codebuddy-refresh-credits"),
      el("codebuddy-run-checkin"),
      el("codebuddy-run-travel"),
    ].filter(Boolean);

    batchOperationRunning = true;
    const preInFlightIds = new Set(creditsRefreshingIds);
    batchButtons.forEach((b) => { b.disabled = true; });
    showStatus(`正在对 ${accounts.length} 个账号执行${label}…`, "info");
    let succeeded = 0;
    let skippedInFlight = 0;
    const pacing = typeof window !== "undefined" ? 800 : 0;
    try {
      for (let i = 0; i < accounts.length; i++) {
        const meta = accounts[i];
        if (action === creditsAccount && (preInFlightIds.has(meta.id) || creditsRefreshingIds.has(meta.id))) {
          skippedInFlight += 1;
          continue;
        }
        const account = {
          kind: "codebuddy",
          id: meta.id,
          name: meta.email || meta.nickname || meta.id,
        };
        showStatus(`正在执行${label} (${i + 1}/${accounts.length})：${account.name}…`, "info");
        try {
          const res = await action(account, { reload: false });
          if (res && typeof res === "object" && res.skipped) {
            skippedInFlight += 1;
            continue;
          }
          if (res) succeeded += 1;
        } catch (_) {}
        if (i < accounts.length - 1 && pacing > 0 && typeof setTimeout === "function") {
          await new Promise((resolve) => setTimeout(resolve, pacing));
        }
      }
      const failed = Math.max(0, accounts.length - skippedInFlight - succeeded);
      const summary = { label, total: accounts.length, succeeded, failed, skippedInFlight };
      lastBatchResult = summary;
      if (typeof loadCodexAccounts === "function") await loadCodexAccounts("codebuddy");
      const skippedText = skippedInFlight ? `，跳过正在刷新 ${skippedInFlight} 个` : "";
      showStatus(
        `${label}完成：${succeeded}/${accounts.length - skippedInFlight} 个账号成功${skippedText}。`,
        failed === 0 ? "ok" : "warn",
      );
    } finally {
      batchOperationRunning = false;
      batchButtons.forEach((b) => { b.disabled = false; });
    }
    return succeeded;
  }
  let lastBatchResult = null;

  async function detectCurrent() {
    showStatus("正在从本地 settings.json 重新读取当前 CodeBuddy 账号…", "info");
    try {
      const res = await requestJson("/api/auth/codebuddy-accounts/detect-current", { method: "POST" });
      if (typeof loadCodexAccounts === "function") await loadCodexAccounts("codebuddy");
      if (res?.matched && (res?.name || res?.id)) {
        showStatus(`已重新读取本地 CodeBuddy 当前生效账号：${res.name || res.id}（${res.account || res.id}）`, "ok");
      } else {
        showStatus("已重新读取本地 CodeBuddy 配置：当前未检测到生效账号。", "info");
      }
    } catch (error) {
      showStatus(`重新读取当前 CodeBuddy 账号失败：${error.message}`, "warn");
    }
  }

  // ---------------------------------------------------------------------------
  // 批量导入账号（JSON 数组 / wb-switch 文件）
  // ---------------------------------------------------------------------------

  async function importAccountsData(data) {
    if (!data) return;
    const items = Array.isArray(data)
      ? data
      : (data.accounts || (data.sections?.codebuddy_presets?.accounts) || (data.sections?.codebuddy_accounts?.accounts) || [data]);
    if (!Array.isArray(items) || !items.length) {
      showStatus("没有可导入的有效账号数据。", "warn");
      return;
    }
    if (!window.confirm(`确定导入 ${items.length} 个 CodeBuddy 账号吗？`)) return;
    showStatus(`正在导入 ${items.length} 个 CodeBuddy 账号…`, "info");
    try {
      const res = await requestJson("/api/auth/codebuddy-accounts/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(items),
      });
      const imported = res?.imported ?? 0;
      const updated = res?.updated ?? 0;
      const total = res?.total ?? (imported + updated);
      showStatus(`已成功导入 ${total} 个 CodeBuddy 账号（新增 ${imported}，更新 ${updated}）。`, "ok");
      if (typeof loadCodexAccounts === "function") await loadCodexAccounts();
    } catch (error) {
      showStatus(error.message || "导入 CodeBuddy 账号失败。", "warn");
    }
  }

  function triggerImportFile() {
    const input = el("codebuddy-import-file-input");
    if (input) {
      input.value = "";
      input.click();
    }
  }

  async function handleImportFile(event) {
    const file = event?.target?.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      await importAccountsData(parsed);
    } catch (error) {
      showStatus(error.message || "读取导入文件失败，请检查 JSON 格式。", "warn");
    }
  }

  function downloadJsonFile(filename, textOrObj) {
    const text = typeof textOrObj === "string" ? textOrObj : `${JSON.stringify(textOrObj, null, 2)}\n`;
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* use textarea fallback */ }
    const openDialogs = document.querySelectorAll("dialog[open]");
    const container = openDialogs.length > 0 ? openDialogs[openDialogs.length - 1] : document.body;
    const area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
    container.appendChild(area);
    area.focus({ preventScroll: true });
    area.select();
    if (typeof area.setSelectionRange === "function") {
      area.setSelectionRange(0, area.value.length);
    }
    try {
      return Boolean(document.execCommand?.("copy"));
    } finally {
      area.remove();
    }
  }

  async function exportAccountsFile() {
    const accounts = await loadAccounts();
    if (!accounts.length) {
      showStatus("没有可导出的 CodeBuddy 账号。", "warn");
      return;
    }
    const filename = `codebuddy_accounts_${new Date().toISOString().slice(0, 10)}.json`;
    downloadJsonFile(filename, accounts);
    showStatus(`已导出 ${accounts.length} 个 CodeBuddy 账号到 ${filename}。`, "ok");
  }

  async function exportAccountsClipboard() {
    const accounts = await loadAccounts();
    if (!accounts.length) {
      showStatus("没有可导出的 CodeBuddy 账号。", "warn");
      return;
    }
    const text = `${JSON.stringify(accounts, null, 2)}\n`;
    if (!await copyTextToClipboard(text)) {
      showStatus("复制到剪贴板失败，请检查浏览器权限。", "warn");
      return;
    }
    showStatus(`已复制 ${accounts.length} 个 CodeBuddy 账号到剪贴板。`, "ok");
  }

  async function importAccountsFromClipboard() {
    try {
      let rawText = "";
      if (navigator.clipboard?.readText) {
        try { rawText = await navigator.clipboard.readText(); } catch { /* use prompt fallback */ }
      }
      if (!rawText && window.prompt) rawText = window.prompt("粘贴 CodeBuddy 账号 JSON") || "";
      if (!rawText) throw new Error("无法读取剪贴板，请手动粘贴 CodeBuddy 账号 JSON。");
      const parsed = JSON.parse(rawText);
      await importAccountsData(parsed);
    } catch (error) {
      showStatus(error.message || "从剪贴板读取账号失败，请检查 JSON 格式。", "warn");
    }
  }

  window.WebClxCodeBuddyManager = Object.freeze({
    loadAccounts,
    openAddDialog,
    reloginAccount,
    switchAccount,
    checkinAccount,
    travelAccount,
    creditsAccount,
    refreshAutoBar,
    syncOauthStatus,
    detectCurrent,
    importAccountsData,
    triggerImportFile,
    importAccountsFromClipboard,
    exportAccountsFile,
    exportAccountsClipboard,
    runAllCheckin: () => runForAllAccounts("签到", checkinAccount),
    runAllTravel: () => runForAllAccounts("旅行", travelAccount),
    runAllCredits: () => runForAllAccounts("积分刷新", creditsAccount),
    isCreditsRefreshing: (id) => creditsRefreshingIds.has(id),
    getLastBatchResult: () => lastBatchResult,
  });

  window.addEventListener("DOMContentLoaded", () => {
    el("codex-account-add-codebuddy")?.addEventListener("click", openAddDialog);
    el("codebuddy-detect-current")?.addEventListener("click", detectCurrent);
    el("codebuddy-import-btn")?.addEventListener("click", triggerImportFile);
    el("codebuddy-import-toolbar")?.addEventListener("click", triggerImportFile);
    el("codebuddy-import-clipboard")?.addEventListener("click", importAccountsFromClipboard);
    el("codebuddy-import-file-input")?.addEventListener("change", handleImportFile);
    el("codebuddy-export-file")?.addEventListener("click", exportAccountsFile);
    el("codebuddy-export-clipboard")?.addEventListener("click", exportAccountsClipboard);
    el("codebuddy-auto-checkin")?.addEventListener("change", saveAutoConfig);
    el("codebuddy-auto-travel")?.addEventListener("change", saveAutoConfig);
    el("codebuddy-auto-block-international")?.addEventListener("change", saveAutoConfig);
    el("codebuddy-option-bypass")?.addEventListener("change", saveCliOptions);
    el("codebuddy-option-sandbox")?.addEventListener("change", saveCliOptions);
    el("codebuddy-option-device-fingerprint")?.addEventListener("change", saveCliOptions);
    el("codebuddy-run-checkin")?.addEventListener("click", () => {
      WebClxCodeBuddyManager.runAllCheckin();
    });
    el("codebuddy-run-travel")?.addEventListener("click", () => {
      WebClxCodeBuddyManager.runAllTravel();
    });
    el("codebuddy-refresh-credits")?.addEventListener("click", () => {
      WebClxCodeBuddyManager.runAllCredits();
    });
    el("codebuddy-add-close")?.addEventListener("click", closeAddDialog);
    el("codebuddy-oauth-start")?.addEventListener("click", startOauthLogin);
    el("codebuddy-add-form")?.addEventListener("submit", manualAdd);
    el("codebuddy-add-dialog")?.addEventListener("cancel", (event) => {
      event.preventDefault();
      closeAddDialog();
    });
    if (typeof document?.addEventListener === "function") {
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) {
          void syncOauthStatus();
        }
      });
    }
    if (typeof window?.addEventListener === "function") {
      window.addEventListener("focus", () => {
        void syncOauthStatus();
      });
      window.addEventListener("storage", (event) => {
        if (event?.key !== COMPLETED_OAUTH_STORAGE_KEY || !event.newValue) return;
        try {
          const payload = JSON.parse(event.newValue);
          if (payload?.loginId) {
            void handleOauthLoginSuccess({ ...payload, fromStorage: true });
          }
        } catch {
          // ignore
        }
      });
    }
    void syncOauthStatus();
  });
})();
