(function (globalScope) {
  "use strict";

  const STORAGE_KEY = "webclx:message-basket:v1";
  const LAST_READ_KEY = "webclx:message-basket:last-read-at:v1";
  const QUOTA_SNAPSHOTS_KEY = "webclx:message-basket:quota-snapshots:v1";
  const MAX_ENTRIES = 200;
  const MAX_STORAGE_BYTES = 256 * 1024;
  const MAX_ENTRY_MESSAGE_CHARS = 4096;
  const MAX_ENTRY_DETAILS_CHARS = 8192;
  const MAX_NOTIFY_PASSES = 4;
  const GROUP_MERGE_WINDOW_MS = 10 * 60 * 1000;
  const REPEAT_MERGE_WINDOW_MS = 3000;

  const PROVIDER_LABELS = {
    agy: "AGY",
    codex: "Codex",
    codebuddy: "CodeBuddy",
    devin: "Devin",
  };

  let memoryEntries = null;
  let memoryLastReadAt = 0;
  let lastReadLoaded = false;
  let memoryQuotaSnapshots = null;
  let entriesStorageFailed = false;
  let lastReadStorageFailed = false;
  let quotaSnapshotsStorageFailed = false;
  let notifyingListeners = false;
  let notifyPending = false;
  let storageListenerBound = false;
  let nextSeq = 1;
  const listeners = new Set();

  function getStorage() {
    try {
      if (globalScope && globalScope.localStorage) {
        return globalScope.localStorage;
      }
    } catch (_) {
      // Ignore restricted storage access.
    }
    return null;
  }

  function safeReadJson(key, fallback) {
    const storage = getStorage();
    if (!storage) {
      return fallback;
    }
    try {
      const raw = storage.getItem(key);
      if (!raw) {
        return fallback;
      }
      const parsed = JSON.parse(raw);
      return parsed ?? fallback;
    } catch (_) {
      return fallback;
    }
  }

  function safeWriteJson(key, value) {
    const storage = getStorage();
    if (!storage) {
      return false;
    }
    try {
      storage.setItem(key, JSON.stringify(value));
      return true;
    } catch (_) {
      // Ignore quota / private mode errors.
      return false;
    }
  }

  function readLastReadAt() {
    const storage = getStorage();
    if (lastReadLoaded || !storage || lastReadStorageFailed) {
      return memoryLastReadAt;
    }
    try {
      const raw = storage.getItem(LAST_READ_KEY);
      const parsed = Number(raw);
      memoryLastReadAt = Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    } catch (_) {
      // Keep memoryLastReadAt fallback.
    }
    lastReadLoaded = true;
    return memoryLastReadAt;
  }

  function writeLastReadAt(ts) {
    const normalized = Number(ts) || 0;
    memoryLastReadAt = normalized;
    lastReadLoaded = true;
    const storage = getStorage();
    if (!storage) {
      lastReadStorageFailed = false;
      return false;
    }
    try {
      storage.setItem(LAST_READ_KEY, String(normalized));
      lastReadStorageFailed = false;
      return true;
    } catch (_) {
      // Keep memoryLastReadAt authoritative when storage write fails.
      lastReadStorageFailed = true;
      return false;
    }
  }

  function normalizeTone(tone) {
    const value = String(tone || "").trim().toLowerCase();
    if (value === "error") return "warn";
    if (value === "success") return "ok";
    if (value === "info" || value === "ok" || value === "warn" || value === "muted") {
      return value;
    }
    return "info";
  }

  function inferCategory(message, explicitCategory) {
    const explicit = String(explicitCategory || "").trim();
    if (explicit) {
      return explicit;
    }
    const text = String(message || "");
    if (/agy\s*计时|激活.*agy|activate.*timer/i.test(text)) {
      return "agy_timer";
    }
    if (/关闭终端|已关闭|隐藏专区|撤回关闭|重新载入已关闭|落盘并结束|终端.*关闭|窗口.*关闭/i.test(text)) {
      return "window_close";
    }
    if (/额度|积分|限额|quota|配额|用量/i.test(text)) {
      return "quota";
    }
    return "general";
  }

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const message = String(raw.message || "").trim();
    if (!message) {
      return null;
    }
    const now = Date.now();
    const timestamp = Number(raw.timestamp) > 0 ? Number(raw.timestamp) : now;
    const updatedAt = Number(raw.updatedAt) > 0 ? Number(raw.updatedAt) : timestamp;
    return {
      id: String(raw.id || `mb-${timestamp}-${nextSeq++}`),
      message,
      tone: normalizeTone(raw.tone),
      category: inferCategory(message, raw.category),
      source: String(raw.source || ""),
      sessionId: String(raw.sessionId || ""),
      sessionName: String(raw.sessionName || ""),
      details: String(raw.details || ""),
      count: Math.max(1, Number(raw.count) || 1),
      timestamp,
      updatedAt,
      groupKey: String(raw.groupKey || ""),
      dedupeKey: String(raw.dedupeKey || ""),
      pinned: Boolean(raw.pinned),
    };
  }

  function loadEntries() {
    if (Array.isArray(memoryEntries)) {
      return memoryEntries;
    }
    const storage = getStorage();
    if (!storage) {
      memoryEntries = [];
      return memoryEntries;
    }
    const parsed = safeReadJson(STORAGE_KEY, []);
    const list = Array.isArray(parsed)
      ? parsed.map(normalizeEntry).filter(Boolean).slice(0, MAX_ENTRIES)
      : [];
    memoryEntries = list;
    return list;
  }

  const sharedTextEncoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  function utf8ByteLength(str) {
    const text = String(str ?? "");
    if (!text) return 0;
    if (sharedTextEncoder) {
      return sharedTextEncoder.encode(text).length;
    }
    let bytes = 0;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code <= 0x7f) {
        bytes += 1;
      } else if (code <= 0x7ff) {
        bytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
        bytes += 3;
      } else {
        bytes += 3;
      }
    }
    return bytes;
  }

  function trimEntryToFit(entry, budget) {
    let best = { ...entry, details: "" };
    if (2 + utf8ByteLength(JSON.stringify(best)) > budget) {
      let lowMsg = 0;
      let highMsg = best.message.length;
      let fittedMsg = best.message.slice(0, 64);
      while (lowMsg <= highMsg) {
        const mid = (lowMsg + highMsg) >> 1;
        const trial = {
          ...best,
          message: mid > 0 ? `${entry.message.slice(0, mid)}…` : "…",
        };
        if (2 + utf8ByteLength(JSON.stringify(trial)) <= budget) {
          fittedMsg = trial.message;
          lowMsg = mid + 1;
        } else {
          highMsg = mid - 1;
        }
      }
      best = { ...best, message: fittedMsg };
    }

    if (entry.details) {
      let low = 0;
      let high = entry.details.length;
      while (low <= high) {
        const mid = (low + high) >> 1;
        const trial = {
          ...best,
          details: mid > 0 ? `${entry.details.slice(0, mid)}…` : "",
        };
        if (2 + utf8ByteLength(JSON.stringify(trial)) <= budget) {
          best = trial;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
    }
    return best;
  }

  function fitEntriesToStorageBytes(entries, maxBytes) {
    const budget = Math.max(1024, Number(maxBytes) || MAX_STORAGE_BYTES);
    const selected = [];
    let usedBytes = 2; // "[]"

    for (let i = 0; i < entries.length; i += 1) {
      const raw = entries[i];
      let entry = raw;
      if (
        (raw.message && raw.message.length > MAX_ENTRY_MESSAGE_CHARS)
        || (raw.details && raw.details.length > MAX_ENTRY_DETAILS_CHARS)
      ) {
        entry = {
          ...raw,
          message: raw.message && raw.message.length > MAX_ENTRY_MESSAGE_CHARS
            ? `${raw.message.slice(0, MAX_ENTRY_MESSAGE_CHARS)}…`
            : raw.message,
          details: raw.details && raw.details.length > MAX_ENTRY_DETAILS_CHARS
            ? `${raw.details.slice(0, MAX_ENTRY_DETAILS_CHARS)}…`
            : raw.details,
        };
      }
      const commaBytes = selected.length > 0 ? 1 : 0;
      const entryBytes = utf8ByteLength(JSON.stringify(entry));

      if (usedBytes + commaBytes + entryBytes <= budget) {
        selected.push(entry);
        usedBytes += commaBytes + entryBytes;
      } else if (selected.length === 0) {
        const fitted = trimEntryToFit(entry, budget);
        const fittedBytes = utf8ByteLength(JSON.stringify(fitted));
        if (2 + fittedBytes <= budget) {
          selected.push(fitted);
          usedBytes += fittedBytes;
        }
      } else {
        break;
      }
    }
    return selected;
  }

  function saveEntries(entries) {
    const trimmed = entries.slice(0, MAX_ENTRIES);
    memoryEntries = trimmed;
    const storage = getStorage();
    if (!storage) {
      entriesStorageFailed = false;
      return trimmed;
    }
    const persistable = fitEntriesToStorageBytes(trimmed, MAX_STORAGE_BYTES);
    if (trimmed.length > 0 && persistable.length === 0) {
      entriesStorageFailed = true;
      return trimmed;
    }
    if (safeWriteJson(STORAGE_KEY, persistable)) {
      entriesStorageFailed = persistable.length < trimmed.length;
      return trimmed;
    }
    const fallbackLimit = Math.min(persistable.length, 50);
    if (fallbackLimit < persistable.length) {
      safeWriteJson(STORAGE_KEY, persistable.slice(0, fallbackLimit));
    }
    entriesStorageFailed = true;
    return trimmed;
  }

  function loadQuotaSnapshots() {
    if (memoryQuotaSnapshots && typeof memoryQuotaSnapshots === "object") {
      return memoryQuotaSnapshots;
    }
    const storage = getStorage();
    if (!storage) {
      memoryQuotaSnapshots = {};
      return memoryQuotaSnapshots;
    }
    const parsed = safeReadJson(QUOTA_SNAPSHOTS_KEY, {});
    const map = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    memoryQuotaSnapshots = map;
    return map;
  }

  function saveQuotaSnapshots(map) {
    memoryQuotaSnapshots = map;
    const storage = getStorage();
    if (!storage) {
      quotaSnapshotsStorageFailed = false;
      return false;
    }
    const ok = safeWriteJson(QUOTA_SNAPSHOTS_KEY, map);
    quotaSnapshotsStorageFailed = !ok;
    return ok;
  }

  function notifyListeners() {
    if (notifyingListeners) {
      notifyPending = true;
      return;
    }
    notifyingListeners = true;
    let guard = 0;
    try {
      do {
        notifyPending = false;
        guard += 1;
        const snapshot = loadEntries();
        listeners.forEach((listener) => {
          try {
            listener(snapshot);
          } catch (_) {
            // Never let subscriber errors break callers.
          }
        });
      } while (notifyPending && guard < MAX_NOTIFY_PASSES);
    } finally {
      notifyingListeners = false;
      notifyPending = false;
    }
  }

  function bindStorageSync() {
    if (storageListenerBound || typeof globalScope?.addEventListener !== "function") {
      return;
    }
    storageListenerBound = true;
    globalScope.addEventListener("storage", (event) => {
      if (!event) return;
      const key = event.key;
      const isClearAll = key === null;
      if (
        !isClearAll
        && key !== STORAGE_KEY
        && key !== LAST_READ_KEY
        && key !== QUOTA_SNAPSHOTS_KEY
      ) {
        return;
      }
      if ((isClearAll || key === STORAGE_KEY) && !entriesStorageFailed) {
        memoryEntries = null;
      }
      if ((isClearAll || key === LAST_READ_KEY) && !lastReadStorageFailed) {
        lastReadLoaded = false;
      }
      if ((isClearAll || key === QUOTA_SNAPSHOTS_KEY) && !quotaSnapshotsStorageFailed) {
        memoryQuotaSnapshots = null;
      }
      if (isClearAll || key === STORAGE_KEY || key === LAST_READ_KEY) {
        notifyListeners();
      }
    });
  }

  function captureToast(message, tone = "info", options = {}) {
    bindStorageSync();
    const opts = options && typeof options === "object" ? options : {};
    const text = String(message ?? "").trim();
    if (!text) {
      return null;
    }

    const now = Number(opts.timestamp) > 0 ? Number(opts.timestamp) : Date.now();
    const normalizedTone = normalizeTone(tone);
    const category = inferCategory(text, opts.category);
    const source = String(opts.source || "");
    const sessionId = String(opts.sessionId || "");
    const sessionName = String(opts.sessionName || "");
    const details = String(opts.details || "");
    const groupKey = String(opts.groupKey || "");
    const dedupeKey = String(opts.dedupeKey || "");

    const entries = loadEntries().slice();

    if (groupKey) {
      const idx = entries.findIndex(
        (item) => item.groupKey === groupKey && now - (item.updatedAt || item.timestamp) <= GROUP_MERGE_WINDOW_MS,
      );
      if (idx >= 0) {
        const current = entries[idx];
        const updated = {
          ...current,
          message: text,
          tone: normalizedTone,
          category,
          source: source || current.source,
          sessionId: sessionId || current.sessionId,
          sessionName: sessionName || current.sessionName,
          details: details || current.details,
          count: (current.count || 1) + 1,
          updatedAt: now,
        };
        entries.splice(idx, 1);
        entries.unshift(updated);
        saveEntries(entries);
        notifyListeners();
        return updated;
      }
    }

    if (dedupeKey) {
      const idx = entries.findIndex((item) => item.dedupeKey === dedupeKey);
      if (idx >= 0) {
        const current = entries[idx];
        const hasRicherDetails = details.length > (current.details || "").length;
        if (hasRicherDetails || (details && !current.details)) {
          const updated = {
            ...current,
            message: text,
            tone: normalizedTone,
            category,
            source: source || current.source,
            sessionId: sessionId || current.sessionId,
            sessionName: sessionName || current.sessionName,
            details,
            updatedAt: now,
          };
          entries[idx] = updated;
          saveEntries(entries);
          notifyListeners();
          return updated;
        }
        return current;
      }
    }

    if (!groupKey && !dedupeKey && entries.length > 0) {
      const latest = entries[0];
      const delta = Math.abs(now - (latest.updatedAt || latest.timestamp));
      if (latest.message === text && latest.tone === normalizedTone && delta <= REPEAT_MERGE_WINDOW_MS) {
        const updated = {
          ...latest,
          count: (latest.count || 1) + 1,
          updatedAt: now,
          details: details || latest.details,
        };
        entries[0] = updated;
        saveEntries(entries);
        notifyListeners();
        return updated;
      }
    }

    const entry = {
      id: `mb-${now}-${nextSeq++}`,
      message: text,
      tone: normalizedTone,
      category,
      source,
      sessionId,
      sessionName,
      details,
      count: 1,
      timestamp: now,
      updatedAt: now,
      groupKey,
      dedupeKey,
      pinned: Boolean(opts.pinned),
    };
    entries.unshift(entry);
    saveEntries(entries);
    notifyListeners();
    return entry;
  }

  function recordQuotaChange({
    provider = "",
    accountId = "",
    accountName = "",
    beforeLabel = "",
    afterLabel = "",
    error = "",
  } = {}) {
    bindStorageSync();
    const providerKey = String(provider || "").trim().toLowerCase();
    const providerLabel = PROVIDER_LABELS[providerKey] || String(provider || "账号").trim();
    const id = String(accountId || "").trim();
    const name = String(accountName || id || "未知账号").trim();
    const snapKey = id ? `${providerKey || "default"}:${id}` : "";
    const snapshots = loadQuotaSnapshots();
    const storedBefore = snapKey && snapshots[snapKey]?.label ? String(snapshots[snapKey].label) : "";
    const prevLabel = String(beforeLabel || storedBefore || "").trim();
    const nextLabel = String(afterLabel || "").trim();
    const errText = String(error || "").trim();

    if (errText) {
      return captureToast(`${providerLabel} 账号「${name}」额度刷新失败：${errText}`, "warn", {
        category: "quota",
        source: "quota",
        details: `渠道：${providerLabel}\n账号：${name}\n错误：${errText}`,
      });
    }

    if (!nextLabel) {
      return null;
    }

    if (snapKey) {
      snapshots[snapKey] = { label: nextLabel, updatedAt: Date.now() };
      saveQuotaSnapshots(snapshots);
    }

    if (prevLabel && prevLabel !== nextLabel) {
      return captureToast(
        `${providerLabel} 账号「${name}」额度变化：${prevLabel} → ${nextLabel}`,
        "info",
        {
          category: "quota",
          source: "quota",
          details: `渠道：${providerLabel}\n账号：${name}\n变化前：${prevLabel}\n变化后：${nextLabel}`,
        },
      );
    }

    return null;
  }

  function formatDurationSeconds(ms) {
    const numeric = Number(ms);
    if (!Number.isFinite(numeric) || numeric < 0) {
      return "0.0s";
    }
    return `${(numeric / 1000).toFixed(1)}s`;
  }

  function recordAgyActivateTimersResult(task) {
    if (!task || typeof task !== "object" || task.running) {
      return null;
    }
    const total = Number(task.total) || 0;
    if (total <= 0) {
      return null;
    }
    const succeeded = Number(task.succeeded) || 0;
    const failed = Number(task.failed) || 0;
    const restoredOriginal = Boolean(task.restored_original);
    const restoreNote = restoredOriginal ? "，已恢复原账号" : "，恢复原账号失败";
    const finishedAt = Number(task.finished_at_ms) || Number(task.started_at_ms) || Date.now();
    const dedupeKey = `agy-activate-timers:${String(task.finished_at_ms || task.started_at_ms || total)}`;
    const message = `AGY 计时激活完成：成功 ${succeeded}/${total}，失败 ${failed}${restoreNote}`;

    const results = Array.isArray(task.results) ? task.results : [];
    const okItems = results.filter((item) => item && item.ok === true);
    const failItems = results.filter((item) => item && item.ok !== true);

    const detailLines = [
      `提示词：${String(task.prompt || "回复OK")}`,
      `总计：${total} · 成功：${succeeded} · 失败：${failed} · 原账号恢复：${restoredOriginal ? "已恢复" : "失败"}`,
    ];

    if (okItems.length > 0) {
      detailLines.push("");
      detailLines.push(`【成功 (${okItems.length})】`);
      okItems.forEach((item) => {
        const label = String(item.name || item.email || item.id || "未知账号");
        const reply = String(item.reply_preview || "").trim();
        detailLines.push(
          `✓ ${label} (${formatDurationSeconds(item.duration_ms)})${reply ? ` · ${reply}` : ""}`,
        );
      });
    }

    if (failItems.length > 0) {
      detailLines.push("");
      detailLines.push(`【失败 (${failItems.length})】`);
      failItems.forEach((item) => {
        const label = String(item.name || item.email || item.id || "未知账号");
        const err = String(item.error || "未知错误").trim();
        detailLines.push(
          `✗ ${label} (${formatDurationSeconds(item.duration_ms)}) · ${err}`,
        );
      });
    } else if (Array.isArray(task.errors) && task.errors.length > 0) {
      detailLines.push("");
      detailLines.push(`【失败 (${task.errors.length})】`);
      task.errors.forEach((err) => {
        detailLines.push(`✗ ${String(err)}`);
      });
    }

    return captureToast(message, failed > 0 ? "warn" : "ok", {
      category: "agy_timer",
      source: "agy-timer",
      dedupeKey,
      details: detailLines.join("\n"),
      timestamp: finishedAt,
    });
  }

  function list({ category = "all", query = "", sessionId = "", sessionName = "", pinnedOnly = false } = {}) {
    const entries = loadEntries();
    const cat = String(category || "all").trim();
    const q = String(query || "").trim().toLowerCase();
    const targetSessionId = String(sessionId || "").trim();
    const targetSessionName = String(sessionName || "").trim();
    const pinnedItems = [];
    const regularItems = [];
    entries.forEach((entry) => {
      if (cat === "warn") {
        if (entry.tone !== "warn") return;
      } else if (cat !== "all") {
        if (entry.category !== cat) return;
      }
      if (pinnedOnly && !entry.pinned) return;
      if (targetSessionId && entry.sessionId !== targetSessionId) return;
      if (targetSessionName && entry.sessionName !== targetSessionName) return;
      if (q) {
        const haystack = [
          entry.message,
          entry.details,
          entry.sessionName,
          entry.source,
        ]
          .join("\n")
          .toLowerCase();
        if (!haystack.includes(q)) return;
      }
      if (entry.pinned) {
        pinnedItems.push(entry);
      } else {
        regularItems.push(entry);
      }
    });
    return pinnedItems.concat(regularItems);
  }

  function sessions() {
    const entries = loadEntries();
    const map = new Map();
    entries.forEach((entry) => {
      const sid = String(entry.sessionId || "").trim();
      const sname = String(entry.sessionName || "").trim();
      if (!sid && !sname) return;
      const key = sid ? `id:${sid}` : `name:${sname}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
        if (!existing.sessionName && sname) existing.sessionName = sname;
        if (!existing.sessionId && sid) existing.sessionId = sid;
      } else {
        map.set(key, {
          key,
          sessionId: sid,
          sessionName: sname || sid,
          count: 1,
        });
      }
    });
    return Array.from(map.values()).sort((a, b) => b.count - a.count);
  }

  function counts() {
    const entries = loadEntries();
    const result = {
      all: entries.length,
      quota: 0,
      window_close: 0,
      agy_timer: 0,
      warn: 0,
      general: 0,
    };
    entries.forEach((entry) => {
      if (entry.tone === "warn") {
        result.warn += 1;
      }
      if (entry.category === "quota") {
        result.quota += 1;
      } else if (entry.category === "window_close") {
        result.window_close += 1;
      } else if (entry.category === "agy_timer") {
        result.agy_timer += 1;
      } else {
        result.general += 1;
      }
    });
    return result;
  }

  function unreadCount() {
    const lastReadAt = readLastReadAt();
    const entries = loadEntries();
    if (!lastReadAt) {
      return entries.length;
    }
    return entries.filter((entry) => (entry.updatedAt || entry.timestamp) > lastReadAt).length;
  }

  function markAllRead(options = {}) {
    const entries = loadEntries();
    const latestTs = entries.reduce(
      (max, entry) => Math.max(max, entry.updatedAt || entry.timestamp || 0),
      0,
    );
    const prevLastReadAt = readLastReadAt();
    const hadUnread = prevLastReadAt
      ? entries.some((entry) => (entry.updatedAt || entry.timestamp) > prevLastReadAt)
      : entries.length > 0;
    if (!hadUnread && prevLastReadAt >= latestTs && prevLastReadAt > 0) {
      if (lastReadStorageFailed) {
        writeLastReadAt(prevLastReadAt);
      }
      return false;
    }
    writeLastReadAt(Math.max(Date.now(), latestTs));
    if (!(options && options.silent)) {
      notifyListeners();
    }
    return hadUnread;
  }

  function togglePin(id) {
    const targetId = String(id || "");
    if (!targetId) return null;
    const entries = loadEntries().slice();
    const idx = entries.findIndex((entry) => entry.id === targetId);
    if (idx < 0) return null;
    const nextPinned = !entries[idx].pinned;
    entries[idx] = { ...entries[idx], pinned: nextPinned };
    saveEntries(entries);
    notifyListeners();
    return nextPinned;
  }

  function clear() {
    saveEntries([]);
    writeLastReadAt(Date.now());
    notifyListeners();
  }

  function remove(id) {
    const targetId = String(id || "");
    if (!targetId) return false;
    const entries = loadEntries();
    const next = entries.filter((entry) => entry.id !== targetId);
    if (next.length === entries.length) return false;
    saveEntries(next);
    notifyListeners();
    return true;
  }

  function subscribe(listener) {
    if (typeof listener !== "function") {
      return () => {};
    }
    bindStorageSync();
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  const agyTaskStatus = (() => {
    let cachedData = null;
    let cachedAt = 0;
    let inFlightPromise = null;
    let requestSeq = 0;
    let latestAppliedSeq = 0;

    function defaultFetcher() {
      if (typeof globalScope?.requestJson === "function") {
        return globalScope.requestJson("/api/agy/tasks/status");
      }
      if (typeof requestJson === "function") {
        return requestJson("/api/agy/tasks/status");
      }
      if (typeof globalScope?.fetch === "function") {
        return globalScope.fetch("/api/agy/tasks/status").then((r) => (r.ok ? r.json() : null));
      }
      return Promise.resolve(null);
    }

    async function fetchStatus({
      fetcher = null,
      force = false,
      ttlMs = 1500,
      skipWhenHidden = false,
    } = {}) {
      if (skipWhenHidden && typeof document !== "undefined" && document.hidden && cachedData !== null) {
        return cachedData;
      }
      const now = Date.now();
      if (!force && cachedData !== null && now - cachedAt < ttlMs) {
        return cachedData;
      }
      if (!force && inFlightPromise) {
        return inFlightPromise;
      }
      const seq = ++requestSeq;
      const run = typeof fetcher === "function" ? fetcher : defaultFetcher;
      let rawPromise;
      try {
        rawPromise = Promise.resolve(run());
      } catch (err) {
        rawPromise = Promise.reject(err);
      }
      let currentPromise;
      currentPromise = rawPromise
        .then((data) => {
          if (seq >= latestAppliedSeq && data !== null && data !== undefined) {
            latestAppliedSeq = seq;
            cachedData = data;
            cachedAt = Date.now();
          }
          return cachedData !== null ? cachedData : data;
        })
        .finally(() => {
          if (inFlightPromise === currentPromise) {
            inFlightPromise = null;
          }
        });
      inFlightPromise = currentPromise;
      return currentPromise;
    }

    function invalidate() {
      cachedAt = 0;
    }

    function resetForTests() {
      cachedData = null;
      cachedAt = 0;
      inFlightPromise = null;
      requestSeq = 0;
      latestAppliedSeq = 0;
    }

    function getDebugState() {
      return {
        cachedAt,
        hasCachedData: cachedData !== null,
        inFlight: Boolean(inFlightPromise),
        requestSeq,
        latestAppliedSeq,
      };
    }

    return {
      fetch: fetchStatus,
      invalidate,
      getDebugState,
      resetForTests,
    };
  })();

  const pollScheduler = (() => {
    const pollers = new Map();
    const boundDocuments = typeof WeakSet === "function" ? new WeakSet() : null;
    let lastBoundDocument = null;

    function isPageHidden() {
      return typeof document !== "undefined" && document.visibilityState === "hidden";
    }

    function onVisibilityChange() {
      if (isPageHidden()) return;
      for (const entry of pollers.values()) {
        if (entry.started && entry.runImmediateOnVisible) {
          void entry.trigger(true);
        }
      }
    }

    function ensureVisibilityListener() {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
        return;
      }
      if (boundDocuments) {
        if (boundDocuments.has(document)) return;
        boundDocuments.add(document);
      } else {
        if (lastBoundDocument === document) return;
        lastBoundDocument = document;
      }
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    function createPoller({
      id,
      intervalMs = 3000,
      maxBackoffMs = 30000,
      pauseWhenHidden = true,
      runImmediateOnVisible = true,
      fn,
    } = {}) {
      const normalizedId = String(id || `poller-${pollers.size + 1}`);
      const baseIntervalMs = Math.max(10, Number(intervalMs) || 3000);
      const capBackoffMs = Math.max(baseIntervalMs, Number(maxBackoffMs) || 30000);
      if (pollers.has(normalizedId)) {
        pollers.get(normalizedId).stop();
      }

      let timerId = null;
      let started = false;
      let inFlight = null;
      let consecutiveErrors = 0;
      let runCount = 0;
      let errorCount = 0;
      let skippedHiddenCount = 0;
      let lastRunAt = 0;
      let lastError = "";
      let currentDelayMs = baseIntervalMs;

      function clearPendingTimer() {
        if (timerId !== null) {
          clearTimeout(timerId);
          timerId = null;
        }
      }

      function scheduleNext() {
        if (!started) return;
        clearPendingTimer();
        currentDelayMs = consecutiveErrors > 0
          ? Math.min(capBackoffMs, baseIntervalMs * (2 ** Math.min(consecutiveErrors, 10)))
          : baseIntervalMs;
        timerId = setTimeout(() => {
          timerId = null;
          if (!started) return;
          void execute(false);
        }, currentDelayMs);
      }

      function execute(force = false) {
        if (!force && pauseWhenHidden && isPageHidden()) {
          skippedHiddenCount += 1;
          scheduleNext();
          return Promise.resolve(null);
        }
        if (inFlight) {
          return inFlight;
        }
        if (typeof fn !== "function") {
          scheduleNext();
          return Promise.resolve(null);
        }
        clearPendingTimer();
        runCount += 1;
        lastRunAt = Date.now();
        let rawPromise;
        try {
          rawPromise = Promise.resolve(fn());
        } catch (err) {
          rawPromise = Promise.reject(err);
        }
        let currentPromise;
        currentPromise = rawPromise
          .then((res) => {
            consecutiveErrors = 0;
            lastError = "";
            return res;
          })
          .catch((err) => {
            consecutiveErrors += 1;
            errorCount += 1;
            lastError = String(err?.message || err || "poll failed");
            return null;
          })
          .finally(() => {
            if (inFlight === currentPromise) {
              inFlight = null;
            }
            if (started) {
              scheduleNext();
            }
          });
        inFlight = currentPromise;
        return currentPromise;
      }

      const handle = {
        id: normalizedId,
        get started() {
          return started;
        },
        runImmediateOnVisible: Boolean(runImmediateOnVisible),
        start({ immediate = false } = {}) {
          if (started) return handle;
          started = true;
          ensureVisibilityListener();
          if (immediate) {
            void execute(false);
          } else {
            scheduleNext();
          }
          return handle;
        },
        stop() {
          started = false;
          clearPendingTimer();
          return handle;
        },
        trigger(force = true) {
          return execute(Boolean(force));
        },
        getStats() {
          return {
            id: normalizedId,
            started,
            inFlight: Boolean(inFlight),
            baseIntervalMs,
            currentDelayMs,
            consecutiveErrors,
            runCount,
            errorCount,
            skippedHiddenCount,
            lastRunAt,
            lastError,
          };
        },
      };

      pollers.set(normalizedId, handle);
      return handle;
    }

    function listStats() {
      return Array.from(pollers.values()).map((entry) => entry.getStats());
    }

    function resetForTests() {
      for (const entry of pollers.values()) {
        entry.stop();
      }
      pollers.clear();
    }

    return {
      createPoller,
      listStats,
      resetForTests,
    };
  })();

  function resetForTests() {
    memoryEntries = [];
    memoryLastReadAt = 0;
    lastReadLoaded = true;
    memoryQuotaSnapshots = {};
    entriesStorageFailed = false;
    lastReadStorageFailed = false;
    quotaSnapshotsStorageFailed = false;
    notifyingListeners = false;
    notifyPending = false;
    nextSeq = 1;
    agyTaskStatus.resetForTests();
    pollScheduler.resetForTests();
    const storage = getStorage();
    if (storage) {
      try {
        storage.removeItem(STORAGE_KEY);
        storage.removeItem(LAST_READ_KEY);
        storage.removeItem(QUOTA_SNAPSHOTS_KEY);
      } catch (_) {
        // Ignore.
      }
    }
  }

  const api = {
    STORAGE_KEY,
    LAST_READ_KEY,
    QUOTA_SNAPSHOTS_KEY,
    MAX_ENTRIES,
    MAX_STORAGE_BYTES,
    captureToast,
    push: captureToast,
    recordQuotaChange,
    recordAgyActivateTimersResult,
    list,
    sessions,
    counts,
    unreadCount,
    markAllRead,
    togglePin,
    clear,
    remove,
    subscribe,
    inferCategory,
    normalizeTone,
    isStorageDegraded: () => entriesStorageFailed || lastReadStorageFailed || quotaSnapshotsStorageFailed,
    agyTaskStatus,
    pollScheduler,
    resetForTests,
  };

  if (globalScope) {
    globalScope.WebClxMessageBasket = api;
    globalScope.WebClxAgyTaskStatus = agyTaskStatus;
    globalScope.WebClxPollScheduler = pollScheduler;
  }

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
