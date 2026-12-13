(function () {
  "use strict";

  const STORAGE_KEY = "webclx_workspace_scenes_v1";
  const MAX_SCENES = 20;

  let memoryScenes = [];
  let loadedFromStorage = false;
  let storageDegraded = false;
  let triggerEl = null;

  function getStorage() {
    try {
      if (typeof localStorage !== "undefined") {
        return localStorage;
      }
      if (typeof window !== "undefined" && window.localStorage) {
        return window.localStorage;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  function normalizePath(value) {
    const raw = String(value || "").trim().replace(/\\/g, "/");
    return raw.length > 1 ? raw.replace(/\/+$/, "") : raw;
  }

  function normalizeSceneSession(item) {
    if (!item || typeof item !== "object") return null;
    const id = String(item.id || item.sessionId || "").trim();
    const title = String(item.title || item.name || "").trim();
    const path = String(item.path || item.display_path || "").trim();
    const groupToken = String(item.group_token || item.groupToken || "").trim();
    if (!id && !path && !title) return null;
    return {
      id,
      title,
      path,
      group_token: groupToken,
    };
  }

  function normalizeScene(raw) {
    if (!raw || typeof raw !== "object") return null;
    const id = String(raw.id || "").trim();
    const name = String(raw.name || "").trim();
    if (!id || !name) return null;
    const sessions = Array.isArray(raw.sessions)
      ? raw.sessions.map(normalizeSceneSession).filter(Boolean)
      : [];
    return {
      id,
      name,
      savedAt: Number(raw.savedAt) || Date.now(),
      activeSessionId: String(raw.activeSessionId || "").trim(),
      sessions,
    };
  }

  function loadScenes() {
    if (loadedFromStorage || storageDegraded) {
      return memoryScenes.slice();
    }
    const storage = getStorage();
    if (!storage) {
      loadedFromStorage = true;
      return memoryScenes.slice();
    }
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (!raw) {
        memoryScenes = [];
      } else {
        const parsed = JSON.parse(raw);
        memoryScenes = Array.isArray(parsed)
          ? parsed.map(normalizeScene).filter(Boolean).slice(0, MAX_SCENES)
          : [];
      }
      loadedFromStorage = true;
      return memoryScenes.slice();
    } catch (_) {
      storageDegraded = true;
      loadedFromStorage = true;
      return memoryScenes.slice();
    }
  }

  function persistScenes(nextScenes) {
    const normalized = (Array.isArray(nextScenes) ? nextScenes : [])
      .map(normalizeScene)
      .filter(Boolean)
      .slice(0, MAX_SCENES);
    memoryScenes = normalized;
    loadedFromStorage = true;
    const storage = getStorage();
    if (!storage) {
      storageDegraded = true;
      return false;
    }
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(normalized));
      storageDegraded = false;
      return true;
    } catch (_) {
      storageDegraded = true;
      return false;
    }
  }

  function getLiveState() {
    if (typeof globalThis !== "undefined" && globalThis.state && typeof globalThis.state === "object") {
      return globalThis.state;
    }
    if (typeof state !== "undefined" && state && typeof state === "object") {
      return state;
    }
    return { sessions: [], activeSessionId: "" };
  }

  function liveSessionsSnapshot() {
    const liveState = getLiveState();
    return Array.isArray(liveState?.sessions)
      ? liveState.sessions.filter((item) => item && item.id && !item.idle && !item.hidden)
      : [];
  }

  function formatTimestamp(ms) {
    const num = Number(ms);
    if (!Number.isFinite(num) || num <= 0) return "";
    const d = new Date(num);
    const pad = (v) => String(v).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function captureCurrentScene(name = "") {
    const liveState = getLiveState();
    const live = liveSessionsSnapshot();
    const trimmed = String(name || "").trim();
    const sceneName = trimmed || `工作区快照 ${formatTimestamp(Date.now())}`;
    const scene = {
      id: `scene-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: sceneName,
      savedAt: Date.now(),
      activeSessionId: String(liveState?.activeSessionId || "").trim(),
      sessions: live.map((s) => ({
        id: String(s.id || "").trim(),
        title: String(s.name || s.title || s.id || "").trim(),
        path: String(s.display_path || s.path || "").trim(),
        group_token: String(s.group_token || "").trim(),
      })),
    };
    const existing = loadScenes();
    persistScenes([scene, ...existing.filter((item) => item.id !== scene.id)]);
    return scene;
  }

  function planSceneRestore(scene, currentSessions = liveSessionsSnapshot()) {
    const targetScene = normalizeScene(scene);
    if (!targetScene) {
      return { existing: [], missing: [], targetActiveId: "" };
    }
    const candidates = (Array.isArray(currentSessions) ? currentSessions : [])
      .filter((s) => s && s.id && !s.idle && !s.hidden);
    const byId = new Map(candidates.map((s) => [String(s.id), s]));
    const usedIds = new Set();
    const existing = [];
    const missing = [];
    let targetActiveId = "";

    for (const sceneSession of targetScene.sessions) {
      let matched = null;
      if (sceneSession.id && byId.has(sceneSession.id) && !usedIds.has(sceneSession.id)) {
        matched = byId.get(sceneSession.id);
      } else {
        const targetPath = normalizePath(sceneSession.path);
        const targetTitle = String(sceneSession.title || "").trim();
        matched = candidates.find((candidate) => {
          if (usedIds.has(String(candidate.id))) return false;
          const candidatePath = normalizePath(candidate.display_path || candidate.path);
          const candidateTitle = String(candidate.name || candidate.title || "").trim();
          if (targetPath && candidatePath === targetPath && (!targetTitle || candidateTitle === targetTitle)) {
            return true;
          }
          if (!targetPath && targetTitle && candidateTitle === targetTitle) {
            return true;
          }
          return false;
        }) || null;
      }

      if (matched) {
        usedIds.add(String(matched.id));
        existing.push({ sceneSession, liveSession: matched });
        if (targetScene.activeSessionId && sceneSession.id === targetScene.activeSessionId) {
          targetActiveId = String(matched.id);
        }
      } else {
        missing.push(sceneSession);
      }
    }

    if (!targetActiveId && existing.length > 0) {
      targetActiveId = String(existing[0].liveSession.id || "");
    }
    return { existing, missing, targetActiveId };
  }

  async function createMissingTerminal(sceneSession) {
    const reqJson = typeof globalThis?.requestJson === "function"
      ? globalThis.requestJson
      : typeof requestJson === "function"
        ? requestJson
        : null;
    if (typeof globalThis?.WebClxNewTerminal?.createSession === "function" && reqJson) {
      return globalThis.WebClxNewTerminal.createSession(reqJson, {
        path: sceneSession.path || "",
      });
    }
    if (reqJson) {
      return reqJson("/api/terminal/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: sceneSession.path || "" }),
      });
    }
    throw new Error("创建终端接口不可用。");
  }

  async function restoreScene(sceneId, { createMissing = false } = {}) {
    const scene = loadScenes().find((item) => item.id === String(sceneId || "").trim());
    if (!scene) {
      return { ok: false, error: "场景不存在" };
    }
    const plan = planSceneRestore(scene, liveSessionsSnapshot());
    const created = [];
    const failed = [];

    if (createMissing && plan.missing.length > 0) {
      for (const missingItem of plan.missing) {
        try {
          const session = await createMissingTerminal(missingItem);
          if (session && session.id) {
            created.push(session);
          }
        } catch (err) {
          failed.push({ item: missingItem, error: String(err?.message || err) });
        }
      }
      if (created.length > 0) {
        const reloadFn = typeof globalThis?.loadSessions === "function"
          ? globalThis.loadSessions
          : typeof loadSessions === "function"
            ? loadSessions
            : null;
        if (reloadFn) {
          await reloadFn({ preserveCurrentList: true });
        }
      }
    }

    let activateId = plan.targetActiveId;
    if (!activateId && created.length > 0) {
      activateId = String(created[0].id || "");
    }

    const selectFn = typeof globalThis?.selectSession === "function"
      ? globalThis.selectSession
      : typeof selectSession === "function"
        ? selectSession
        : null;
    if (activateId && selectFn) {
      await selectFn(activateId, { connect: true });
    }

    return {
      ok: failed.length === 0,
      existingCount: plan.existing.length,
      createdCount: created.length,
      failedCount: failed.length,
      activatedSessionId: activateId,
      failed,
    };
  }

  function removeScene(sceneId) {
    const target = String(sceneId || "").trim();
    if (!target) return false;
    const existing = loadScenes();
    const next = existing.filter((item) => item.id !== target);
    if (next.length === existing.length) return false;
    persistScenes(next);
    return true;
  }

  function domRefs() {
    if (typeof document === "undefined") return {};
    return {
      openBtn: document.getElementById("terminal-workspace-scenes-open"),
      dialog: document.getElementById("terminal-workspace-scenes-dialog"),
      closeBtn: document.getElementById("terminal-workspace-scenes-close"),
      nameInput: document.getElementById("terminal-workspace-scene-name"),
      saveBtn: document.getElementById("terminal-workspace-scene-save"),
      statusEl: document.getElementById("terminal-workspace-scenes-status"),
      listEl: document.getElementById("terminal-workspace-scenes-list"),
    };
  }

  function setStatus(message, tone = "muted") {
    const { statusEl } = domRefs();
    if (!statusEl) return;
    statusEl.textContent = String(message || "");
    statusEl.dataset.tone = tone;
    statusEl.hidden = !String(message || "");
  }

  function renderScenesList() {
    const { listEl } = domRefs();
    if (!listEl) return;
    const scenes = loadScenes();
    const live = liveSessionsSnapshot();
    listEl.textContent = "";

    if (!scenes.length) {
      const empty = document.createElement("p");
      empty.className = "meta-text terminal-workspace-scenes-empty";
      empty.textContent = "暂无已保存的工作区场景。点击上方「保存当前现场」即可记录当前在线终端布局与工作目录。";
      listEl.appendChild(empty);
      return;
    }

    scenes.forEach((scene) => {
      const plan = planSceneRestore(scene, live);
      const card = document.createElement("article");
      card.className = "terminal-workspace-scene-card";
      card.dataset.sceneId = scene.id;

      const head = document.createElement("div");
      head.className = "terminal-workspace-scene-head";
      const title = document.createElement("strong");
      title.textContent = scene.name;
      const meta = document.createElement("span");
      meta.className = "meta-text";
      meta.textContent = `${formatTimestamp(scene.savedAt)} · ${scene.sessions.length} 个终端（在线 ${plan.existing.length} / 缺失 ${plan.missing.length}）`;
      head.append(title, meta);
      card.appendChild(head);

      const preview = document.createElement("div");
      preview.className = "terminal-workspace-scene-preview meta-text";
      const labels = scene.sessions
        .slice(0, 6)
        .map((s) => `${s.title || s.id}${s.path ? ` (${s.path})` : ""}`);
      if (scene.sessions.length > 6) {
        labels.push(`… 等 ${scene.sessions.length} 个`);
      }
      preview.textContent = labels.join(" · ") || "空场景";
      card.appendChild(preview);

      const actions = document.createElement("div");
      actions.className = "terminal-workspace-scene-actions";

      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "button secondary terminal-workspace-scene-switch";
      switchBtn.textContent = "仅切换已有";
      switchBtn.disabled = plan.existing.length === 0;
      switchBtn.addEventListener("click", async () => {
        const res = await restoreScene(scene.id, { createMissing: false });
        if (res.ok) {
          setStatus(`已切换至场景「${scene.name}」（在线 ${res.existingCount} 个）。`, "ok");
          closeDialog();
        } else {
          setStatus(res.error || "切换场景失败。", "warn");
        }
      });
      actions.appendChild(switchBtn);

      if (plan.missing.length > 0) {
        const restoreBtn = document.createElement("button");
        restoreBtn.type = "button";
        restoreBtn.className = "button primary terminal-workspace-scene-restore";
        restoreBtn.textContent = `恢复并补建 (${plan.missing.length})`;
        restoreBtn.addEventListener("click", async () => {
          restoreBtn.disabled = true;
          try {
            const res = await restoreScene(scene.id, { createMissing: true });
            if (res.ok) {
              setStatus(
                `场景「${scene.name}」已恢复：已有 ${res.existingCount}，补建 ${res.createdCount}。`,
                "ok",
              );
              renderScenesList();
              closeDialog();
            } else {
              setStatus(`部分补建失败：成功 ${res.createdCount}，失败 ${res.failedCount}。`, "warn");
              renderScenesList();
            }
          } finally {
            restoreBtn.disabled = false;
          }
        });
        actions.appendChild(restoreBtn);
      }

      const deleteBtn = document.createElement("button");
      deleteBtn.type = "button";
      deleteBtn.className = "button secondary terminal-workspace-scene-delete";
      deleteBtn.textContent = "删除";
      deleteBtn.addEventListener("click", () => {
        removeScene(scene.id);
        renderScenesList();
        setStatus(`已删除场景「${scene.name}」。`, "muted");
      });
      actions.appendChild(deleteBtn);

      card.appendChild(actions);
      listEl.appendChild(card);
    });
  }

  function openDialog(trigger = null) {
    const { dialog, nameInput } = domRefs();
    if (!dialog) return;
    if (typeof closeTerminalToolsMenu === "function") {
      closeTerminalToolsMenu();
    }
    triggerEl = trigger || document.activeElement || null;
    if (storageDegraded) {
      setStatus("本地存储写入受限，当前场景仅保存在内存中。", "warn");
    } else {
      setStatus("");
    }
    renderScenesList();
    if (!dialog.open && typeof dialog.showModal === "function") {
      dialog.showModal();
    } else {
      dialog.open = true;
    }
    nameInput?.focus?.();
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

  function initWorkspaceScenesUi() {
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
    refs.saveBtn?.addEventListener("click", () => {
      const name = refs.nameInput?.value || "";
      const saved = captureCurrentScene(name);
      if (refs.nameInput) {
        refs.nameInput.value = "";
      }
      renderScenesList();
      setStatus(`已保存场景「${saved.name}」（${saved.sessions.length} 个在线终端）。`, "ok");
    });
  }

  function resetForTests() {
    memoryScenes = [];
    loadedFromStorage = false;
    storageDegraded = false;
    const storage = getStorage();
    if (storage) {
      try {
        storage.removeItem(STORAGE_KEY);
      } catch (_) {
        // Ignore.
      }
    }
  }

  const api = {
    STORAGE_KEY,
    MAX_SCENES,
    list: loadScenes,
    captureCurrentScene,
    planSceneRestore,
    restoreScene,
    removeScene,
    openDialog,
    closeDialog,
    isStorageDegraded: () => storageDegraded,
    resetForTests,
  };

  if (typeof globalThis !== "undefined") {
    globalThis.WebClxWorkspaceScenes = api;
  }
  if (typeof window !== "undefined") {
    window.WebClxWorkspaceScenes = api;
  }
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initWorkspaceScenesUi);
    } else {
      initWorkspaceScenesUi();
    }
  }
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
})();
