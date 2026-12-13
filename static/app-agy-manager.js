(() => {
  const list = document.getElementById("agy-preset-list");
  const name = document.getElementById("agy-preset-name");
  const input = document.getElementById("agy-preset-input");
  const status = document.getElementById("agy-status");
  let oauthSession = null;
  const setStatus = (message, tone = "muted") => {
    if (status) {
      status.textContent = message;
      status.dataset.tone = tone;
      status.hidden = !message;
    }
    const globalStatus = document.getElementById("codex-account-status");
    const agyViewHidden = document.getElementById("agy-view")?.hidden === true;
    if (globalStatus && !agyViewHidden && document.getElementById("agy-editor-panel")?.hidden !== false) {
      globalStatus.textContent = message;
      globalStatus.dataset.tone = tone === "error" ? "warn" : tone === "success" ? "ok" : tone;
      globalStatus.hidden = !message;
    }
  };
  const request = async (url, options = {}) => { const response = await fetch(url, { headers: { "Content-Type": "application/json", ...(options.headers || {}) }, ...options }); const body = await response.json().catch(() => ({})); if (!response.ok) throw new Error(body.error || body.message || `请求失败 (${response.status})`); return body; };
  const esc = (value) => { const node = document.createElement("span"); node.textContent = value == null ? "" : String(value); return node.innerHTML; };
  const formatTime = (seconds) => {
    if (!seconds) return "-";
    const date = new Date(Number(seconds) * 1000);
    if (Number.isNaN(date.getTime())) return "-";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  };
  const copyText = async (text) => {
    if (!text) return false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {}
    try {
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(textarea);
      return ok;
    } catch (_) {
      return false;
    }
  };
  const findWeeklyResetTime = (summary) => {
    const groups = Array.isArray(summary?.groups) ? summary.groups : [];
    for (const g of groups) {
      if (Array.isArray(g?.buckets)) {
        for (const b of g.buckets) {
          const w = String(b?.window || b?.bucketId || b?.id || "").toLowerCase();
          const rt = b?.resetTime || b?.reset_time;
          if (w.includes("weekly") && rt) {
            return rt;
          }
        }
      }
    }
    return "";
  };

  const isArgonGroup = (group) => {
    // 仅根据组名和 bucket 标识判定 Argon 专属组；付费 PRO 的 "Gemini Models" 组
    // description 里会列出 "Gemini 4 Argon"，不能因此把 Gemini 组误判成 Argon。
    const identity = [
      group?.displayName,
      group?.name,
      ...(Array.isArray(group?.buckets) ? group.buckets.map((b) => b?.bucketId || b?.id || b?.displayName || b?.name) : [])
    ].filter(Boolean).join(" ").toLowerCase();
    return identity.includes("argon");
  };

  const findWeeklyGeminiFraction = (summary) => {
    const groups = Array.isArray(summary?.groups) ? summary.groups : [];
    for (const g of groups) {
      if (isArgonGroup(g)) continue;
      const text = [
        g?.displayName,
        g?.name,
        g?.description,
        ...(Array.isArray(g?.buckets) ? g.buckets.map((b) => b?.bucketId || b?.id || b?.displayName || b?.name) : [])
      ].filter(Boolean).join(" ").toLowerCase();
      if (!text.includes("gemini")) continue;
      if (Array.isArray(g?.buckets)) {
        for (const b of g.buckets) {
          const w = String(b?.window || b?.bucketId || b?.id || "").toLowerCase();
          if (!w.includes("weekly")) continue;
          const rawFrac = b?.remainingFraction != null ? b.remainingFraction : b?.remaining_fraction;
          const rt = b?.resetTime || b?.reset_time;
          if (typeof rawFrac === "number" && Number.isFinite(rawFrac) && rawFrac >= 0) return rawFrac;
          if (rt) return 0; // Proto3 omits remainingFraction when exhausted
        }
      }
    }
    return null;
  };

  const extractModelFamilyFromModels = (models, matchKey) => {
    if (!models || typeof models !== "object") return null;
    let fraction = null;
    let resetTime = null;
    for (const [key, val] of Object.entries(models)) {
      const lower = key.toLowerCase();
      if (!matchKey(lower) || lower.includes("disabled") || val?.disabled === true) continue;
      const qi = val?.quotaInfo || val?.quota_info;
      if (qi) {
        const rawFrac = qi.remainingFraction != null ? qi.remainingFraction : qi.remaining_fraction;
        const rt = qi.resetTime || qi.reset_time;
        // Proto3 JSON omits remainingFraction when quota hits 0 while keeping resetTime.
        const frac = typeof rawFrac === "number" && Number.isFinite(rawFrac) && rawFrac >= 0
          ? rawFrac
          : (rt ? 0 : null);
        if (frac != null) {
          fraction = fraction == null ? frac : Math.min(fraction, frac);
        }
        if (rt && !resetTime) {
          resetTime = rt;
        }
      }
    }
    if (fraction == null && !resetTime) return null;
    return { fraction, resetTime: resetTime || "" };
  };

  const extractGeminiFromModels = (models, window, summary) => {
    const extracted = extractModelFamilyFromModels(
      models,
      (lower) => lower.includes("gemini") && !lower.includes("argon"),
    );
    if (!extracted) return null;
    if (window === "weekly") {
      // 优先从 summary 中读取真实的周额度；API 未返回时显示 "-"，不再写死 100%。
      const weeklyFrac = findWeeklyGeminiFraction(summary);
      const weeklyReset = findWeeklyResetTime(summary) || extracted.resetTime || "";
      return {
        bucketId: "gemini-weekly",
        window: "weekly",
        displayName: "Weekly Limit Remaining",
        remainingFraction: weeklyFrac,
        resetTime: weeklyReset,
      };
    }
    return {
      bucketId: "gemini-5h",
      window: "5h",
      displayName: "Five Hour Limit Remaining",
      remainingFraction: extracted.fraction,
      resetTime: extracted.resetTime,
    };
  };

  const extractClaude5hFromModels = (models, { allowThirdPartyFallback = true } = {}) => {
    const extracted = extractModelFamilyFromModels(models, (lower) => lower.includes("claude"))
      || (allowThirdPartyFallback ? extractModelFamilyFromModels(models, (lower) => lower.includes("3p") || lower.includes("gpt")) : null);
    if (!extracted?.resetTime) return null;
    return {
      bucketId: "3p-5h",
      window: "5h",
      displayName: "Five Hour Limit Remaining",
      remainingFraction: extracted.fraction,
      resetTime: extracted.resetTime,
    };
  };

  const classifyGroup = (group) => {
    if (isArgonGroup(group)) return "argon";
    const text = [
      group?.displayName,
      group?.name,
      group?.description,
      ...(Array.isArray(group?.buckets) ? group.buckets.map((b) => b?.bucketId || b?.id || b?.displayName || b?.name) : [])
    ].filter(Boolean).join(" ").toLowerCase();
    if (text.includes("gemini")) return "gemini";
    if (text.includes("claude") || text.includes("3p") || text.includes("gpt")) return "claude";
    return "other";
  };

  const resolveProviderWindowBucket = (summary, provider, models, window, { fallbackResetFromModels = false } = {}) => {
    const groups = Array.isArray(summary?.groups) ? summary.groups : [];
    const providerGroups = groups.filter((group) => classifyGroup(group) === provider);
    let b = providerGroups
      .flatMap((group) => (Array.isArray(group?.buckets) ? group.buckets : []))
      .find((bucket) => String(bucket?.window || bucket?.bucketId || bucket?.id || "").toLowerCase().includes(window));
    if (!b && provider === "gemini" && models) {
      b = extractGeminiFromModels(models, window, summary);
    }
    const hasReset = Boolean(b && (b.resetTime || b.reset_time));
    if (fallbackResetFromModels && !hasReset && models && b?.disabled !== true) {
      if (provider === "gemini") {
        const fallback = extractGeminiFromModels(models, window, summary);
        if (fallback?.resetTime) {
          b = b ? { ...b, resetTime: fallback.resetTime } : fallback;
        }
      } else if (provider === "claude" && window === "5h" && (providerGroups.length > 0 || groups.length === 0)) {
        const fallback = extractClaude5hFromModels(models, { allowThirdPartyFallback: providerGroups.length > 0 });
        if (fallback?.resetTime) {
          b = b ? { ...b, resetTime: fallback.resetTime } : fallback;
        }
      }
    }
    return b;
  };

  const formatQuotaItems = (summary, provider, models, providerDeltas = null) => {
    const formatBucket = (bucket, window, { forceZero = false } = {}) => {
      const hasExplicitFraction = Boolean(
        bucket && (bucket.remainingFraction !== undefined || bucket.remaining_fraction !== undefined),
      );
      const rawFraction = bucket?.remainingFraction != null
        ? bucket.remainingFraction
        : (bucket?.remaining_fraction != null
          ? bucket.remaining_fraction
          : (!hasExplicitFraction && (bucket?.resetTime || bucket?.reset_time) ? 0 : null));
      const fraction = forceZero ? 0 : rawFraction;
      const deltaEntry = providerDeltas?.[window] || null;
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) {
        return { value: "-", percent: null, resetTitle: "", deltaText: "", deltaDirection: "" };
      }
      const percent = Math.min(100, Math.max(0, fraction * 100));
      const rt = bucket?.resetTime || bucket?.reset_time;
      const resetText = rt ? `复位时间: ${formatNumericDate(new Date(rt))}` : "";
      const resetTitle = [bucket?.description, resetText].filter(Boolean).join(" | ");
      return {
        value: `${percent.toFixed(1)}%`,
        percent,
        resetTitle,
        deltaText: deltaEntry?.text || "",
        deltaDirection: deltaEntry?.direction || "",
      };
    };

    const weeklyBucket = resolveProviderWindowBucket(summary, provider, models, "weekly", {
      fallbackResetFromModels: true,
    });
    const weeklyItem = { label: "周", ...formatBucket(weeklyBucket, "weekly") };
    const weeklyExhausted = typeof weeklyItem.percent === "number" && weeklyItem.percent <= 0;
    const h5Bucket = resolveProviderWindowBucket(summary, provider, models, "5h", {
      fallbackResetFromModels: true,
    });
    const h5Item = { label: "5h", ...formatBucket(h5Bucket, "5h", { forceZero: weeklyExhausted }) };
    return [weeklyItem, h5Item];
  };

  const AGY_QUOTA_DELTA_DISPLAY_MS = 8000;
  const agyQuotaDeltas = new Map();

  const extractAgyQuotaPercents = (quotaCache) => {
    if (!quotaCache || quotaCache.ok !== true) return null;
    let summary = quotaCache.quotaSummary;
    let models = quotaCache.models;
    if (summary && typeof summary === "object") {
      if (!models && summary.models) models = summary.models;
      if (summary.quotaSummary) summary = summary.quotaSummary;
    }
    const readProvider = (provider) => {
      const [weeklyItem, h5Item] = formatQuotaItems(summary, provider, models);
      return {
        weekly: typeof weeklyItem?.percent === "number" && Number.isFinite(weeklyItem.percent) ? weeklyItem.percent : null,
        "5h": typeof h5Item?.percent === "number" && Number.isFinite(h5Item.percent) ? h5Item.percent : null,
      };
    };
    return {
      gemini: readProvider("gemini"),
      claude: readProvider("claude"),
    };
  };

  const computeAgyQuotaDeltas = (prevCache, nextCache) => {
    const prev = extractAgyQuotaPercents(prevCache);
    const next = extractAgyQuotaPercents(nextCache);
    if (!prev || !next) return null;
    const result = { gemini: {}, claude: {} };
    let hasAny = false;
    for (const provider of ["gemini", "claude"]) {
      for (const window of ["weekly", "5h"]) {
        const prevPct = prev[provider][window];
        const nextPct = next[provider][window];
        if (prevPct == null || nextPct == null) continue;
        const deltaTenths = Math.round(nextPct * 10) - Math.round(prevPct * 10);
        if (deltaTenths === 0) continue;
        const delta = deltaTenths / 10;
        result[provider][window] = {
          delta,
          text: `${delta > 0 ? "+" : ""}${delta.toFixed(1)}%`,
          direction: delta > 0 ? "up" : "down",
        };
        hasAny = true;
      }
    }
    return hasAny ? result : null;
  };

  const formatQuotaCell = (summary, models, deltas = null) => {
    if (summary && typeof summary === "object") {
      if (!models && summary.models) models = summary.models;
      if (summary.quotaSummary) summary = summary.quotaSummary;
    }
    if (!summary && !models) return null;
    const claudeItems = formatQuotaItems(summary, "claude", models, deltas?.claude);
    const geminiItems = formatQuotaItems(summary, "gemini", models, deltas?.gemini);
    const hasAny = [...claudeItems, ...geminiItems].some((item) => item?.percent != null);
    if (!hasAny) return null;
    const renderRow = (label, items, provider) => {
      if (!items || !items.some((item) => item?.percent != null)) return "";
      const hasDelta = items.some((item) => Boolean(item?.deltaText));
      const itemsHtml = items.map(quotaItemHtml).join('<span class="agy-quota-sep">·</span>');
      return `<div class="agy-time-row${hasDelta ? " has-quota-delta" : ""}" data-quota-provider="${provider}"><span class="agy-quota-window agy-model-label">${esc(label)}</span>${itemsHtml}</div>`;
    };
    const gRow = renderRow("Gemini", geminiItems, "gemini");
    const cRow = renderRow("Claude", claudeItems, "claude");
    return `<div class="agy-time-lines">${gRow}${cRow}</div>`;
  };

  const getProviderResetInfo = (summary, provider, models) => {
    const now = Date.now();
    const parse = (window, label) => {
      const b = resolveProviderWindowBucket(summary, provider, models, window, {
        fallbackResetFromModels: true,
      });
      if (!b) return null;
      const rt = b.resetTime || b.reset_time;
      const d = rt ? new Date(rt) : null;
      const valid = d && !Number.isNaN(d.getTime());
      const diff = valid ? d.getTime() - now : -1;
      return {
        label,
        bucket: b,
        date: valid ? d : null,
        diff,
        isReset: diff <= 0,
      };
    };

    const h5 = parse("5h", "5h");
    const weekly = parse("weekly", "周");
    if (!h5?.date && !weekly?.date) return null;
    return { h5, weekly };
  };

  const formatNumericDate = (date) => {
    if (!date || Number.isNaN(date.getTime())) return "-";
    const pad = (n) => String(n).padStart(2, "0");
    const m = pad(date.getMonth() + 1);
    const d = pad(date.getDate());
    const hh = pad(date.getHours());
    const mm = pad(date.getMinutes());
    const ss = pad(date.getSeconds());
    return `${m}-${d} ${hh}:${mm}:${ss}`;
  };

  const formatCountdown = (diffMs) => {
    if (diffMs <= 0) return "已重置";
    const totalSeconds = Math.max(1, Math.floor(diffMs / 1000));
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    if (days > 0) return `${days}天${hours}小时`;
    if (hours > 0) return `${hours}小时${minutes}分`;
    return `${minutes}分`;
  };

  const formatResetTimeCell = (summary, models) => {
    if (summary && typeof summary === "object") {
      if (!models && summary.models) models = summary.models;
      if (summary.quotaSummary) summary = summary.quotaSummary;
    }
    const g = getProviderResetInfo(summary, "gemini", models);
    const c = getProviderResetInfo(summary, "claude", models);
    if (!g && !c) return null;
    const renderRow = (label, info, provider) => {
      if (!info) return "";
      const parts = [];
      if (info.weekly?.date) {
        parts.push(`周 ${formatNumericDate(info.weekly.date)}`);
      } else {
        parts.push("周 -");
      }
      if (info.h5?.date) {
        parts.push(`5h ${formatNumericDate(info.h5.date)}`);
      } else {
        parts.push("5h -");
      }
      const text = parts.join(" · ");
      const full5h = info.h5?.date ? `5h: ${formatNumericDate(info.h5.date)}` : "5h: 无数据";
      const fullW = info.weekly?.date ? `周: ${formatNumericDate(info.weekly.date)}` : "周: 无数据";
      const title = [label + " 复位时间", fullW, full5h].join(" | ");
      return `<div class="agy-time-row" data-quota-provider="${provider}" title="${esc(title)}"><span class="agy-quota-window agy-model-label">${esc(label)}</span><span class="mono-text">${esc(text)}</span></div>`;
    };
    const gRow = renderRow("Gemini", g, "gemini");
    const cRow = renderRow("Claude", c, "claude");
    return `<div class="agy-time-lines">${gRow}${cRow}</div>`;
  };

  const formatCountdownCell = (summary, models, window) => {
    if (summary && typeof summary === "object") {
      if (!models && summary.models) models = summary.models;
      if (summary.quotaSummary) summary = summary.quotaSummary;
    }
    const g = getProviderResetInfo(summary, "gemini", models);
    const c = getProviderResetInfo(summary, "claude", models);
    if (!g && !c) return null;
    const field = window === "5h" ? "h5" : window;
    const windowLabel = window === "weekly" ? "周" : "5h";
    const renderRow = (label, info, provider) => {
      if (!info) return "";
      const entry = info[field];
      const text = entry?.date ? formatCountdown(entry.diff) : "-";
      const title = `${label} ${windowLabel}倒计时 | ${text}`;
      return `<div class="agy-time-row" data-quota-provider="${provider}" title="${esc(title)}"><span class="agy-quota-window agy-model-label">${esc(label)}</span><span class="mono-text">${esc(text)}</span></div>`;
    };
    const gRow = renderRow("Gemini", g, "gemini");
    const cRow = renderRow("Claude", c, "claude");
    return `<div class="agy-time-lines">${gRow}${cRow}</div>`;
  };

  const isPaidAgyQuotaCache = (quotaCache) => {
    if (!quotaCache?.ok) return false;
    const models = quotaCache.models && typeof quotaCache.models === "object" ? quotaCache.models : {};
    const entries = Object.entries(models);
    const isEnabled = (key, value) => !key.toLowerCase().includes("disabled") && value?.disabled !== true;
    const isPaidModel = (key) => /^gemini-4-(?:neon|carbon|argon)(?:-|$)/i.test(key);
    const enabledEntries = entries.filter(([key, value]) => isEnabled(key, value));
    // 实测免费与付费 Pro 的 paidTier/currentTier 相同；Neon/Carbon/Argon 权限才可区分。
    // Hydrogen 在免费账号也可能启用，不能作为付费依据。
    if (enabledEntries.some(([key]) => isPaidModel(key))) {
      return true;
    }
    const groups = Array.isArray(quotaCache.quotaSummary?.groups) ? quotaCache.quotaSummary.groups : [];
    const groupText = (group) => [group?.displayName, group?.name, group?.description].filter(Boolean).join(" ");
    return groups.some((group) => /\bgemini\s+4\s+(?:neon|carbon|argon)\b/i.test(groupText(group)));
  };

  // 与「套餐」列徽标同源：kind 为 "paid" / "free" / ""（尚未识别），快速刷新按此筛选账号。
  const getAgyPlanBadgeState = (quotaCache) => {
    if (!quotaCache?.ok) return { kind: "", title: "" };
    if (isPaidAgyQuotaCache(quotaCache)) {
      return { kind: "paid", title: "付费 Pro：已启用 Gemini 4 Neon/Carbon/Argon 模型权限" };
    }
    const models = quotaCache.models && typeof quotaCache.models === "object" ? quotaCache.models : {};
    const entries = Object.entries(models);
    const isEnabled = (key, value) => !key.toLowerCase().includes("disabled") && value?.disabled !== true;
    const enabledEntries = entries.filter(([key, value]) => isEnabled(key, value));
    if (enabledEntries.some(([key]) => key.toLowerCase().includes("gemini"))) {
      return { kind: "free", title: "免费 Pro：未启用 Gemini 4 Neon/Carbon/Argon 模型权限" };
    }
    const groups = Array.isArray(quotaCache.quotaSummary?.groups) ? quotaCache.quotaSummary.groups : [];
    const groupText = (group) => [group?.displayName, group?.name, group?.description].filter(Boolean).join(" ");
    if (groups.some((group) => /gemini/i.test(groupText(group)))) {
      return { kind: "free", title: "免费 Pro：Gemini 配额分组不含 Neon/Carbon/Argon 模型权限" };
    }
    return { kind: "", title: "" };
  };

  const getAgyPlanKind = (quotaCache) => getAgyPlanBadgeState(quotaCache).kind;

  const formatAgyPlanBadge = (quotaCache) => {
    const { kind, title } = getAgyPlanBadgeState(quotaCache);
    if (!kind) return "";
    const className = kind === "paid" ? "status-badge success agy-plan-badge paid" : "status-badge agy-plan-badge free";
    return `<span class="${className}" title="${title}">${kind === "paid" ? "付费 Pro" : "免费 Pro"}</span>`;
  };

  const quotaItemHtml = (entry) => {
    const tone = entry.percent == null ? "" : entry.percent >= 50 ? " ok" : entry.percent >= 20 ? " mid" : " low";
    const bar = entry.percent == null ? "" : `<span class="agy-quota-bar${tone}"><span class="agy-quota-bar-fill" style="width:${entry.percent.toFixed(1)}%"></span></span>`;
    const titleAttr = entry.resetTitle ? ` title="${esc(entry.resetTitle)}"` : "";
    const valueHtml = entry.deltaText
      ? `<span class="agy-quota-value-wrap"><span class="agy-quota-delta is-${entry.deltaDirection}" data-quota-delta="${esc(entry.deltaText)}">${esc(entry.deltaText)}</span><span class="agy-quota-value">${esc(entry.value)}</span></span>`
      : esc(entry.value);
    return `<span class="agy-quota-item"${titleAttr}><span class="agy-quota-window">${esc(entry.label)}</span>${bar}${valueHtml}</span>`;
  };

  const clearAgyQuotaDelta = (id, { rerender = false } = {}) => {
    if (!id) return;
    const entry = agyQuotaDeltas.get(id);
    if (entry?.timer && typeof clearTimeout === "function") {
      clearTimeout(entry.timer);
    }
    agyQuotaDeltas.delete(id);
    if (!rerender) return;
    const cell = queryQuotaCells(id).quota;
    if (!cell) return;
    if (typeof cell.querySelectorAll === "function") {
      cell.querySelectorAll(".agy-quota-delta").forEach((el) => el.remove?.());
      cell.querySelectorAll(".agy-time-row.has-quota-delta").forEach((el) => el.classList?.remove?.("has-quota-delta"));
      return;
    }
    if (!agyQuotingIds.has(id) && !serverQuotingIds.has(id) && !agyQuotaErrors.has(id)) {
      const item = lastAgyItems.find((candidate) => candidate?.id === id);
      if (item?.quota_cache?.ok) {
        cell.innerHTML = formatQuotaCell(item.quota_cache.quotaSummary, item.quota_cache.models, null) || "-";
      }
    }
  };

  const getActiveAgyQuotaDeltas = (id) => {
    const entry = agyQuotaDeltas.get(id);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      clearAgyQuotaDelta(id);
      return null;
    }
    return entry.deltas;
  };

  const setAgyQuotaDelta = (id, deltas) => {
    clearAgyQuotaDelta(id);
    if (!id || !deltas) return;
    const timer = typeof setTimeout === "function"
      ? setTimeout(() => clearAgyQuotaDelta(id, { rerender: true }), AGY_QUOTA_DELTA_DISPLAY_MS)
      : null;
    agyQuotaDeltas.set(id, {
      deltas,
      expiresAt: Date.now() + AGY_QUOTA_DELTA_DISPLAY_MS,
      timer,
    });
  };

  const recordAgyQuotaDelta = (id, prevCache, nextCache) => {
    const deltas = computeAgyQuotaDeltas(prevCache, nextCache);
    if (deltas) setAgyQuotaDelta(id, deltas);
    else clearAgyQuotaDelta(id);
  };

  const reconcileAgyQuotaDeltas = (items) => {
    const activeIds = new Set((Array.isArray(items) ? items : []).map((item) => item?.id).filter(Boolean));
    for (const id of Array.from(agyQuotaDeltas.keys())) {
      if (!activeIds.has(id)) clearAgyQuotaDelta(id);
    }
  };
  const agyRuntimeErrors = new Map();
  const AGY_QUOTA_ERRORS_STORAGE_KEY = "webclx:agy-quota-errors";
  const loadAgyQuotaErrors = () => {
    const map = new Map();
    try {
      const storage = typeof sessionStorage !== "undefined" ? sessionStorage : null;
      const raw = storage ? storage.getItem(AGY_QUOTA_ERRORS_STORAGE_KEY) : null;
      const parsed = raw ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === "object") {
        for (const [id, entry] of Object.entries(parsed)) {
          if (id && entry && typeof entry.message === "string" && entry.message.trim()) {
            map.set(id, { message: entry.message.trim(), at: Number(entry.at) || 0 });
          }
        }
      }
    } catch (_) {}
    return map;
  };
  const persistAgyQuotaErrors = () => {
    try {
      const storage = typeof sessionStorage !== "undefined" ? sessionStorage : null;
      if (!storage) return;
      const payload = {};
      for (const [id, entry] of agyQuotaErrors.entries()) {
        payload[id] = entry;
      }
      storage.setItem(AGY_QUOTA_ERRORS_STORAGE_KEY, JSON.stringify(payload));
    } catch (_) {}
  };
  const agyQuotaErrors = loadAgyQuotaErrors();
  const setAgyQuotaError = (id, message, at = Date.now()) => {
    if (!id) return;
    const text = String(message || "").trim() || "查询失败";
    agyQuotaErrors.set(id, { message: text, at: Number(at) || Date.now() });
    persistAgyQuotaErrors();
  };
  const clearAgyQuotaError = (id) => {
    if (!id) return;
    if (agyQuotaErrors.delete(id)) persistAgyQuotaErrors();
  };
  const reconcileAgyQuotaErrors = (items) => {
    const listItems = Array.isArray(items) ? items : [];
    const byId = new Map(listItems.filter((item) => item?.id).map((item) => [item.id, item]));
    for (const [id, entry] of Array.from(agyQuotaErrors.entries())) {
      const item = byId.get(id);
      if (!item) {
        clearAgyQuotaError(id);
        continue;
      }
      if (item.quota_cache?.ok === true && Number(item.quota_cached_at || 0) * 1000 > Number(entry?.at || 0)) {
        clearAgyQuotaError(id);
        agyRuntimeErrors.delete(id);
      }
    }
    for (const id of Array.from(agyRuntimeErrors.keys())) {
      if (!byId.has(id)) agyRuntimeErrors.delete(id);
    }
  };
  const formatAgyQuotaErrorAt = (ms, fallbackSeconds = null) => {
    const ts = Number(ms) || (fallbackSeconds ? Number(fallbackSeconds) * 1000 : 0);
    if (!ts) return "-";
    return typeof window.formatAccountRefreshedTime === "function"
      ? window.formatAccountRefreshedTime(ts)
      : formatNumericDate(new Date(ts));
  };

  const renderAgyStatusContent = (valid, errDetail) => {
    if (!valid) {
      return `<span class="status-badge error" title="${esc(errDetail || "账号无效")}">无效</span>`;
    }
    if (errDetail) {
      return `<span class="status-badge error" title="${esc(errDetail)}">不可用</span>`;
    }
    return '<span class="status-badge success">可用</span>';
  };
  const setAgyStatusCellState = (id, valid, errDetail = "") => {
    const statusCell = list?.querySelector(`.agy-col-status[data-status-id="${CSS.escape(id)}"]`);
    if (!statusCell) return;
    statusCell.innerHTML = renderAgyStatusContent(valid, errDetail);
    if (errDetail) {
      statusCell.title = errDetail;
    } else {
      statusCell.removeAttribute("title");
    }
  };

  const renderRow = (item) => {
    const row = document.createElement("tr");
    if (item.current) {
      row.className = "agy-row-current current-row";
    }
    if (item.disabled) {
      row.classList.add("disabled-row");
    }
    const cacheQuotaErr = item.quota_cache && item.quota_cache.ok === false
      ? {
        message: typeof item.quota_cache.error === "string"
          ? item.quota_cache.error
          : item.quota_cache.error?.message || "配额查询失败",
        at: item.quota_cached_at ? Number(item.quota_cached_at) * 1000 : 0,
      }
      : null;
    const storedQuotaErr = agyQuotaErrors.get(item.id);
    const effectiveStoredQuotaErr = storedQuotaErr
      && !(item.quota_cache?.ok === true && Number(item.quota_cached_at || 0) * 1000 > Number(storedQuotaErr.at || 0))
      ? storedQuotaErr
      : null;
    const quotaErr = (cacheQuotaErr && (!effectiveStoredQuotaErr || Number(cacheQuotaErr.at || 0) >= Number(effectiveStoredQuotaErr.at || 0)))
      ? cacheQuotaErr
      : (effectiveStoredQuotaErr || cacheQuotaErr);
    const agyErrParts = [];
    if (!item.valid) agyErrParts.push("账号 Token 无效或已过期");
    if (quotaErr?.message) {
      agyErrParts.push(`配额查询失败：${quotaErr.message}`);
    }
    if (agyRuntimeErrors.has(item.id)) {
      const runtimeMsg = agyRuntimeErrors.get(item.id);
      if (!agyErrParts.includes(runtimeMsg)) agyErrParts.push(runtimeMsg);
    }
    const agyErrDetail = agyErrParts.join("\n");
    if (agyErrDetail) {
      row.classList.add("error-row");
    }
    if (row.dataset) {
      row.dataset.agyId = item.id;
    } else if (typeof row.setAttribute === "function") {
      row.setAttribute("data-agy-id", item.id);
    }

    const toggleDisabled = async () => {
      const nextDisabled = !item.disabled;
      setStatus(`正在${nextDisabled ? "禁用" : "启用"} ${item.name || item.id}…`, "info");
      try {
        await request(`/api/agy/presets/${encodeURIComponent(item.id)}/disabled`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ disabled: nextDisabled }),
        });
        setStatus(`${nextDisabled ? "已禁用" : "已启用"}：${item.name || item.id}`, "success");
        await load();
      } catch (error) { setStatus(error.message, "error"); }
    };

    const isApplying = agyApplyingIds.has(item.id) || serverApplyingId === item.id;
    const actionItems = [
      {
        label: isApplying ? "切换中…" : (item.current ? "重新切换到此账号" : "切换到此账号"),
        disabled: Boolean(item.disabled) || isApplying,
        title: item.disabled
          ? "账号已禁用，请先启用后再切换"
          : isApplying
            ? "正在切换此账号…"
            : (item.current ? "已是当前账号，点击强制重新切换并刷新凭据" : ""),
        handler: () => action(item.id, "apply"),
      },
      {
        label: "查询配额",
        handler: () => quota(item.id),
      },
      {
        label: "测试",
        handler: () => action(item.id, "test"),
      },
      {
        label: item.disabled ? "启用" : "禁用",
        handler: toggleDisabled,
      },
      {
        label: "删除",
        danger: true,
        handler: async () => {
          if (!window.confirm("删除这个 AGY 预设？")) return;
          try {
            await request(`/api/agy/presets/${encodeURIComponent(item.id)}`, { method: "DELETE" });
            setStatus("预设已删除", "success");
            await load();
          } catch (error) { setStatus(error.message, "error"); }
        },
      },
    ];

    const actionsCell = document.createElement("td");
    actionsCell.className = "agy-col-actions agy-actions-cell codex-account-action-cell";
    if (typeof createPresetActionMenu === "function") {
      actionsCell.appendChild(
        createPresetActionMenu(actionItems, { label: `${item.name || "账号"} 的操作` }),
      );
    } else {
      const applyBtn = item.current
        ? `<button class="button secondary agy-apply is-current" data-id="${esc(item.id)}" type="button"${item.disabled || isApplying ? " disabled" : ""} title="${item.disabled ? "账号已禁用，请先启用后再切换" : isApplying ? "正在切换此账号…" : "已是当前账号，点击强制重新切换并刷新凭据"}">${isApplying ? "切换中…" : "重新切换"}</button>`
        : `<button class="button primary agy-apply" data-id="${esc(item.id)}" type="button"${item.disabled || isApplying ? " disabled" : ""}>${isApplying ? "切换中…" : "切换"}</button>`;
      actionsCell.innerHTML = `<div class="toolbar agy-actions"><button class="button secondary agy-quota" data-id="${esc(item.id)}" type="button">查询配额</button><button class="button secondary agy-test" data-id="${esc(item.id)}" type="button">测试</button>${applyBtn}<button class="button danger agy-delete" data-id="${esc(item.id)}" type="button">删除</button></div>`;
    }

    const cachedItems = !quotaErr && item.quota_cache?.ok ? {
      quota: formatQuotaCell(item.quota_cache.quotaSummary, item.quota_cache.models, getActiveAgyQuotaDeltas(item.id)),
      reset: formatResetTimeCell(item.quota_cache.quotaSummary, item.quota_cache.models),
      countdownWeekly: formatCountdownCell(item.quota_cache.quotaSummary, item.quota_cache.models, "weekly"),
      countdown5h: formatCountdownCell(item.quota_cache.quotaSummary, item.quota_cache.models, "5h"),
    } : null;
    const isQuoting = agyQuotingIds.has(item.id) || serverQuotingIds.has(item.id);
    const timeTitle = isQuoting
      ? "正在查询额度…"
      : quotaErr
        ? `${quotaErr.message}${item.quota_cached_at ? `\n上次成功缓存：${formatTime(item.quota_cached_at)}` : ""}`
        : (item.quota_cached_at ? `缓存时间：${formatTime(item.quota_cached_at)}` : "尚未缓存");
    const errorToneAttr = isQuoting ? ' data-tone="info"' : (quotaErr ? ' data-tone="error"' : "");
    const quotaBody = isQuoting
      ? "查询中…"
      : quotaErr
        ? `<div class="agy-quota-lines agy-quota-error" title="${esc(quotaErr.message)}">${esc(quotaErr.message)}</div>`
        : (cachedItems?.quota || "-");
    const resetBody = isQuoting ? "查询中…" : (quotaErr ? "-" : (cachedItems?.reset || "-"));
    const countdownWeeklyBody = isQuoting ? "查询中…" : (quotaErr ? "-" : (cachedItems?.countdownWeekly || "-"));
    const countdown5hBody = isQuoting ? "查询中…" : (quotaErr ? "-" : (cachedItems?.countdown5h || "-"));
    const quotaCellHtml = `<td class="agy-quota-cell agy-col-quota" data-quota-id="${esc(item.id)}"${errorToneAttr} title="${esc(timeTitle)}">${quotaBody}</td>`;
    const resetCellHtml = `<td class="agy-reset-cell agy-col-reset" data-quota-id="${esc(item.id)}"${errorToneAttr} title="${esc(timeTitle)}">${resetBody}</td>`;
    const countdownWeeklyCellHtml = `<td class="agy-countdown-cell agy-countdown-weekly-cell agy-col-countdown agy-col-countdown-weekly" data-quota-id="${esc(item.id)}"${errorToneAttr} title="${esc(timeTitle)}">${countdownWeeklyBody}</td>`;
    const countdown5hCellHtml = `<td class="agy-countdown-cell agy-countdown-5h-cell agy-col-countdown agy-col-countdown-5h" data-quota-id="${esc(item.id)}"${errorToneAttr} title="${esc(timeTitle)}">${countdown5hBody}</td>`;
    const nameTitle = item.email ? `点击复制邮箱: ${esc(item.email)}` : "未解析邮箱";
    const planBadge = formatAgyPlanBadge(item.quota_cache);
    const currentBadge = item.current ? ' <span class="agy-current-badge">当前</span>' : "";
    const applyingBadge = isApplying ? ' <span class="status-badge">切换中…</span>' : "";
    const disabledBadge = item.disabled ? ' <span class="account-disabled-badge">已禁用</span>' : "";
    const planCellHtml = `<td class="agy-col-plan agy-plan-cell"><span class="agy-plan-badge-slot" data-plan-id="${esc(item.id)}">${planBadge || "-"}</span></td>`;
    const nameCellHtml = `<td class="agy-col-name agy-name-clickable" data-copy-email="${esc(item.email || "")}" title="${nameTitle}">${esc(item.name || "未命名")}${currentBadge}${applyingBadge}${disabledBadge}</td>`;
    const emailCellHtml = `<td class="agy-col-email">${esc(item.email || "未解析")}</td>`;
    const rawNote = typeof window.normalizeAccountNote === "function"
      ? window.normalizeAccountNote(item.note)
      : String(item.note || "").trim();
    const noteTitle = rawNote ? `${rawNote}\n（点击编辑备注）` : "点击添加备注";
    const noteCellHtml = `<td class="agy-col-note account-note-cell" data-note-id="${esc(item.id)}" title="${esc(noteTitle)}"><span class="account-note-text${rawNote ? "" : " is-empty"}">${esc(rawNote || "-")}</span></td>`;
    const statusCellHtml = `<td class="agy-col-status" data-status-id="${esc(item.id)}"${agyErrDetail ? ` title="${esc(agyErrDetail)}"` : ""}>${renderAgyStatusContent(Boolean(item.valid), agyErrDetail)}</td>`;
    const quotaAtText = isQuoting
      ? "查询中…"
      : quotaErr
        ? formatAgyQuotaErrorAt(quotaErr.at, item.quota_cached_at)
        : (typeof window.formatAccountRefreshedTime === "function"
          ? window.formatAccountRefreshedTime(item.quota_cached_at ? item.quota_cached_at * 1000 : null)
          : formatTime(item.quota_cached_at));
    const quotaAtTitleAttr = isQuoting ? "" : (quotaErr ? ` title="${esc(`刷新失败：${quotaErr.message}`)}"` : "");
    const quotaAtCellHtml = `<td class="agy-col-quota-at agy-quota-at-cell" data-quota-id="${esc(item.id)}"${errorToneAttr}${quotaAtTitleAttr}>${esc(quotaAtText)}</td>`;
    const savedCellHtml = `<td class="agy-col-saved agy-saved-cell">${esc(formatTime(item.saved_at))}</td>`;
    const lastSwitchValue = item.last_switch_at ?? item.lastSwitchAt ?? null;
    const lastSwitchText = typeof window.formatAccountRefreshedTime === "function"
      ? window.formatAccountRefreshedTime(lastSwitchValue)
      : formatTime(lastSwitchValue ? Number(lastSwitchValue) / 1000 : null);
    const lastSwitchTitle = lastSwitchText === "-" || lastSwitchText === "—"
      ? "切换时间未记录"
      : `最近切换时间：${lastSwitchText}`;
    const lastSwitchCellHtml = `<td class="agy-col-last-switch agy-last-switch-cell" title="${esc(lastSwitchTitle)}">${esc(lastSwitchText)}</td>`;
    const usageCount = typeof window.windowedUsageCount === "function"
      ? window.windowedUsageCount(item)
      : Number(item.switch_count || 0);
    const usageLabel = typeof window.getAccountUsageWindowLabel === "function"
      ? window.getAccountUsageWindowLabel()
      : "全部（累计）";
    const usageTitle = `「使用」统计窗口：${usageLabel}`;
    const usageCellHtml = `<td class="agy-col-usage agy-usage-cell" title="${esc(usageTitle)}">${esc(String(usageCount))}</td>`;

    row.appendChild(actionsCell);
    row.insertAdjacentHTML(
      "beforeend",
      `${planCellHtml}${nameCellHtml}${emailCellHtml}${noteCellHtml}${statusCellHtml}${quotaCellHtml}${resetCellHtml}${countdownWeeklyCellHtml}${countdown5hCellHtml}${quotaAtCellHtml}${savedCellHtml}${lastSwitchCellHtml}${usageCellHtml}`
    );
    const noteCell = typeof row.querySelector === "function" ? row.querySelector(".agy-col-note") : null;
    if (noteCell && typeof window.bindAccountNoteCell === "function") {
      window.bindAccountNoteCell(noteCell, {
        note: rawNote,
        onSave: (nextNote) => saveAgyNote(item, nextNote),
      });
    }
    return row;
  };
  async function saveAgyNote(item, nextNote) {
    setStatus(`正在保存 ${item.name || item.id} 的备注…`, "info");
    try {
      const res = await request(`/api/agy/presets/${encodeURIComponent(item.id)}/note`, {
        method: "PUT",
        body: JSON.stringify({ note: nextNote }),
      });
      const savedNote = res?.note ?? (nextNote || null);
      lastAgyItems = lastAgyItems.map((entry) => (
        entry?.id === item.id ? { ...entry, note: savedNote } : entry
      ));
      setStatus(savedNote ? `已保存备注：${item.name || item.id}` : `已清空备注：${item.name || item.id}`, "success");
      return savedNote || "";
    } catch (error) {
      setStatus(error.message || "保存备注失败", "error");
      throw error;
    }
  }
  let lastAgyItems = [];
  let agySortState = { key: "", direction: 1 };
  const agyQuotingIds = new Set();
  const agyTestingIds = new Set();
  const agyApplyingIds = new Set();
  let serverApplyingId = null;
  const serverQuotingIds = new Set();
  let serverQuotaAll = null;
  let taskPollTimer = null;
  let lastSeenApplyFinishedAt = 0;
  let lastSeenQuotaAllFinishedAt = 0;
  const getAgyCountdownSortValue = (item, windowKey) => {
    if (item?.quota_cache?.ok !== true || !["weekly", "5h"].includes(windowKey)) return null;
    let summary = item.quota_cache.quotaSummary;
    const models = item.quota_cache.models;
    if (summary?.quotaSummary) summary = summary.quotaSummary;
    const c = getProviderResetInfo(summary, "claude", models);
    const g = getProviderResetInfo(summary, "gemini", models);
    const field = windowKey === "5h" ? "h5" : windowKey;
    const values = [c?.[field], g?.[field]]
      .filter((entry) => entry?.date && !Number.isNaN(entry.date.getTime()) && Number.isFinite(entry.diff))
      .map((entry) => Math.max(0, entry.diff));
    return values.length ? Math.min(...values) : null;
  };
  const sortAgyItems = (items, key = "", direction = 1) => {
    const sortable = key === "weekly" || key === "5h";
    const sign = direction === -1 ? -1 : 1;
    return (Array.isArray(items) ? items : [])
      .map((item, index) => ({
        item,
        index,
        isPaid: isPaidAgyQuotaCache(item?.quota_cache),
        value: sortable ? getAgyCountdownSortValue(item, key) : null,
      }))
      .sort((a, b) => {
        const disabledDelta = Number(Boolean(a.item?.disabled)) - Number(Boolean(b.item?.disabled));
        if (disabledDelta) return disabledDelta;
        const paidDelta = Number(b.isPaid) - Number(a.isPaid);
        if (sortable) {
          if (a.value == null && b.value != null) return 1;
          if (a.value != null && b.value == null) return -1;
          if (a.value != null && b.value != null && a.value !== b.value) {
            return (a.value - b.value) * sign;
          }
        }
        if (paidDelta) return paidDelta;
        return a.index - b.index;
      })
      .map(({ item }) => item);
  };
  const updateAgySortHeaders = () => {
    for (const key of ["weekly", "5h"]) {
      const button = document.getElementById(`agy-sort-${key}`);
      if (!button) continue;
      const active = agySortState.key === key;
      const label = key === "weekly" ? "周倒计时" : "5h倒计时";
      const icon = button.querySelector(".agy-sort-icon");
      if (icon) icon.textContent = active ? (agySortState.direction === 1 ? "↑" : "↓") : "↕";
      button.closest("th")?.setAttribute("aria-sort", active ? (agySortState.direction === 1 ? "ascending" : "descending") : "none");
      button.title = active
        ? `${label}当前${agySortState.direction === 1 ? "正序" : "逆序"}，点击切换为${agySortState.direction === 1 ? "逆序" : "正序"}`
        : `点击按${label}正序排序`;
    }
  };
  function paintAgyRows(items) {
    if (!list) return;
    list.innerHTML = "";
    if (!items.length) {
      list.innerHTML = '<tr><td colspan="14" class="muted-text">暂无 AGY 预设</td></tr>';
      return;
    }
    const ordered = sortAgyItems(items, agySortState.key, agySortState.direction);
    for (const item of ordered) {
      list.appendChild(renderRow(item));
    }
  }
  // 切换「使用」统计窗口时用缓存重画，不发起网络请求。
  function renderUsageWindow() {
    paintAgyRows(lastAgyItems);
  }
  async function load(options = {}) {
    if (!list) return;
    try {
      const prevById = new Map((Array.isArray(lastAgyItems) ? lastAgyItems : []).map((entry) => [entry?.id, entry]));
      const items = await request("/api/agy/presets");
      lastAgyItems = (Array.isArray(items) ? items : []).map((item) => {
        const prev = prevById.get(item?.id);
        if (prev?.quota_cache && Number(prev.quota_cached_at || 0) > Number(item?.quota_cached_at || 0)) {
          return { ...item, quota_cache: prev.quota_cache, quota_cached_at: prev.quota_cached_at };
        }
        return item;
      });
      if (prevById.size > 0) {
        for (const nextItem of lastAgyItems) {
          const prev = prevById.get(nextItem?.id);
          if (!prev) continue;
          const cachedAtChanged = Number(nextItem?.quota_cached_at || 0) !== Number(prev?.quota_cached_at || 0);
          const deltas = computeAgyQuotaDeltas(prev?.quota_cache, nextItem?.quota_cache);
          if (deltas) setAgyQuotaDelta(nextItem.id, deltas);
          else if (cachedAtChanged) clearAgyQuotaDelta(nextItem.id);
        }
      }
      reconcileAgyQuotaErrors(lastAgyItems);
      reconcileAgyQuotaDeltas(lastAgyItems);
      paintAgyRows(lastAgyItems);
      if (!options?.skipTaskSync) {
        await syncTaskStatus();
      }
    } catch (error) { setStatus(error.message, "error"); }
  }
  const importItemsFromParsed = (parsed) => {
    if (Array.isArray(parsed)) return parsed.length ? parsed : null;
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.email || parsed.refresh_token || parsed.refreshToken) return [parsed];
    if (Array.isArray(parsed.accounts) && parsed.accounts.length) return parsed.accounts;
    if (Array.isArray(parsed.items) && parsed.items.length) return parsed.items;
    return null;
  };
  const describeImportResult = (result) => {
    const imported = Number(result.imported || 0);
    const updated = Number(result.updated || 0);
    const skipped = Number(result.skipped || 0);
    const errors = Array.isArray(result.errors) ? result.errors.filter(Boolean) : [];
    let message = `已导入 ${imported} 个新账号，更新 ${updated} 个账号。`;
    if (skipped) message += `跳过 ${skipped} 个。`;
    if (errors.length) message += errors.join("；");
    return { message, skipped };
  };
  async function savePreset() {
    let parsed;
    try { parsed = JSON.parse(input.value.trim()); }
    catch { setStatus("文本不是合法 JSON", "error"); return; }
    const items = importItemsFromParsed(parsed);
    if (items) {
      if (!window.confirm(`确定导入 ${items.length} 个 AGY 账号吗？相同邮箱会更新已有 refresh token。`)) return;
      try {
        setStatus("正在导入…", "info");
        const result = await request("/api/agy/presets/import", { method: "POST", body: JSON.stringify(items) });
        const { message, skipped } = describeImportResult(result);
        setStatus(message, skipped ? "info" : "success");
        if (!skipped) { name.value = ""; input.value = ""; }
        await load();
      } catch (error) { setStatus(error.message, "error"); }
      return;
    }
    try {
      await request("/api/agy/presets", { method: "POST", body: JSON.stringify({ name: name.value.trim(), token: parsed }) });
      name.value = "";
      input.value = "";
      setStatus("AGY 预设已保存", "success");
      await load();
    } catch (error) { setStatus(error.message, "error"); }
  }
  async function importCurrent() {
    try {
      setStatus("正在读取本机 AGY 登录…", "info");
      const res = await request("/api/agy/current/import", { method: "POST" });
      const label = res?.email || res?.name || res?.id || "";
      setStatus(
        res?.imported
          ? `本机已登录账号已备份到 AGY 预设${label ? `：${label}` : ""}`
          : `已同步本机登录账号到 AGY 预设${label ? `：${label}` : ""}`,
        "success",
      );
      await load();
    } catch (error) {
      setStatus(error.message, "error");
    }
  }
  async function startOauth() { try { setStatus("正在生成 AGY OAuth 登录链接…", "info"); const session = await request("/api/agy/oauth/start", { method: "POST" }); oauthSession = session; const open = document.getElementById("agy-oauth-open"); const panel = document.getElementById("agy-oauth-panel"); if (open) { open.href = session.auth_url; open.hidden = false; } if (panel) panel.hidden = false; window.open(session.auth_url, "agy-oauth", "noopener,noreferrer"); setStatus("请完成 Google 登录，然后粘贴回调 URL 或 code", "info"); } catch (error) { setStatus(error.message, "error"); } }
  async function exchangeOauth() { const raw = document.getElementById("agy-oauth-code")?.value.trim() || ""; if (!oauthSession || !raw) { setStatus("请先启动 OAuth 并粘贴回调 URL 或 code", "error"); return; } try { let code = raw; let state = oauthSession.state; try { const parsed = new URL(raw); code = parsed.searchParams.get("code") || raw; state = parsed.searchParams.get("state") || state; } catch (_) {} await request("/api/agy/oauth/exchange", { method: "POST", body: JSON.stringify({ session_id: oauthSession.session_id, state, code }) }); setStatus("AGY OAuth 登录成功，账号已保存", "success"); oauthSession = null; document.getElementById("agy-oauth-panel").hidden = true; document.getElementById("agy-oauth-open").hidden = true; document.getElementById("agy-oauth-code").value = ""; await load(); } catch (error) { setStatus(error.message, "error"); } }
  function queryQuotaCells(id) {
    return {
      quota: list?.querySelector(`.agy-quota-cell[data-quota-id="${CSS.escape(id)}"]`),
      reset: list?.querySelector(`.agy-reset-cell[data-quota-id="${CSS.escape(id)}"]`),
      countdownWeekly: list?.querySelector(`.agy-countdown-weekly-cell[data-quota-id="${CSS.escape(id)}"]`),
      countdown5h: list?.querySelector(`.agy-countdown-5h-cell[data-quota-id="${CSS.escape(id)}"]`),
      quotaAt: list?.querySelector(`.agy-quota-at-cell[data-quota-id="${CSS.escape(id)}"]`),
    };
  }
  async function action(id, type) {
    if (type === "test") {
      if (agyTestingIds.has(id)) return;
      agyTestingIds.add(id);
    } else if (type === "apply") {
      if (agyApplyingIds.has(id) || serverApplyingId === id) return;
      agyApplyingIds.add(id);
      if (!agyQuotaAllBusy) {
        setStatus("正在切换 AGY 账号…", "info");
      }
      paintAgyRows(lastAgyItems);
    }
    let succeeded = false;
    try {
      const res = await request(`/api/agy/presets/${encodeURIComponent(id)}/${type}`, {
        method: type === "test" ? "POST" : "PUT",
        ...(type === "apply" ? { keepalive: true } : {}),
      });
      if (res && res.ok === false) {
        throw new Error(res.error || "操作失败");
      }
      succeeded = true;
      agyRuntimeErrors.delete(id);
      if (type === "apply") {
        agyApplyingIds.delete(id);
        if (serverApplyingId === id) serverApplyingId = null;
      }
      if (!agyQuotaAllBusy) {
        setStatus(type === "apply" ? "已切换。新启动的 agy 将使用该账号，现有会话不变。" : "结构测试通过", "success");
      }
      await load();
    } catch (error) {
      agyRuntimeErrors.set(id, `${type === "apply" ? "切换" : "测试"}失败：${error.message}`);
      const row = list?.querySelector(`tr[data-agy-id="${CSS.escape(id)}"]`);
      if (row) row.classList.add("error-row");
      const entry = lastAgyItems.find((item) => item?.id === id);
      setAgyStatusCellState(id, Boolean(entry?.valid ?? true), agyRuntimeErrors.get(id));
      if (!agyQuotaAllBusy) {
        setStatus(error.message, "error");
      }
    } finally {
      if (type === "test") {
        agyTestingIds.delete(id);
      }
      if (type === "apply") {
        agyApplyingIds.delete(id);
        if (serverApplyingId === id) serverApplyingId = null;
        if (!succeeded) paintAgyRows(lastAgyItems);
      }
    }
  }
  async function quota(id) {
    if (agyQuotingIds.has(id)) {
      return { ok: true, skipped: true, reason: "in_flight" };
    }
    const prevEntry = lastAgyItems.find((entry) => entry?.id === id) || null;
    clearAgyQuotaDelta(id);
    agyQuotingIds.add(id);
    const initialCells = queryQuotaCells(id);
    const { quotaAt: initialQuotaAt, ...initialQuotaCells } = initialCells;
    Object.values(initialQuotaCells).forEach((cell) => { if (cell) { cell.textContent = "查询中…"; cell.dataset.tone = "info"; } });
    if (initialQuotaAt) initialQuotaAt.textContent = "查询中…";
    try {
      if (!agyQuotaAllBusy) {
        setStatus("正在查询 AGY 剩余额度…", "info");
      }
      const result = await request(`/api/agy/presets/${encodeURIComponent(id)}/quota`, { keepalive: true });
      if (!result.ok) {
        const detail = typeof result.error === "string" ? result.error : result.error?.message || JSON.stringify(result.error || "查询失败");
        throw new Error(detail);
      }
      clearAgyQuotaError(id);
      agyRuntimeErrors.delete(id);
      agyQuotingIds.delete(id);
      serverQuotingIds.delete(id);
      const cachedAtSec = Number(result.updatedAt) || Math.floor(Date.now() / 1000);
      const nextQuotaCache = { ok: true, quotaSummary: result.quotaSummary, models: result.models };
      recordAgyQuotaDelta(id, prevEntry?.quota_cache, nextQuotaCache);
      lastAgyItems = lastAgyItems.map((entry) => (
        entry?.id === id
          ? {
            ...entry,
            quota_cache: nextQuotaCache,
            quota_cached_at: cachedAtSec,
          }
          : entry
      ));
      if (agySortState.key) paintAgyRows(lastAgyItems);
      const planBadgeSlot = list?.querySelector(`.agy-plan-badge-slot[data-plan-id="${CSS.escape(id)}"]`);
      if (planBadgeSlot) planBadgeSlot.innerHTML = formatAgyPlanBadge(nextQuotaCache) || "-";
      const cells = queryQuotaCells(id);
      setAgyStatusCellState(id, Boolean(prevEntry?.valid ?? true), "");
      list?.querySelector(`tr[data-agy-id="${CSS.escape(id)}"]`)?.classList.remove("error-row");
      const quotaHtml = formatQuotaCell(result.quotaSummary, result.models, getActiveAgyQuotaDeltas(id));
      const resetHtml = formatResetTimeCell(result.quotaSummary, result.models);
      const countdownWeeklyHtml = formatCountdownCell(result.quotaSummary, result.models, "weekly");
      const countdown5hHtml = formatCountdownCell(result.quotaSummary, result.models, "5h");
      const nowTitle = `缓存时间：${formatNumericDate(new Date())}`;
      if (cells.quota) {
        cells.quota.innerHTML = quotaHtml || "-";
        cells.quota.dataset.tone = quotaHtml ? "success" : "info";
        cells.quota.title = nowTitle;
      }
      if (cells.reset) {
        cells.reset.innerHTML = resetHtml || "-";
        cells.reset.dataset.tone = resetHtml ? "success" : "info";
        cells.reset.title = nowTitle;
      }
      if (cells.countdownWeekly) {
        cells.countdownWeekly.innerHTML = countdownWeeklyHtml || "-";
        cells.countdownWeekly.dataset.tone = countdownWeeklyHtml ? "success" : "info";
        cells.countdownWeekly.title = nowTitle;
      }
      if (cells.countdown5h) {
        cells.countdown5h.innerHTML = countdown5hHtml || "-";
        cells.countdown5h.dataset.tone = countdown5hHtml ? "success" : "info";
        cells.countdown5h.title = nowTitle;
      }
      if (cells.quotaAt) {
        cells.quotaAt.textContent = typeof window.formatAccountRefreshedTime === "function"
          ? window.formatAccountRefreshedTime(Date.now())
          : formatNumericDate(new Date());
        delete cells.quotaAt.dataset?.tone;
        cells.quotaAt.removeAttribute?.("data-tone");
        cells.quotaAt.removeAttribute?.("title");
      }
      if (!agyQuotaAllBusy) {
        setStatus(quotaHtml ? "AGY 剩余额度已更新" : "接口已返回配额数据，但没有可展示的配额分组。", quotaHtml ? "success" : "info");
        if (result?.weeklyActivation) {
          notifyAgyWeeklyActivations(result.weeklyActivation);
        }
      }
      return { ok: true, result };
    } catch (error) {
      clearAgyQuotaDelta(id);
      const errMsg = error?.message || String(error || "查询失败");
      const failedAt = Date.now();
      const failedAtSec = Math.floor(failedAt / 1000);
      const msg = `配额查询失败：${errMsg}`;
      setAgyQuotaError(id, errMsg, failedAt);
      agyRuntimeErrors.set(id, msg);
      lastAgyItems = lastAgyItems.map((entry) => (
        entry?.id === id
          ? {
            ...entry,
            quota_cache: { ok: false, updatedAt: failedAtSec, error: errMsg },
            quota_cached_at: failedAtSec,
          }
          : entry
      ));
      const planBadgeSlot = list?.querySelector(`.agy-plan-badge-slot[data-plan-id="${CSS.escape(id)}"]`);
      if (planBadgeSlot) planBadgeSlot.innerHTML = "-";
      const cells = queryQuotaCells(id);
      const row = list?.querySelector(`tr[data-agy-id="${CSS.escape(id)}"]`);
      if (row) row.classList.add("error-row");
      setAgyStatusCellState(id, Boolean(prevEntry?.valid ?? true), msg);
      if (cells.quota) {
        cells.quota.innerHTML = `<div class="agy-quota-lines agy-quota-error" title="${esc(errMsg)}">${esc(errMsg)}</div>`;
        cells.quota.dataset.tone = "error";
        cells.quota.title = errMsg;
      }
      [cells.reset, cells.countdownWeekly, cells.countdown5h].forEach((cell) => {
        if (cell) {
          cell.textContent = "-";
          cell.dataset.tone = "error";
          cell.title = errMsg;
        }
      });
      if (cells.quotaAt) {
        cells.quotaAt.textContent = formatAgyQuotaErrorAt(failedAt);
        cells.quotaAt.dataset.tone = "error";
        cells.quotaAt.title = `刷新失败：${errMsg}`;
      }
      if (!agyQuotaAllBusy) {
        setStatus(errMsg, "error");
      }
      return { ok: false, error: errMsg };
    } finally {
      agyQuotingIds.delete(id);
      serverQuotingIds.delete(id);
    }
  }
  list?.addEventListener("click", async (event) => {
    const nameCell = event.target.closest(".agy-name-clickable");
    if (nameCell) {
      const selection = window.getSelection();
      const userSelectedText = !!selection
        && !selection.isCollapsed
        && nameCell.contains(selection.anchorNode)
        && nameCell.contains(selection.focusNode);
      if (userSelectedText || event.detail > 1) return;
      const email = nameCell.dataset.copyEmail;
      if (!email) {
        setStatus("该账号未解析到有效邮箱", "info");
        return;
      }
      const ok = await copyText(email);
      if (ok) {
        setStatus(`已复制邮箱: ${email}`, "success");
      } else {
        setStatus("复制邮箱失败，请手动复制", "error");
      }
      return;
    }
    const button = event.target.closest("button[data-id]");
    if (!button || button.disabled) return;
    const id = button.dataset.id;
    if (button.classList.contains("agy-quota")) await quota(id);
    else if (button.classList.contains("agy-delete")) {
      if (!window.confirm("删除这个 AGY 预设？")) return;
      try {
        await request(`/api/agy/presets/${encodeURIComponent(id)}`, { method: "DELETE" });
        setStatus("预设已删除", "success");
        await load();
      } catch (error) { setStatus(error.message, "error"); }
    } else if (button.classList.contains("agy-test")) await action(id, "test");
    else if (button.classList.contains("agy-apply")) await action(id, "apply");
  });
  const importStatus = document.getElementById("agy-import-dialog-status");
  const setImportStatus = (message, tone = "muted") => {
    if (!importStatus) return;
    importStatus.textContent = message;
    importStatus.dataset.tone = tone;
    importStatus.hidden = !message;
  };
  const extractBalancedJson = (text, start) => {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < text.length; i += 1) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (!depth) return text.slice(start, i + 1);
      }
    }
    return null;
  };
  const isCredentialObject = (obj) => Boolean(
    obj &&
    typeof obj === "object" &&
    !Array.isArray(obj) &&
    (
      obj.refresh_token ||
      obj.refreshToken ||
      (obj.token && typeof obj.token === "object" && (obj.token.refresh_token || obj.token.refreshToken)) ||
      (obj.format === "webclx-native-login" &&
        obj.files?.[".gemini/antigravity-cli/antigravity-oauth-token"])
    ),
  );
  const extractCredentialItemsFromJson = (parsed) => {
    if (isCredentialObject(parsed)) return [parsed];
    for (const key of ["accounts", "items", "data"]) {
      const list = parsed?.[key];
      if (!Array.isArray(list)) continue;
      const valid = list.filter(isCredentialObject);
      if (valid.length) return valid;
    }
    return null;
  };
  const scanMixedAccountText = (text) => {
    const events = [];
    const occupiedSpans = [];
    const urlSpans = [];
    const emailSpans = [];
    const overlapsAny = (start, end, spans) =>
      spans.some(([s, e]) => start < e && end > s);

    for (let i = text.indexOf("{"); i >= 0; ) {
      const blob = extractBalancedJson(text, i);
      if (!blob) { i = text.indexOf("{", i + 1); continue; }
      let consumedEnd = i + 1;
      try {
        const parsed = JSON.parse(blob);
        const extracted = extractCredentialItemsFromJson(parsed);
        if (extracted && extracted.length) {
          for (const entry of extracted) {
            events.push({ at: i, type: "json", value: entry });
          }
          occupiedSpans.push([i, i + blob.length]);
          consumedEnd = i + blob.length;
        }
      } catch (_) {}
      i = text.indexOf("{", consumedEnd);
    }

    for (const match of text.matchAll(/https?:\/\/\S+/g)) {
      const start = match.index;
      const end = start + match[0].length;
      if (!overlapsAny(start, end, occupiedSpans)) {
        urlSpans.push([start, end]);
      }
    }

    const keyedTokenPattern = /["']?(?:refresh_token|refreshToken)["']?\s*[:=]\s*["']?((?:(?!----)[^\s"',;|{}]){16,})["']?/g;
    for (const match of text.matchAll(keyedTokenPattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlapsAny(start, end, occupiedSpans)) continue;
      events.push({ at: start, type: "token", value: match[1] });
      occupiedSpans.push([start, end]);
    }

    const bareTokenPattern = /(?<![A-Za-z0-9_/.])1\/\/(?:(?!----)[A-Za-z0-9_-]){13,}/g;
    for (const match of text.matchAll(bareTokenPattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlapsAny(start, end, occupiedSpans)) continue;
      events.push({ at: start, type: "token", value: match[0] });
      occupiedSpans.push([start, end]);
    }

    const emailPattern = /([A-Za-z0-9](?:(?!----)[A-Za-z0-9._%+-])*@[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?![A-Za-z0-9_])/g;
    for (const match of text.matchAll(emailPattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlapsAny(start, end, occupiedSpans) || overlapsAny(start, end, urlSpans)) continue;
      events.push({ at: start, type: "email", value: match[1] });
      emailSpans.push([start, end]);
    }

    const twoFaPattern = /(?<![A-Za-z0-9_=/])(?:([A-Z2-7]{4}(?: [A-Z2-7]{4}){3,15}|[a-z2-7]{4}(?: [a-z2-7]{4}){3,15})|([A-Z2-7]{16,64}={0,6}|[a-z2-7]{16,64}={0,6}))(?![A-Za-z0-9_])/g;
    for (const match of text.matchAll(twoFaPattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (
        overlapsAny(start, end, occupiedSpans) ||
        overlapsAny(start, end, urlSpans) ||
        overlapsAny(start, end, emailSpans)
      ) {
        continue;
      }
      const raw = match[0];
      if (!/[A-Za-z]/.test(raw)) continue;
      events.push({ at: start, type: "twofa", value: raw.replace(/\s+/g, "").toUpperCase() });
    }

    events.sort((a, b) => a.at - b.at);
    const items = [];
    let pendingEmails = [];
    let pendingTwoFa = null;
    for (const event of events) {
      if (event.type === "email") { pendingEmails.push(event.value); continue; }
      if (event.type === "twofa") { pendingTwoFa = event.value; continue; }
      const item = event.type === "json" ? { ...event.value } : { refresh_token: event.value };
      if (typeof item.email !== "string" || !item.email.includes("@")) {
        const bestEmail = pendingEmails.find((e) => e.toLowerCase().endsWith("@gmail.com")) || pendingEmails[0];
        if (bestEmail) item.email = bestEmail;
      }
      if (pendingTwoFa && (typeof item.note !== "string" || !item.note.trim())) {
        item.note = pendingTwoFa;
      }
      pendingEmails = [];
      pendingTwoFa = null;
      items.push(item);
    }
    return items;
  };
  const parseImportText = (raw) => {
    const text = String(raw || "").replace(/^\uFEFF/, "").trim();
    if (!text) throw new Error("请先提供账号 JSON");
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = null; }
    if (typeof parsed === "string") {
      try { parsed = JSON.parse(parsed); } catch { parsed = null; }
    }
    if (parsed) {
      let items = null;
      if (Array.isArray(parsed)) items = parsed;
      else if (
        parsed &&
        typeof parsed === "object" &&
        (parsed.email ||
          parsed.id_token_email ||
          parsed.refresh_token ||
          parsed.refreshToken ||
          (parsed.token &&
            typeof parsed.token === "object" &&
            (parsed.token.refresh_token || parsed.token.refreshToken)) ||
          (parsed.format === "webclx-native-login" &&
            parsed.files?.[".gemini/antigravity-cli/antigravity-oauth-token"]))
      ) {
        items = [parsed];
      }
      else if (parsed && Array.isArray(parsed.accounts)) items = parsed.accounts;
      else if (parsed && Array.isArray(parsed.items)) items = parsed.items;
      if (Array.isArray(items) && items.length) return items;
    }
    const items = scanMixedAccountText(text);
    if (items.length) return items;
    throw new Error("未识别到有效的账号 JSON 或 refresh_token（支持 JSON、email----密码----2FA----1//... 及裸 refresh_token）");
  };
  const formatRecentAgo = (secs) => {
    const value = Math.max(0, Number(secs || 0));
    if (value < 60) return `${Math.round(value)} 秒前`;
    return `${Math.max(1, Math.round(value / 60))} 分钟前`;
  };
  const formatImportResultMessage = (result, prefix = "") => {
    const imported = Number(result.imported || 0);
    const updated = Number(result.updated || 0);
    const skipped = Number(result.skipped || 0);
    const errors = Array.isArray(result.errors) ? result.errors.filter(Boolean) : [];
    let message = `${prefix}已导入 ${imported} 个新账号，更新 ${updated} 个账号。`;
    if (skipped) message += `跳过 ${skipped} 个。`;
    if (errors.length) message += errors.join("；");
    return { message, skipped };
  };
  async function importWorkspaceJsonFile(fileName) {
    try {
      setStatus(`正在从 ${fileName} 导入 AGY 账号…`, "info");
      setImportStatus(`正在从 ${fileName} 导入…`, "info");
      const result = await request("/api/agy/presets/import-workspace-file", {
        method: "POST",
        body: JSON.stringify({ name: fileName }),
      });
      const { message, skipped } = formatImportResultMessage(result, `已从 ${fileName} 处理：`);
      setStatus(message, skipped ? "info" : "success");
      setImportStatus(message, skipped ? "info" : "success");
      await load();
      if (!skipped) closeImportDialog();
    } catch (error) {
      setStatus(error.message, "error");
      setImportStatus(error.message, "error");
    }
  }
  const renderRecentImportFiles = (workspaceRoot, files) => {
    const container = document.getElementById("agy-import-recent-files");
    if (!container) return;
    container.textContent = "";
    if (!Array.isArray(files) || !files.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const title = document.createElement("div");
    title.textContent = `在全局工作目录 (${workspaceRoot || "当前工作目录"}) 检测到近 10 分钟内修改的 AGY JSON 文件：`;
    container.appendChild(title);
    for (const file of files) {
      const row = document.createElement("div");
      row.style.display = "flex";
      row.style.alignItems = "center";
      row.style.justifyContent = "space-between";
      row.style.gap = "8px";
      row.style.marginTop = "6px";
      const info = document.createElement("span");
      const emails = Array.isArray(file.emails) && file.emails.length ? `（${file.emails.join("、")}）` : "";
      info.textContent = `${file.name} · ${formatRecentAgo(file.modified_ago_secs)} · ${file.account_count || 1} 个账号${emails}`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "button secondary";
      btn.textContent = "直接导入";
      btn.addEventListener("click", () => importWorkspaceJsonFile(file.name));
      row.appendChild(info);
      row.appendChild(btn);
      container.appendChild(row);
    }
  };
  const showImportDialog = () => {
    const dialog = document.getElementById("agy-import-dialog");
    if (!dialog) return;
    if (typeof dialog.showModal === "function") {
      if (!dialog.open) dialog.showModal();
    } else dialog.setAttribute("open", "");
    document.getElementById("agy-import-text")?.focus();
  };
  const openImportDialog = async () => {
    setImportStatus("");
    renderRecentImportFiles("", []);
    let recentFiles = [];
    let workspaceRoot = "";
    try {
      const data = await request("/api/agy/presets/recent-import-files");
      recentFiles = Array.isArray(data?.files) ? data.files : [];
      workspaceRoot = String(data?.workspace_root || "");
    } catch (_) {
      recentFiles = [];
    }
    if (recentFiles.length) {
      const latest = recentFiles[0];
      const emails = Array.isArray(latest.emails) && latest.emails.length
        ? `\n账号：${latest.emails.join("、")}`
        : "";
      const extra = recentFiles.length > 1
        ? `\n（另有 ${recentFiles.length - 1} 个近 10 分钟修改的 JSON 文件可在弹窗中选择）`
        : "";
      const promptText = `在全局工作目录「${workspaceRoot || "当前工作目录"}」发现最近 10 分钟内新修改的 AGY 账号文件：\n\n${latest.name}（${formatRecentAgo(latest.modified_ago_secs)}，${latest.account_count || 1} 个账号）${emails}${extra}\n\n是否直接导入该文件？`;
      if (window.confirm(promptText)) {
        await importWorkspaceJsonFile(latest.name);
        return;
      }
      showImportDialog();
      renderRecentImportFiles(workspaceRoot, recentFiles);
      return;
    }
    showImportDialog();
  };
  const closeImportDialog = () => {
    const dialog = document.getElementById("agy-import-dialog");
    if (!dialog) return;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.removeAttribute("open");
  };
  async function readImportFile(file) {
    if (!file) return;
    const text = await file.text();
    const area = document.getElementById("agy-import-text");
    if (area) area.value = text;
    setImportStatus(`已读取 ${file.name || "文件"}，确认后导入`, "info");
  }
  async function readImportClipboard() {
    try {
      const text = await navigator.clipboard?.readText?.();
      if (!text || !text.trim()) {
        setImportStatus("剪贴板是空的，请粘贴到文本框", "error");
        return;
      }
      const area = document.getElementById("agy-import-text");
      if (area) area.value = text;
      setImportStatus("已从剪贴板读入，确认后导入", "info");
    } catch {
      setImportStatus("无法读取剪贴板，请直接粘贴到文本框", "error");
    }
  }
  async function importRefreshAccounts() {
    const area = document.getElementById("agy-import-text");
    let items;
    try { items = parseImportText(area?.value || ""); }
    catch (error) { setImportStatus(error.message, "error"); return; }
    if (!window.confirm(`确定导入 ${items.length} 个 AGY 账号吗？相同邮箱会更新已有 refresh token。`)) return;
    try {
      const hasMissingEmail = items.some((item) => !item || typeof item.email !== "string" || !item.email.includes("@"));
      setImportStatus(hasMissingEmail ? "正在导入（无邮箱项将通过 OAuth 自动解析邮箱）…" : "正在导入…", "info");
      const result = await request("/api/agy/presets/import", { method: "POST", body: JSON.stringify(items) });
      const { message, skipped } = formatImportResultMessage(result);
      setStatus(message, skipped ? "info" : "success");
      setImportStatus(message, skipped ? "info" : "success");
      if (!skipped && area) area.value = "";
      await load();
      if (!skipped) closeImportDialog();
    } catch (error) { setImportStatus(error.message, "error"); }
  }
  const exportFileName = () => {
    const now = new Date();
    const pad = (value) => String(value).padStart(2, "0");
    return `antigravity_accounts_${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`;
  };
  const loadExportAccounts = async () => {
    if (!window.confirm("确定导出全部 AGY 账号吗？导出内容包含 refresh token。")) return null;
    setStatus("正在准备导出…", "info");
    const result = await request("/api/agy/presets/export", { method: "POST", body: "{}" });
    const accounts = Array.isArray(result.accounts) ? result.accounts : [];
    if (!accounts.length) throw new Error("没有可导出的账号");
    return {
      accounts,
      skipped: Number(result.skipped || 0),
      text: `${JSON.stringify(accounts, null, 2)}\n`,
    };
  };
  const skippedNote = (skipped) => skipped ? `另有 ${skipped} 个账号没有可导出的 refresh token。` : "";
  const downloadExport = (text, fileName) => {
    const blob = new Blob([text], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };
  async function exportAccountsFile() {
    try {
      const payload = await loadExportAccounts();
      if (!payload) return;
      const fileName = exportFileName();
      downloadExport(payload.text, fileName);
      setStatus(`已导出 ${payload.accounts.length} 个账号到 ${fileName}。${skippedNote(payload.skipped)}`, "success");
    } catch (error) { setStatus(error.message, "error"); }
  }
  async function exportAccountsClipboard() {
    try {
      const payload = await loadExportAccounts();
      if (!payload) return;
      const copied = await copyText(payload.text);
      if (!copied) {
        downloadExport(payload.text, exportFileName());
        setStatus("复制到剪贴板失败，已改为下载 JSON 文件。", "error");
        return;
      }
      setStatus(`已复制 ${payload.accounts.length} 个账号到剪贴板。${skippedNote(payload.skipped)}`, "success");
    } catch (error) { setStatus(error.message, "error"); }
  }
  document.getElementById("agy-export-file")?.addEventListener("click", exportAccountsFile);
  document.getElementById("agy-export-clipboard")?.addEventListener("click", exportAccountsClipboard);
  document.getElementById("agy-import-open")?.addEventListener("click", openImportDialog);
  document.getElementById("agy-import-cancel")?.addEventListener("click", closeImportDialog);
  document.getElementById("agy-import-clipboard")?.addEventListener("click", readImportClipboard);
  document.getElementById("agy-import-file-button")?.addEventListener("click", () => {
    document.getElementById("agy-import-file")?.click();
  });
  document.getElementById("agy-import-file")?.addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    try { await readImportFile(file); } catch (error) { setImportStatus(error.message || "读取文件失败", "error"); }
  });
  document.getElementById("agy-import-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    importRefreshAccounts();
  });
  document.getElementById("agy-save")?.addEventListener("click", savePreset);
  document.getElementById("agy-import-current")?.addEventListener("click", importCurrent);
  document.getElementById("agy-oauth-start")?.addEventListener("click", startOauth);
  document.getElementById("agy-oauth-exchange")?.addEventListener("click", exchangeOauth);
  document.getElementById("agy-clear")?.addEventListener("click", () => { name.value = ""; input.value = ""; setStatus(""); });
  document.getElementById("agy-refresh")?.addEventListener("click", load);
  const agyQuotaAllBtn = document.getElementById("agy-quota-all");
  const agyQuotaAllDefaultText = agyQuotaAllBtn?.textContent || "刷新全部额度";
  // 快速刷新只处理「套餐」列已识别为付费 / 免费 Pro 的账号，与刷新全部额度共用同一后台批量任务。
  const agyQuickQuotaBtns = {
    paid: document.getElementById("agy-quota-paid"),
    free: document.getElementById("agy-quota-free"),
  };
  const agyQuickQuotaDefaultText = {
    paid: agyQuickQuotaBtns.paid?.textContent || "快速刷新付费 Pro",
    free: agyQuickQuotaBtns.free?.textContent || "快速刷新免费 Pro",
  };
  // running 以 " AGY 账号" 开头的空格用于复用「正在刷新 AGY 账号额度」原文案。
  const AGY_QUOTA_SCOPE_TEXT = Object.freeze({
    all: { start: "正在刷新所有 AGY 账号额度…", running: " AGY 账号", finished: "所有 AGY 账号额度已刷新完成", plan: "" },
    paid: { start: "正在快速刷新付费 Pro 账号额度…", running: "付费 Pro 账号", finished: "付费 Pro 账号额度已刷新完成", plan: "付费 Pro" },
    free: { start: "正在快速刷新免费 Pro 账号额度…", running: "免费 Pro 账号", finished: "免费 Pro 账号额度已刷新完成", plan: "免费 Pro" },
  });
  let agyQuotaAllBusy = false;
  let activeQuotaScope = "all";
  const isAgyViewVisible = () => {
    const view = document.getElementById("agy-view");
    const docHidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (docHidden) return false;
    if (view && view.hidden) return false;
    const apiView = document.getElementById("api-view");
    if (apiView && apiView.hidden) return false;
    return true;
  };
  const stopTaskPollTimer = () => {
    if (taskPollTimer && typeof clearTimeout === "function") {
      clearTimeout(taskPollTimer);
    }
    taskPollTimer = null;
  };
  const scheduleTaskPoll = () => {
    if (taskPollTimer || typeof setTimeout !== "function") return;
    if (!isAgyViewVisible()) return;
    taskPollTimer = setTimeout(async () => {
      taskPollTimer = null;
      await syncTaskStatus({ fromPoll: true });
    }, 1200);
  };
  // 三个批量刷新按钮互斥：任务进行中一起禁用，只有发起任务的那个按钮显示「刷新中…」。
  const applyQuotaAllButtonState = (running) => {
    const runningScope = running ? (agyQuotaAllBusy ? activeQuotaScope : "all") : null;
    if (agyQuotaAllBtn) {
      if (runningScope) {
        agyQuotaAllBtn.disabled = true;
        agyQuotaAllBtn.textContent = runningScope === "all" ? "刷新中…" : agyQuotaAllDefaultText;
      } else if (!agyQuotaAllBusy) {
        agyQuotaAllBtn.disabled = false;
        agyQuotaAllBtn.textContent = agyQuotaAllDefaultText;
      }
    }
    for (const quickScope of ["paid", "free"]) {
      const btn = agyQuickQuotaBtns[quickScope];
      if (!btn) continue;
      if (runningScope) {
        btn.disabled = true;
        btn.textContent = quickScope === runningScope ? "刷新中…" : agyQuickQuotaDefaultText[quickScope];
      } else if (!agyQuotaAllBusy) {
        btn.disabled = false;
        btn.textContent = agyQuickQuotaDefaultText[quickScope];
      }
    }
  };
  const formatAgyWeeklyActivateTime = (fireAtMillis) => {
    const ms = Number(fireAtMillis);
    if (!Number.isFinite(ms) || ms <= 0) return "-";
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return "-";
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  };
  const notifyAgyWeeklyActivations = (input) => {
    const rawList = Array.isArray(input) ? input : input ? [input] : [];
    const list = rawList.filter((item) => item && item.enabled !== false && Number(item.fire_at_millis) > 0);
    if (!list.length || typeof window === "undefined" || typeof window.showToast !== "function") {
      return;
    }
    let message = "";
    let tone = "info";
    let duration = 5000;
    if (list.length === 1) {
      const item = list[0];
      const label = item.account_name || item.account_id || "AGY 账号";
      const timeStr = formatAgyWeeklyActivateTime(item.fire_at_millis);
      if (item.action === "created" || item.action === "updated") {
        message = `已自动排程 AGY 周限恢复激活：${label}（${timeStr}）`;
        tone = "ok";
        duration = 6000;
      } else {
        message = `AGY 周限恢复定时激活已就绪：${label}（${timeStr}）`;
        tone = "info";
        duration = 5000;
      }
    } else {
      const changedCount = list.filter((it) => it.action === "created" || it.action === "updated").length;
      const preview = list
        .slice(0, 2)
        .map((it) => `${it.account_name || it.account_id || "AGY 账号"}（${formatAgyWeeklyActivateTime(it.fire_at_millis)}）`)
        .join("、")
        + (list.length > 2 ? ` 等 ${list.length} 个` : "");
      if (changedCount > 0) {
        message = `已为 ${list.length} 个 AGY 账号配置周限恢复定时激活（新增/更新 ${changedCount} 个）：${preview}`;
        tone = "ok";
        duration = 7000;
      } else {
        message = `${list.length} 个 AGY 账号已有周限恢复定时激活：${preview}`;
        tone = "info";
        duration = 6000;
      }
    }
    window.showToast(message, tone, duration, { source: "agy-weekly-activate" });
  };
  const reportQuotaBatchFinished = (scope, task) => {
    const succeeded = Number(task?.succeeded || 0);
    const failed = Number(task?.failed || 0);
    const skippedInFlight = Number(task?.skipped_in_flight || 0);
    const errors = Array.isArray(task?.errors) ? task.errors : [];
    const detailText = errors.length ? `（${errors.slice(0, 2).join("；")}）` : "";
    const skippedText = skippedInFlight ? `，跳过正在刷新 ${skippedInFlight} 个` : "";
    setStatus(
      `${AGY_QUOTA_SCOPE_TEXT[scope].finished}：成功 ${succeeded} 个${failed ? `，失败 ${failed} 个${detailText}` : ""}${skippedText}`,
      failed ? "warn" : "success",
    );
    if (Array.isArray(task?.weekly_activations) && task.weekly_activations.length) {
      notifyAgyWeeklyActivations(task.weekly_activations);
    }
  };
  async function syncTaskStatus({ fromPoll = false, skipPollSchedule = false } = {}) {
    let taskState;
    try {
      taskState = window.WebClxAgyTaskStatus
        ? await window.WebClxAgyTaskStatus.fetch({
            fetcher: () => request("/api/agy/tasks/status"),
            force: !fromPoll,
            ttlMs: 1000,
            skipWhenHidden: fromPoll,
          })
        : await request("/api/agy/tasks/status");
    } catch {
      return null;
    }
    if (!taskState || taskState.ok !== true) {
      return null;
    }

    const prevApplyingId = serverApplyingId;
    const prevQuotingIds = new Set(serverQuotingIds);
    const prevQuotaAllRunning = Boolean(serverQuotaAll?.running);

    serverApplyingId = typeof taskState.applying_id === "string" && taskState.applying_id
      ? taskState.applying_id
      : null;
    serverQuotingIds.clear();
    if (Array.isArray(taskState.quoting_ids)) {
      for (const id of taskState.quoting_ids) {
        if (typeof id === "string" && id) serverQuotingIds.add(id);
      }
    }
    serverQuotaAll = taskState.quota_all && typeof taskState.quota_all === "object"
      ? taskState.quota_all
      : null;

    let quotaErrorsChanged = false;
    if (taskState.quota_errors && typeof taskState.quota_errors === "object") {
      const byId = new Map((Array.isArray(lastAgyItems) ? lastAgyItems : []).map((item) => [item?.id, item]));
      for (const [id, errEntry] of Object.entries(taskState.quota_errors)) {
        if (!id || !errEntry?.message) continue;
        const item = byId.get(id);
        const cachedAtMs = Number(item?.quota_cached_at || 0) * 1000;
        const errAtMs = Number(errEntry.at_ms || 0);
        if (!item || item.quota_cache?.ok !== true || errAtMs >= cachedAtMs) {
          const prevErr = agyQuotaErrors.get(id);
          const nextAt = errAtMs || Date.now();
          if (!prevErr || prevErr.message !== String(errEntry.message).trim() || prevErr.at !== nextAt) {
            quotaErrorsChanged = true;
          }
          setAgyQuotaError(id, errEntry.message, nextAt);
        }
      }
    }

    const quotaAllRunning = Boolean(serverQuotaAll?.running);
    const anyRunning = Boolean(serverApplyingId || serverQuotingIds.size > 0 || quotaAllRunning);
    applyQuotaAllButtonState(quotaAllRunning || agyQuotaAllBusy);

    const finishedApply = taskState.last_apply;
    const applyFinishedAt = Number(finishedApply?.finished_at_ms || 0);
    const applyJustFinished = Boolean(
      finishedApply
      && applyFinishedAt > lastSeenApplyFinishedAt
      && (prevApplyingId || fromPoll)
      && !serverApplyingId
    );
    if (applyFinishedAt > lastSeenApplyFinishedAt) {
      lastSeenApplyFinishedAt = applyFinishedAt;
    }

    const quotaAllFinishedAt = Number(serverQuotaAll?.finished_at_ms || 0);
    const quotaAllJustFinished = Boolean(
      serverQuotaAll
      && !quotaAllRunning
      && quotaAllFinishedAt > lastSeenQuotaAllFinishedAt
      && (prevQuotaAllRunning || fromPoll)
    );
    if (!quotaAllRunning && quotaAllFinishedAt > lastSeenQuotaAllFinishedAt) {
      lastSeenQuotaAllFinishedAt = quotaAllFinishedAt;
    }

    const quotingChanged = prevQuotingIds.size !== serverQuotingIds.size
      || Array.from(prevQuotingIds).some((id) => !serverQuotingIds.has(id))
      || Array.from(serverQuotingIds).some((id) => !prevQuotingIds.has(id));
    const applyingChanged = prevApplyingId !== serverApplyingId;

    if (fromPoll && (applyJustFinished || quotaAllJustFinished || quotingChanged || applyingChanged)) {
      await load({ skipTaskSync: true });
    } else if (quotingChanged || applyingChanged || quotaErrorsChanged) {
      paintAgyRows(lastAgyItems);
    }

    if (quotaAllRunning) {
      const doneCount = Number(serverQuotaAll.completed || 0);
      const totalCount = Number(serverQuotaAll.total || 0);
      const nextIndex = Math.min(totalCount || 1, doneCount + 1);
      const label = serverQuotaAll.current_name || serverQuotaAll.current_id || "";
      const runningText = AGY_QUOTA_SCOPE_TEXT[agyQuotaAllBusy ? activeQuotaScope : "all"].running;
      setStatus(
        label
          ? `正在刷新${runningText}额度 (${nextIndex}/${totalCount})：${label}…`
          : `正在刷新${runningText}额度 (${doneCount}/${totalCount})…`,
        "info",
      );
    } else if (serverApplyingId) {
      const item = lastAgyItems.find((entry) => entry?.id === serverApplyingId);
      setStatus(`正在切换 AGY 账号：${item?.name || serverApplyingId}…`, "info");
    } else if (serverQuotingIds.size > 0 && !agyQuotaAllBusy) {
      setStatus("正在查询 AGY 剩余额度…", "info");
    } else if (quotaAllJustFinished && !agyQuotaAllBusy) {
      // 非本页发起的任务不携带刷新范围，按全部额度汇总。
      reportQuotaBatchFinished("all", serverQuotaAll);
    } else if (applyJustFinished && !agyApplyingIds.size) {
      if (finishedApply.ok) {
        setStatus("已切换。新启动的 agy 将使用该账号，现有会话不变。", "success");
      } else {
        setStatus(finishedApply.error || "切换失败", "error");
      }
    }

    if (anyRunning && !skipPollSchedule && !agyQuotaAllBusy) {
      scheduleTaskPoll();
    } else if (!anyRunning) {
      stopTaskPollTimer();
    }
    return taskState;
  }
  // scope：all 为全部已启用账号；paid / free 仅刷新「套餐」列已识别为对应 Pro 的账号。
  async function quotaAll(scope = "all") {
    const quotaScope = AGY_QUOTA_SCOPE_TEXT[scope] ? scope : "all";
    if (agyQuotaAllBusy || agyQuotaAllBtn?.disabled || agyQuickQuotaBtns[quotaScope]?.disabled) {
      return { total: 0, succeeded: 0, failed: 0, skippedInFlight: 0, errors: [], skipped: true };
    }
    const preInFlightIds = new Set([...agyQuotingIds, ...agyTestingIds, ...serverQuotingIds]);
    const scopeText = AGY_QUOTA_SCOPE_TEXT[quotaScope];
    agyQuotaAllBusy = true;
    activeQuotaScope = quotaScope;
    if (agyQuotaAllBtn) {
      agyQuotaAllBtn.disabled = true;
      agyQuotaAllBtn.textContent = quotaScope === "all" ? "刷新中…" : agyQuotaAllDefaultText;
    }
    for (const quickScope of ["paid", "free"]) {
      const btn = agyQuickQuotaBtns[quickScope];
      if (!btn) continue;
      btn.disabled = true;
      btn.textContent = quickScope === quotaScope ? "刷新中…" : agyQuickQuotaDefaultText[quickScope];
    }
    setStatus(scopeText.start, "info");
    try {
      const prevById = new Map((Array.isArray(lastAgyItems) ? lastAgyItems : []).map((entry) => [entry?.id, entry]));
      const allItems = await request("/api/agy/presets");
      lastAgyItems = (Array.isArray(allItems) ? allItems : []).map((item) => {
        const prev = prevById.get(item?.id);
        if (prev?.quota_cache && Number(prev.quota_cached_at || 0) > Number(item?.quota_cached_at || 0)) {
          return { ...item, quota_cache: prev.quota_cache, quota_cached_at: prev.quota_cached_at };
        }
        return item;
      });
      if (prevById.size > 0) {
        for (const nextItem of lastAgyItems) {
          const prev = prevById.get(nextItem?.id);
          if (!prev) continue;
          const cachedAtChanged = Number(nextItem?.quota_cached_at || 0) !== Number(prev?.quota_cached_at || 0);
          const deltas = computeAgyQuotaDeltas(prev?.quota_cache, nextItem?.quota_cache);
          if (deltas) setAgyQuotaDelta(nextItem.id, deltas);
          else if (cachedAtChanged) clearAgyQuotaDelta(nextItem.id);
        }
      }
      reconcileAgyQuotaErrors(lastAgyItems);
      reconcileAgyQuotaDeltas(lastAgyItems);
      const enabledItems = sortAgyItems(
        lastAgyItems.filter((item) => !item.disabled),
        agySortState.key,
        agySortState.direction,
      );
      const items = quotaScope === "all"
        ? enabledItems
        : enabledItems.filter((item) => getAgyPlanKind(item?.quota_cache) === quotaScope);
      if (!items.length) {
        setStatus(describeEmptyQuotaScope(quotaScope, enabledItems, lastAgyItems.length), "info");
        return { total: 0, succeeded: 0, failed: 0, skippedInFlight: 0, errors: [] };
      }
      let serverBatchRes = null;
      try {
        serverBatchRes = await request("/api/agy/presets/quota-all", {
          method: "POST",
          keepalive: true,
          body: JSON.stringify({ ids: items.map((item) => item.id) }),
        });
      } catch (_) {
        serverBatchRes = null;
      }
      if (serverBatchRes && serverBatchRes.ok === true && serverBatchRes.task) {
        let task = serverBatchRes.task;
        let lastCompleted = Number(task.completed || 0);
        if (serverBatchRes.already_running) {
          const synced = await syncTaskStatus({ fromPoll: false, skipPollSchedule: true });
          if (synced?.quota_all) task = synced.quota_all;
        }
        while (task?.running) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const synced = await syncTaskStatus({ fromPoll: false, skipPollSchedule: true });
          if (synced?.quota_all) {
            task = synced.quota_all;
          } else {
            break;
          }
          if (Number(task.completed || 0) !== lastCompleted) {
            lastCompleted = Number(task.completed || 0);
            if (isAgyViewVisible()) {
              await load({ skipTaskSync: true });
            }
          }
        }
        if (isAgyViewVisible()) {
          await load({ skipTaskSync: true });
        }
        if (Number(task?.finished_at_ms || 0) > lastSeenQuotaAllFinishedAt) {
          lastSeenQuotaAllFinishedAt = Number(task.finished_at_ms || 0);
        }
        const total = Number(task?.total ?? items.length);
        reportQuotaBatchFinished(quotaScope, task);
        return {
          total,
          succeeded: Number(task?.succeeded || 0),
          failed: Number(task?.failed || 0),
          skippedInFlight: Number(task?.skipped_in_flight || 0),
          errors: Array.isArray(task?.errors) ? task.errors : [],
        };
      }
      let succeeded = 0;
      let failed = 0;
      let skippedInFlight = 0;
      const errors = [];
      const weeklyActivations = [];
      const pacing = typeof window !== "undefined" ? 800 : 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (preInFlightIds.has(item.id) || agyQuotingIds.has(item.id) || agyTestingIds.has(item.id)) {
          skippedInFlight++;
          continue;
        }
        setStatus(`正在刷新${scopeText.running}额度 (${i + 1}/${items.length})：${item.name || item.id}…`, "info");
        try {
          const res = await quota(item.id);
          if (res?.skipped) {
            skippedInFlight++;
            continue;
          }
          if (res && res.ok === false) {
            failed++;
            errors.push(`${item.name || item.id}：${res.error || "查询失败"}`);
          } else {
            succeeded++;
            if (res?.result?.weeklyActivation?.enabled) {
              weeklyActivations.push(res.result.weeklyActivation);
            }
          }
        } catch (err) {
          failed++;
          errors.push(`${item.name || item.id}：${err?.message || "查询失败"}`);
        }
        if (i < items.length - 1 && pacing > 0 && typeof setTimeout === "function") {
          await new Promise((resolve) => setTimeout(resolve, pacing));
        }
      }
      reportQuotaBatchFinished(quotaScope, {
        succeeded,
        failed,
        skippedInFlight,
        errors,
        weekly_activations: weeklyActivations,
      });
      return { total: items.length, succeeded, failed, skippedInFlight, errors };
    } catch (error) {
      setStatus(error.message, "error");
      return { total: 0, succeeded: 0, failed: 1, skippedInFlight: 0, errors: [error?.message || "刷新失败"] };
    } finally {
      agyQuotaAllBusy = false;
      applyQuotaAllButtonState(Boolean(serverQuotaAll?.running));
    }
  }
  const describeEmptyQuotaScope = (scope, enabledItems, totalCount) => {
    if (!enabledItems.length) return totalCount ? "没有已启用的 AGY 预设" : "暂无 AGY 预设";
    const unknown = enabledItems.filter((item) => !getAgyPlanKind(item?.quota_cache)).length;
    const unknownText = unknown ? `；另有 ${unknown} 个账号尚未识别套餐，可先刷新全部额度` : "";
    return `没有套餐为${AGY_QUOTA_SCOPE_TEXT[scope].plan} 的账号${unknownText}`;
  };
  agyQuotaAllBtn?.addEventListener("click", () => {
    void quotaAll();
  });
  agyQuickQuotaBtns.paid?.addEventListener("click", () => {
    void quotaAll("paid");
  });
  agyQuickQuotaBtns.free?.addEventListener("click", () => {
    void quotaAll("free");
  });
  const agyTestAllBtn = document.getElementById("agy-test-all");
  agyTestAllBtn?.addEventListener("click", async () => {
    if (agyTestAllBtn.disabled) return;
    agyTestAllBtn.disabled = true;
    const oldText = agyTestAllBtn.textContent;
    agyTestAllBtn.textContent = "测试中…";
    setStatus("正在测试所有 AGY 账号…", "info");
    try {
      const allItems = await request("/api/agy/presets");
      const items = sortAgyItems(
        (Array.isArray(allItems) ? allItems : []).filter((item) => !item.disabled),
        agySortState.key,
        agySortState.direction,
      );
      if (!items.length) { setStatus(allItems.length ? "没有已启用的 AGY 预设" : "暂无 AGY 预设", "info"); return; }
      let succeeded = 0;
      let failed = 0;
      const pacing = typeof window !== "undefined" ? 800 : 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        setStatus(`正在测试 AGY 账号 (${i + 1}/${items.length})：${item.name || item.id}…`, "info");
        try {
          await action(item.id, "test");
          succeeded++;
        } catch (_) {
          failed++;
        }
        if (i < items.length - 1 && pacing > 0 && typeof setTimeout === "function") {
          await new Promise((resolve) => setTimeout(resolve, pacing));
        }
      }
      setStatus(`所有 AGY 账号测试完成：成功 ${succeeded} 个${failed ? `，失败 ${failed} 个` : ""}`, failed ? "warn" : "success");
    } catch (error) { setStatus(error.message, "error"); }
    finally {
      agyTestAllBtn.disabled = false;
      agyTestAllBtn.textContent = oldText;
    }
  });
  const viewEl = document.getElementById("agy-view");
  const toggleEmailBtn = document.getElementById("agy-toggle-email-col");
  const updateEmailColVisibility = (show) => {
    if (!toggleEmailBtn) return;
    if (viewEl) viewEl.classList.toggle("show-email-col", show);
    const tableWrap = document.getElementById("agy-table-wrap");
    if (tableWrap) tableWrap.classList.toggle("show-email-col", show);
    const apiView = document.getElementById("api-view");
    if (apiView) apiView.classList.toggle("show-email-col", show);
    toggleEmailBtn.textContent = show ? "隐藏邮箱" : "显示邮箱";
  };
  const storedShowEmail = localStorage.getItem("agy_show_email_col") === "true";
  updateEmailColVisibility(storedShowEmail);
  toggleEmailBtn?.addEventListener("click", () => {
    const nextShow = !viewEl?.classList.contains("show-email-col");
    localStorage.setItem("agy_show_email_col", String(nextShow));
    updateEmailColVisibility(nextShow);
  });

  async function detectCurrent() {
    setStatus("正在从本地 token 文件重新读取当前 AGY 账号…", "info");
    try {
      const res = await request("/api/agy/presets/detect-current", { method: "POST" });
      await load();
      if (res?.imported && (res?.email || res?.name || res?.id)) {
        setStatus(`已读取本机 AGY 登录并备份到账号列表：${res.name || res.email || res.id}（${res.email || res.id}）`, "success");
      } else if (res?.matched && res?.name) {
        setStatus(`已重新读取本地 AGY 当前生效账号：${res.name}（${res.email || res.id}）`, "success");
      } else if (res?.email) {
        setStatus(`已重新读取本地 AGY 当前生效凭据：${res.email}（未在 AGY 账号列表中）`, "info");
      } else {
        setStatus("已重新读取本地 AGY 配置：当前无有效 token 文件。", "muted");
      }
    } catch (error) {
      setStatus(`重新读取当前 AGY 账号失败：${error.message}`, "error");
    }
  }
  document.getElementById("agy-detect-current")?.addEventListener("click", detectCurrent);
  for (const key of ["weekly", "5h"]) {
    document.getElementById(`agy-sort-${key}`)?.addEventListener("click", () => {
      agySortState = {
        key,
        direction: agySortState.key === key && agySortState.direction === 1 ? -1 : 1,
      };
      updateAgySortHeaders();
      paintAgyRows(lastAgyItems);
    });
  }

  const optionsNote = document.getElementById("agy-options-note");
  const setOptionsNote = (message, tone = "muted") => {
    if (!optionsNote) return;
    optionsNote.textContent = message;
    optionsNote.dataset.tone = tone;
    optionsNote.hidden = !message;
  };
  async function refreshOptions() {
    const dangerousBox = document.getElementById("agy-option-dangerous");
    const autoEditsBox = document.getElementById("agy-option-auto-edits");
    if (!dangerousBox && !autoEditsBox) return;
    try {
      const res = await request("/api/agy/options");
      if (dangerousBox && typeof res.dangerous === "boolean") dangerousBox.checked = res.dangerous;
      if (autoEditsBox && typeof res.autoEdits === "boolean") autoEditsBox.checked = res.autoEdits;
      setOptionsNote("");
    } catch {
      // 读取失败时保留当前勾选状态。
    }
  }
  async function saveOptions() {
    const dangerousBox = document.getElementById("agy-option-dangerous");
    const autoEditsBox = document.getElementById("agy-option-auto-edits");
    if (!dangerousBox && !autoEditsBox) return;
    const dangerous = dangerousBox?.checked === true;
    const autoEdits = autoEditsBox?.checked === true;
    try {
      await request("/api/agy/options", {
        method: "PUT",
        body: JSON.stringify({ dangerous, auto_edits: autoEdits }),
      });
      const notes = [];
      notes.push(
        dangerous
          ? "危险也不问已开启：allow 追加 \"*\" 且 toolPermission=always-proceed"
          : "危险也不问已关闭：移除 \"*\" 和 toolPermission，其余 allow 保留",
      );
      notes.push(
        autoEdits
          ? "自动批准编辑已开启：executionMode=accept-edits"
          : "自动批准编辑已关闭：恢复默认逐个确认",
      );
      const text = notes.join("；");
      setOptionsNote(text, "ok");
      setStatus(text, "success");
    } catch (error) {
      const errText = error.message || "保存 AGY 选项失败。";
      setOptionsNote(errText, "error");
      setStatus(errText, "error");
      await refreshOptions();
    }
  }
  document.getElementById("agy-option-dangerous")?.addEventListener("change", saveOptions);
  document.getElementById("agy-option-auto-edits")?.addEventListener("change", saveOptions);
  document.addEventListener?.("visibilitychange", () => {
    if (isAgyViewVisible() && (serverApplyingId || serverQuotingIds.size > 0 || serverQuotaAll?.running)) {
      void syncTaskStatus();
    } else if (!isAgyViewVisible()) {
      stopTaskPollTimer();
    }
  });
  refreshOptions();

  window.agyManager = {
    QUOTA_DELTA_DISPLAY_MS: AGY_QUOTA_DELTA_DISPLAY_MS,
    load,
    quota,
    quotaAll,
    syncTaskStatus,
    isQuoting: (id) => agyQuotingIds.has(id) || serverQuotingIds.has(id),
    isApplying: (id) => agyApplyingIds.has(id) || serverApplyingId === id,
    isTesting: (id) => agyTestingIds.has(id),
    renderRow,
    renderUsageWindow,
    sortAccounts: sortAgyItems,
    parseImportText,
    detectCurrent,
    importCurrent,
    setStatus,
    refreshOptions,
    saveOptions,
  };
})();
