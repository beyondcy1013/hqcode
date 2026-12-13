(() => {
  "use strict";

  const MAX_ACTIVE_SKILLS = 120;
  const MAX_DESCRIPTION_CHARS = 13000;
  const RECOMMENDED_DESCRIPTION_CHARS = 100;
  const PROFILE_ROLE_STORAGE_KEY = "webclx:skill-agent-profile-roles";

  const COLLAB_ROLE_LABELS = Object.freeze({
    super_admin: "👑 超级管理员",
    manager: "🔱 普通管理员",
    executor: "🚀 执行者",
    reviewer: "🔍 复核者",
  });

  const mgrState = {
    profiles: [],
    skills: [],
    codexPresets: [],
    claudePresets: [],
    terminalSessions: [],
    codexConfigPath: "~/.codex/config.toml",
    codexConfigContent: "",
    codexConfigExists: false,
    disabledSkillPaths: new Set(),
    subview: "all",
    searchQuery: "",
    filterKind: "all",
    loadedOnce: false,
    loading: false,
    editingProfileId: "",
    editingSkill: null,
    editingSkillRelPath: "",
  };

  const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

  function charLength(value) {
    return Array.from(String(value ?? "")).length;
  }

  function normalizePath(value) {
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return "";
    return trimmed === "/" ? "/" : trimmed.replace(/\/+$/g, "");
  }

  function relativePathFromBase(baseDir, targetPath) {
    const base = normalizePath(baseDir);
    const target = normalizePath(targetPath);
    if (!base || !target) return target;
    if (!target.startsWith("/")) return target;
    const baseParts = base === "/" ? [] : base.split("/").filter(Boolean);
    const targetParts = target === "/" ? [] : target.split("/").filter(Boolean);
    let common = 0;
    while (
      common < baseParts.length
      && common < targetParts.length
      && baseParts[common] === targetParts[common]
    ) {
      common += 1;
    }
    const ups = new Array(baseParts.length - common).fill("..");
    const downs = targetParts.slice(common);
    return [...ups, ...downs].join("/") || ".";
  }

  function parseSkillFrontmatterDescription(markdownContent) {
    const lines = String(markdownContent ?? "").split(/\r?\n/);
    if (!lines.length || lines[0].trim() !== "---") return "";
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (trimmed === "---") break;
      if (trimmed.startsWith("description:")) {
        let value = trimmed.slice("description:".length).trim();
        if (
          (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
          || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
        ) {
          value = value.slice(1, -1);
        }
        return value;
      }
    }
    return "";
  }

  function stripTomlQuotes(raw) {
    const trimmed = String(raw ?? "").trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      return trimmed
        .slice(1, -1)
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  }

  function escapeTomlBasicString(value) {
    return String(value ?? "")
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"');
  }

  function parseCodexConfigDisabledSkills(tomlContent) {
    const disabled = new Set();
    const lines = String(tomlContent ?? "").split(/\r?\n/);
    let inSkillsConfig = false;
    let currentPath = "";
    let currentEnabled = "";

    const flush = () => {
      if (!inSkillsConfig || !currentPath || currentEnabled !== "false") return;
      const norm = normalizePath(currentPath);
      if (!norm) return;
      disabled.add(norm);
      if (norm.endsWith("/SKILL.md")) {
        disabled.add(normalizePath(norm.slice(0, -"/SKILL.md".length)));
      } else {
        disabled.add(`${norm}/SKILL.md`);
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[\[skills\.config\]\]\s*(?:#.*)?$/.test(trimmed)) {
        flush();
        inSkillsConfig = true;
        currentPath = "";
        currentEnabled = "";
        continue;
      }
      if (/^\[/.test(trimmed)) {
        flush();
        inSkillsConfig = false;
        currentPath = "";
        currentEnabled = "";
        continue;
      }
      if (!inSkillsConfig) continue;
      const pathMatch = /^\s*path\s*=\s*(.+?)\s*(?:#.*)?$/.exec(line);
      if (pathMatch) {
        currentPath = stripTomlQuotes(pathMatch[1]);
        continue;
      }
      const enabledMatch = /^\s*enabled\s*=\s*(true|false)\s*(?:#.*)?$/i.exec(line);
      if (enabledMatch) {
        currentEnabled = enabledMatch[1].toLowerCase();
      }
    }
    flush();
    return disabled;
  }

  function toggleCodexConfigSkillEntry(tomlContent, skillPath, enabled) {
    const normSkillDir = normalizePath(skillPath).replace(/\/SKILL\.md$/, "");
    if (!normSkillDir) return String(tomlContent ?? "");
    const targetFile = `${normSkillDir}/SKILL.md`;
    const matchesTarget = (candidate) => {
      const normCandidate = normalizePath(candidate);
      return normCandidate === normSkillDir || normCandidate === targetFile;
    };

    const lines = String(tomlContent ?? "").split(/\r?\n/);
    const blocks = [];
    let currentBlock = null;

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^\[\[skills\.config\]\]\s*(?:#.*)?$/.test(trimmed)) {
        currentBlock = { isSkillConfig: true, lines: [line] };
        blocks.push(currentBlock);
        continue;
      }
      if (/^\[/.test(trimmed)) {
        currentBlock = { isSkillConfig: false, lines: [line] };
        blocks.push(currentBlock);
        continue;
      }
      if (!currentBlock) {
        currentBlock = { isSkillConfig: false, lines: [line] };
        blocks.push(currentBlock);
      } else {
        currentBlock.lines.push(line);
      }
    }

    let foundMatch = false;
    const outputBlocks = [];

    for (const block of blocks) {
      if (!block.isSkillConfig) {
        outputBlocks.push(block.lines);
        continue;
      }
      let blockPath = "";
      let enabledLineIndex = -1;
      for (let i = 0; i < block.lines.length; i += 1) {
        const pathMatch = /^\s*path\s*=\s*(.+?)\s*(?:#.*)?$/.exec(block.lines[i]);
        if (pathMatch) {
          blockPath = stripTomlQuotes(pathMatch[1]);
        }
        if (/^\s*enabled\s*=\s*(?:true|false)\s*(?:#.*)?$/i.test(block.lines[i])) {
          enabledLineIndex = i;
        }
      }
      if (!matchesTarget(blockPath)) {
        outputBlocks.push(block.lines);
        continue;
      }
      foundMatch = true;
      if (enabled) {
        // Removing the disabled entry restores Codex discovery cleanly.
        continue;
      }
      const nextLines = block.lines.slice();
      if (enabledLineIndex >= 0) {
        nextLines[enabledLineIndex] = "enabled = false";
      } else {
        nextLines.push("enabled = false");
      }
      outputBlocks.push(nextLines);
    }

    let joined = outputBlocks.flat().join("\n");
    if (!enabled && !foundMatch) {
      const suffix = `[[skills.config]]\npath = "${escapeTomlBasicString(targetFile)}"\nenabled = false`;
      const trimmedEnd = joined.replace(/\s+$/, "");
      joined = trimmedEnd ? `${trimmedEnd}\n\n${suffix}\n` : `${suffix}\n`;
    } else if (joined.trim()) {
      joined = `${joined.replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "")}\n`;
    } else {
      joined = "";
    }
    return joined;
  }

  function isSkillDisabledInCodex(skill, disabledSet) {
    if (!skill || !disabledSet || disabledSet.size === 0) return false;
    const norm = normalizePath(skill.path);
    if (!norm) return false;
    return disabledSet.has(norm) || disabledSet.has(`${norm}/SKILL.md`);
  }

  function computeSkillBudgetStats(skills, disabledSet = new Set()) {
    const bySource = { user: 0, builtin: 0, extra: 0 };
    let totalCount = 0;
    let enabledCount = 0;
    let disabledCount = 0;
    let totalDescChars = 0;
    let over100Count = 0;

    for (const skill of Array.isArray(skills) ? skills : []) {
      if (!skill || (skill.source === "disabled" && !skill.path)) continue;
      totalCount += 1;
      if (Object.prototype.hasOwnProperty.call(bySource, skill.source)) {
        bySource[skill.source] += 1;
      }
      const codexDisabled = isSkillDisabledInCodex(skill, disabledSet);
      if (codexDisabled) {
        disabledCount += 1;
        continue;
      }
      enabledCount += 1;
      const len = charLength(skill.description || "");
      totalDescChars += len;
      if (len > RECOMMENDED_DESCRIPTION_CHARS) {
        over100Count += 1;
      }
    }

    const skillsPercent = Math.min(100, Math.round((enabledCount / MAX_ACTIVE_SKILLS) * 100));
    const charsPercent = Math.min(100, Math.round((totalDescChars / MAX_DESCRIPTION_CHARS) * 100));

    return {
      totalCount,
      enabledCount,
      disabledCount,
      totalDescChars,
      over100Count,
      maxSkills: MAX_ACTIVE_SKILLS,
      maxChars: MAX_DESCRIPTION_CHARS,
      recommendedDescChars: RECOMMENDED_DESCRIPTION_CHARS,
      skillsPercent,
      charsPercent,
      bySource,
    };
  }

  async function apiRequest(url, options = {}) {
    if (typeof requestJson === "function") {
      return requestJson(url, options);
    }
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(url, { credentials: "same-origin", ...options, headers });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      throw new Error(payload?.error || payload?.message || text || `HTTP ${response.status}`);
    }
    return payload;
  }

  function setManagerStatus(message = "", tone = "muted") {
    const el = $("skill-agent-mgr-status");
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.hidden = !message;
  }

  function setSkillCatalogStatus(message = "", tone = "muted") {
    const el = $("skill-catalog-status");
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.hidden = !message;
  }

  function readSavedProfileRoles() {
    try {
      const raw = window.localStorage.getItem(PROFILE_ROLE_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeSavedProfileRole(profileId, role) {
    if (!profileId) return;
    try {
      const roles = readSavedProfileRoles();
      if (role) {
        roles[profileId] = role;
      } else {
        delete roles[profileId];
      }
      window.localStorage.setItem(PROFILE_ROLE_STORAGE_KEY, JSON.stringify(roles));
    } catch {}
  }

  function profileRole(profileId) {
    const roles = readSavedProfileRoles();
    return COLLAB_ROLE_LABELS[roles[profileId]] ? roles[profileId] : "executor";
  }

  function profilePresetDisplay(profile) {
    const type = String(profile?.agent_type || "codex").toLowerCase();
    const list = type === "claude" ? mgrState.claudePresets : mgrState.codexPresets;
    const selector = String(profile?.preset_selector || "").trim();
    const match = String(profile?.preset_match || "id").trim();
    if (!selector) return "未指定";
    let found = null;
    if (match === "id") {
      found = list.find((p) => p.id === selector);
    } else if (match === "exact_name") {
      found = list.find((p) => String(p.name || "").trim().toLowerCase() === selector.toLowerCase());
    } else {
      const exact = list.filter((p) => String(p.name || "").trim().toLowerCase() === selector.toLowerCase());
      if (exact.length === 1) found = exact[0];
      else {
        const partial = list.filter((p) => String(p.name || "").trim().toLowerCase().includes(selector.toLowerCase()));
        if (partial.length === 1) found = partial[0];
      }
    }
    return found ? `${found.name}${found.model ? ` (${found.model})` : ""}` : `${selector} (${match})`;
  }

  function sessionsForProfile(profile) {
    const ownerKey = `terminal-agent-profile:${String(profile?.id || "").trim()}`;
    return mgrState.terminalSessions.filter(
      (s) => s?.origin === "agent" && s?.owner_key === ownerKey,
    );
  }

  function boundProfilesBySkill() {
    const map = new Map();
    for (const profile of mgrState.profiles) {
      const skillName = String(profile?.skill_name || "").trim();
      if (!skillName) continue;
      if (!map.has(skillName)) map.set(skillName, []);
      map.get(skillName).push(profile);
    }
    return map;
  }

  function switchSubview(subview) {
    mgrState.subview = subview;
    const tabs = document.querySelectorAll("#skill-agent-subview-tabs .tab-button");
    tabs.forEach((btn) => {
      const active = btn.dataset.skillAgentSubview === subview;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    const profilesSec = $("skill-agent-profiles-section");
    const skillsSec = $("skill-catalog-management-section");
    if (profilesSec) profilesSec.hidden = subview === "skills";
    if (skillsSec) skillsSec.hidden = subview === "profiles";
  }

  function renderProfilesSection() {
    const grid = $("skill-agent-profiles-grid");
    const countEl = $("skill-agent-profiles-count");
    if (countEl) countEl.textContent = `${mgrState.profiles.length} 个`;
    if (!grid) return;
    grid.replaceChildren();

    if (mgrState.profiles.length === 0) {
      const empty = document.createElement("div");
      empty.className = "inline-status";
      empty.dataset.tone = "muted";
      empty.textContent = "暂无技能体模板，点击「新建技能体」创建一个吧。";
      grid.append(empty);
      return;
    }

    for (const profile of mgrState.profiles) {
      const isNative = String(profile?.agent_type || "").toLowerCase() === "native";
      const roleKey = profileRole(profile.id);
      const activeSessions = sessionsForProfile(profile);

      const card = document.createElement("article");
      card.className = "skill-agent-profile-card";
      if (isNative) card.classList.add("is-legacy");

      const head = document.createElement("div");
      head.className = "skill-agent-profile-head";
      const titleGroup = document.createElement("div");
      const title = document.createElement("strong");
      title.textContent = profile.name;
      const idLine = document.createElement("div");
      idLine.className = "meta-text mono-text";
      idLine.textContent = profile.id;
      titleGroup.append(title, idLine);

      const badges = document.createElement("div");
      badges.className = "skill-agent-badges";
      const typeBadge = document.createElement("span");
      typeBadge.className = "skill-agent-badge";
      typeBadge.textContent = isNative ? "已迁移 native" : (profile.agent_type === "claude" ? "Claude" : "Codex");
      const roleBadge = document.createElement("span");
      roleBadge.className = "skill-agent-badge is-accent";
      roleBadge.textContent = COLLAB_ROLE_LABELS[roleKey] || "🚀 执行者";
      badges.append(typeBadge, roleBadge);
      if (activeSessions.length > 0) {
        const liveBadge = document.createElement("span");
        liveBadge.className = "skill-agent-badge is-ok";
        liveBadge.textContent = `${activeSessions.length} 个运行中`;
        badges.append(liveBadge);
      }
      head.append(titleGroup, badges);

      const desc = document.createElement("p");
      desc.className = "meta-text";
      desc.style.margin = "0";
      desc.textContent = profile.description || "暂无说明";

      const metaList = document.createElement("div");
      metaList.className = "skill-agent-meta-list";
      metaList.innerHTML = "";
      for (const [label, value] of [
        ["预设", profilePresetDisplay(profile)],
        ["核心 Skill", profile.skill_name ? `$${profile.skill_name}` : "未绑定"],
        ["工作目录", profile.cwd || "-"],
        ["终端名称", profile.terminal_name || profile.name],
      ]) {
        const row = document.createElement("div");
        row.className = "skill-agent-meta-row";
        const keySpan = document.createElement("span");
        keySpan.className = "muted-text";
        keySpan.textContent = label;
        const valSpan = document.createElement("code");
        valSpan.className = "mono-text";
        valSpan.textContent = value;
        row.append(keySpan, valSpan);
        metaList.append(row);
      }

      const actions = document.createElement("div");
      actions.className = "toolbar";

      if (isNative) {
        const harnessLink = document.createElement("a");
        harnessLink.className = "button primary";
        harnessLink.href = "/agent";
        harnessLink.textContent = "在 Harness 打开";
        actions.append(harnessLink);
      } else {
        const launchLink = document.createElement("a");
        launchLink.className = "button primary";
        launchLink.href = `/terminal?agent_profile=${encodeURIComponent(profile.id)}`;
        launchLink.textContent = "启动终端";

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "button secondary";
        editBtn.textContent = "编辑";
        editBtn.addEventListener("click", () => openProfileDialog(profile, { copy: false }));

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "button secondary";
        copyBtn.textContent = "复制";
        copyBtn.addEventListener("click", () => openProfileDialog(profile, { copy: true }));

        const syncCollabBtn = document.createElement("button");
        syncCollabBtn.type = "button";
        syncCollabBtn.className = "button secondary";
        syncCollabBtn.textContent = "注册到协作";
        syncCollabBtn.addEventListener("click", () => {
          syncProfileToCollaboration(profile, syncCollabBtn).catch((err) =>
            setManagerStatus(err.message, "warn"),
          );
        });

        const deleteBtn = document.createElement("button");
        deleteBtn.type = "button";
        deleteBtn.className = "button secondary danger";
        deleteBtn.textContent = "删除";
        deleteBtn.addEventListener("click", () => {
          deleteProfile(profile).catch((err) => setManagerStatus(err.message, "warn"));
        });

        actions.append(launchLink, editBtn, copyBtn, syncCollabBtn, deleteBtn);
      }

      if (activeSessions.length > 0) {
        const openRunning = document.createElement("a");
        openRunning.className = "button secondary";
        const latest = activeSessions[0];
        openRunning.href = `/terminal?${new URLSearchParams({ path: latest.path || "", session: latest.id })}`;
        openRunning.textContent = `进入运行会话 (${latest.id})`;
        actions.append(openRunning);
      }

      card.append(head, desc, metaList, actions);
      grid.append(card);
    }
  }

  function renderBudgetDashboard() {
    const stats = computeSkillBudgetStats(mgrState.skills, mgrState.disabledSkillPaths);
    if ($("skill-stat-total")) {
      $("skill-stat-total").textContent = `${stats.totalCount} (用户 ${stats.bySource.user} / 内置 ${stats.bySource.builtin} / 扩展 ${stats.bySource.extra})`;
    }
    if ($("skill-stat-enabled")) {
      $("skill-stat-enabled").textContent = `${stats.enabledCount} / ${stats.maxSkills} (${stats.skillsPercent}%)`;
      $("skill-stat-enabled").dataset.warn = stats.enabledCount > stats.maxSkills ? "true" : "false";
    }
    if ($("skill-stat-desc-chars")) {
      $("skill-stat-desc-chars").textContent = `${stats.totalDescChars.toLocaleString()} / ${stats.maxChars.toLocaleString()} (${stats.charsPercent}%)`;
      $("skill-stat-desc-chars").dataset.warn = stats.totalDescChars > stats.maxChars ? "true" : "false";
    }
    if ($("skill-budget-progress-bar")) {
      const bar = $("skill-budget-progress-bar");
      bar.style.width = `${stats.charsPercent}%`;
      bar.dataset.tone = stats.charsPercent >= 95 ? "danger" : stats.charsPercent >= 80 ? "warn" : "ok";
    }
    if ($("skill-stat-over100")) {
      $("skill-stat-over100").textContent = `${stats.over100Count} 项`;
      $("skill-stat-over100").dataset.warn = stats.over100Count > 0 ? "true" : "false";
    }
  }

  function filteredSkills() {
    const q = mgrState.searchQuery.trim().toLowerCase();
    const filter = mgrState.filterKind;
    const bindings = boundProfilesBySkill();

    return mgrState.skills.filter((skill) => {
      if (skill.source === "disabled" && !skill.path) return false;
      const codexDisabled = isSkillDisabledInCodex(skill, mgrState.disabledSkillPaths);
      const descLen = charLength(skill.description || "");
      const isBound = (bindings.get(skill.name) || []).length > 0;

      if (filter === "enabled" && codexDisabled) return false;
      if (filter === "disabled" && !codexDisabled) return false;
      if (filter === "user" && skill.source !== "user") return false;
      if (filter === "builtin" && skill.source !== "builtin") return false;
      if (filter === "extra" && skill.source !== "extra") return false;
      if (filter === "over100" && (codexDisabled || descLen <= RECOMMENDED_DESCRIPTION_CHARS)) return false;
      if (filter === "bound" && !isBound) return false;

      if (!q) return true;
      return (
        String(skill.name || "").toLowerCase().includes(q)
        || String(skill.description || "").toLowerCase().includes(q)
        || String(skill.path || "").toLowerCase().includes(q)
      );
    });
  }

  function renderSkillsTable() {
    renderBudgetDashboard();
    const tbody = $("skill-catalog-tbody");
    if (!tbody) return;
    tbody.replaceChildren();

    const rows = filteredSkills();
    const bindings = boundProfilesBySkill();

    if (rows.length === 0) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.colSpan = 5;
      td.className = "settings-value muted-text";
      td.textContent = "没有匹配的技能条目。";
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const skill of rows) {
      const tr = document.createElement("tr");
      const codexDisabled = isSkillDisabledInCodex(skill, mgrState.disabledSkillPaths);
      const descLen = charLength(skill.description || "");
      const boundProfiles = bindings.get(skill.name) || [];

      // Col 1: Codex enable toggle
      const tdToggle = document.createElement("td");
      const label = document.createElement("label");
      label.className = "skill-toggle-label";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = !codexDisabled;
      checkbox.title = codexDisabled
        ? "当前已在 ~/.codex/config.toml 禁用，勾选以启用"
        : "当前已启用，取消勾选将写入 [[skills.config]] enabled = false";
      checkbox.addEventListener("change", () => {
        checkbox.disabled = true;
        toggleCodexSkill(skill, checkbox.checked)
          .catch((error) => {
            checkbox.checked = !checkbox.checked;
            setSkillCatalogStatus(error.message, "warn");
          })
          .finally(() => {
            checkbox.disabled = false;
          });
      });
      const stateText = document.createElement("span");
      stateText.className = codexDisabled ? "muted-text" : "";
      stateText.textContent = codexDisabled ? "已禁用" : "启用";
      label.append(checkbox, stateText);
      tdToggle.append(label);

      // Col 2: Name + source + bound badge
      const tdName = document.createElement("td");
      const nameWrap = document.createElement("div");
      nameWrap.className = "skill-name-cell";
      const nameStrong = document.createElement("strong");
      nameStrong.className = "mono-text";
      nameStrong.textContent = skill.name;
      const metaRow = document.createElement("div");
      metaRow.className = "skill-agent-badges";
      const srcBadge = document.createElement("span");
      srcBadge.className = "skill-agent-badge";
      srcBadge.textContent = skill.source === "user" ? "用户" : skill.source === "builtin" ? "内置" : "扩展";
      metaRow.append(srcBadge);
      if (boundProfiles.length > 0) {
        const boundBadge = document.createElement("span");
        boundBadge.className = "skill-agent-badge is-ok";
        boundBadge.textContent = `绑定 ${boundProfiles.length} 技能体`;
        boundBadge.title = boundProfiles.map((p) => p.name).join("、");
        metaRow.append(boundBadge);
      }
      if (skill.disabled) {
        const agentDisabled = document.createElement("span");
        agentDisabled.className = "skill-agent-badge is-warn";
        agentDisabled.textContent = "Agent 禁用";
        metaRow.append(agentDisabled);
      }
      nameWrap.append(nameStrong, metaRow);
      tdName.append(nameWrap);

      // Col 3: Description + char budget badge
      const tdDesc = document.createElement("td");
      const descText = document.createElement("div");
      descText.className = "skill-desc-preview";
      descText.textContent = skill.description || "（无 description）";
      const lenBadge = document.createElement("span");
      lenBadge.className = descLen > RECOMMENDED_DESCRIPTION_CHARS
        ? "skill-agent-badge is-warn"
        : "skill-agent-badge";
      lenBadge.textContent = descLen > RECOMMENDED_DESCRIPTION_CHARS
        ? `${descLen} 字 · 超 ${RECOMMENDED_DESCRIPTION_CHARS}`
        : `${descLen} 字`;
      tdDesc.append(descText, lenBadge);

      // Col 4: Path
      const tdPath = document.createElement("td");
      tdPath.className = "mono-text skill-path-cell";
      tdPath.title = skill.path || "";
      tdPath.textContent = skill.path || "-";

      // Col 5: Actions
      const tdActions = document.createElement("td");
      const actions = document.createElement("div");
      actions.className = "toolbar";

      const editMdBtn = document.createElement("button");
      editMdBtn.type = "button";
      editMdBtn.className = "mini-button accent";
      editMdBtn.textContent = "SKILL.md";
      editMdBtn.addEventListener("click", () => {
        openSkillMarkdownDialog(skill).catch((err) => setSkillCatalogStatus(err.message, "warn"));
      });

      const copyInvokeBtn = document.createElement("button");
      copyInvokeBtn.type = "button";
      copyInvokeBtn.className = "mini-button";
      copyInvokeBtn.textContent = "复制 $指令";
      copyInvokeBtn.addEventListener("click", async () => {
        const text = `$${skill.name}`;
        try {
          await navigator.clipboard?.writeText(text);
          setSkillCatalogStatus(`已复制 ${text}`, "ok");
        } catch {
          setSkillCatalogStatus(`请手动复制：${text}`, "info");
        }
      });

      const newProfileBtn = document.createElement("button");
      newProfileBtn.type = "button";
      newProfileBtn.className = "mini-button";
      newProfileBtn.textContent = "建技能体";
      newProfileBtn.addEventListener("click", () => {
        openProfileDialog({
          agent_type: "codex",
          skill_name: skill.name,
          name: skill.name,
          terminal_name: skill.name,
          cwd: "/home/codes",
          project_path: "/home/codes",
          preset_match: "id",
          preset_selector: mgrState.codexPresets[0]?.id || "",
          description: String(skill.description || "").slice(0, 240),
          initial_task: `请使用 $${skill.name} 技能等待并处理用户任务。`,
        }, { copy: true });
      });

      actions.append(editMdBtn, copyInvokeBtn, newProfileBtn);
      tdActions.append(actions);

      tr.append(tdToggle, tdName, tdDesc, tdPath, tdActions);
      tbody.append(tr);
    }
  }

  async function toggleCodexSkill(skill, enabled) {
    setSkillCatalogStatus(
      `${enabled ? "正在启用" : "正在禁用"} ${skill.name}…`,
      "info",
    );
    const freshConfig = await apiRequest("/api/settings/config-file?key=codex_config");
    const nextContent = toggleCodexConfigSkillEntry(freshConfig.content || "", skill.path, enabled);
    const saved = await apiRequest("/api/settings/config-file", {
      method: "PUT",
      body: JSON.stringify({ key: "codex_config", content: nextContent }),
    });
    mgrState.codexConfigContent = saved.content || nextContent;
    mgrState.codexConfigExists = Boolean(saved.exists);
    mgrState.disabledSkillPaths = parseCodexConfigDisabledSkills(mgrState.codexConfigContent);
    if (typeof state === "object" && state) {
      state.settingsConfigFileLoaded = false;
    }
    renderSkillsTable();
    setSkillCatalogStatus(
      `已${enabled ? "启用" : "禁用"} ${skill.name}（已更新 ${saved.display_path || "~/.codex/config.toml"}）。`,
      "ok",
    );
  }

  async function syncProfileToCollaboration(profile, buttonEl) {
    if (buttonEl) buttonEl.disabled = true;
    try {
      const roleKey = profileRole(profile.id);
      const agentId = `profile-${String(profile.id || "").replace(/[^A-Za-z0-9._-]+/g, "-")}`.slice(0, 96);
      await apiRequest("/api/collaboration/agents", {
        method: "POST",
        body: JSON.stringify({
          agent_id: agentId,
          name: profile.name,
          platform: profile.agent_type || "codex",
          capabilities: [
            `role:${roleKey}`,
            profile.skill_name ? `skill:${profile.skill_name}` : "",
            profile.preset_selector ? `preset:${profile.preset_selector}` : "",
          ].filter(Boolean),
          session_id: "",
        }),
      });
      setManagerStatus(`已将技能体「${profile.name}」注册到协作中心 (${agentId})。`, "ok");
      if (typeof showToast === "function") {
        showToast(`已注册到协作中心：${profile.name}`, "ok", 3000);
      }
    } finally {
      if (buttonEl) buttonEl.disabled = false;
    }
  }

  async function deleteProfile(profile) {
    if (!window.confirm(`确定删除技能体「${profile.name}」(${profile.id}) 吗？`)) return;
    await apiRequest(`/api/agent/terminal-profiles/${encodeURIComponent(profile.id)}`, {
      method: "DELETE",
    });
    writeSavedProfileRole(profile.id, "");
    setManagerStatus(`已删除技能体「${profile.name}」。`, "ok");
    await loadSkillAgentManager({ quiet: true });
  }

  function populateProfileDialogPresets(agentType, selectedSelector = "", presetMatch = "id") {
    const select = $("skill-agent-profile-dialog-preset-select");
    if (!select) return;
    const list = agentType === "claude" ? mgrState.claudePresets : mgrState.codexPresets;
    select.replaceChildren();
    const customOpt = document.createElement("option");
    customOpt.value = "";
    customOpt.textContent = "— 自定义或从下方选择 —";
    select.append(customOpt);
    for (const preset of list) {
      const opt = document.createElement("option");
      opt.value = preset.id;
      opt.textContent = `${preset.name || preset.id}${preset.model ? ` (${preset.model})` : ""}`;
      select.append(opt);
    }
    if (presetMatch === "id" && selectedSelector && list.some((p) => p.id === selectedSelector)) {
      select.value = selectedSelector;
    } else if (selectedSelector) {
      const matched = list.find(
        (p) => String(p.name || "").trim().toLowerCase() === selectedSelector.toLowerCase(),
      );
      if (matched) select.value = matched.id;
    }
  }

  function populateProfileDialogSkills(selectedSkill = "", filterText = "", { preserveSelection = false } = {}) {
    const select = $("skill-agent-profile-dialog-skill");
    if (!select) return;
    const q = filterText.trim().toLowerCase();
    const visible = mgrState.skills.filter(
      (s) => !(s.source === "disabled" && !s.path)
        && (!q || String(s.name || "").toLowerCase().includes(q) || String(s.description || "").toLowerCase().includes(q)),
    );
    const currentValue = preserveSelection ? (select.value || selectedSkill) : selectedSkill;
    select.replaceChildren();
    for (const skill of visible) {
      const opt = document.createElement("option");
      opt.value = skill.name;
      opt.textContent = `${skill.name} (${skill.source})`;
      select.append(opt);
    }
    if (currentValue && ![...select.options].some((o) => o.value === currentValue)) {
      const extraOpt = document.createElement("option");
      extraOpt.value = currentValue;
      extraOpt.textContent = `${currentValue} (自定义/未扫描到)`;
      select.prepend(extraOpt);
    }
    if (currentValue) select.value = currentValue;
  }

  function openProfileDialog(profile = null, { copy = false } = {}) {
    const dialog = $("skill-agent-profile-dialog");
    if (!dialog) return;
    const isEdit = Boolean(profile && profile.id && !copy);
    mgrState.editingProfileId = isEdit ? profile.id : "";

    const agentType = String(profile?.agent_type || "codex").toLowerCase() === "claude" ? "claude" : "codex";
    const presetMatch = profile?.preset_match || "id";
    const presetSelector = profile?.preset_selector || (mgrState.codexPresets[0]?.id || "");
    const baseName = profile?.name || "";

    $("skill-agent-profile-dialog-title").textContent = isEdit ? "编辑技能体" : "新建技能体";
    $("skill-agent-profile-dialog-id").value = isEdit ? profile.id : "";
    $("skill-agent-profile-dialog-id").readOnly = isEdit;
    $("skill-agent-profile-dialog-name").value = copy && baseName ? `${baseName}_copy` : baseName;
    $("skill-agent-profile-dialog-type").value = agentType;
    $("skill-agent-profile-dialog-role").value = profile?.id ? profileRole(profile.id) : "executor";
    $("skill-agent-profile-dialog-preset-match").value = presetMatch;
    $("skill-agent-profile-dialog-preset-selector").value = presetSelector;
    $("skill-agent-profile-dialog-cwd").value = profile?.cwd || (typeof state === "object" && state?.workspaceDir) || "/home/codes";
    $("skill-agent-profile-dialog-project").value = profile?.project_path || profile?.cwd || (typeof state === "object" && state?.workspaceDir) || "/home/codes";
    const terminalNameEl = $("skill-agent-profile-dialog-terminal-name");
    terminalNameEl.value = copy && profile?.terminal_name
      ? `${profile.terminal_name}_copy`
      : (profile?.terminal_name || baseName);
    delete terminalNameEl.dataset.userEdited;
    $("skill-agent-profile-dialog-description").value = profile?.description || "";
    $("skill-agent-profile-dialog-task").value = profile?.initial_task || "";
    if ($("skill-agent-profile-dialog-skill-filter")) {
      $("skill-agent-profile-dialog-skill-filter").value = "";
    }
    populateProfileDialogPresets(agentType, presetSelector, presetMatch);
    populateProfileDialogSkills(profile?.skill_name || (mgrState.skills[0]?.name || ""), "", { preserveSelection: false });

    const statusEl = $("skill-agent-profile-dialog-status");
    if (statusEl) {
      statusEl.textContent = "";
      statusEl.hidden = true;
    }
    dialog.showModal();
    $("skill-agent-profile-dialog-name").focus();
  }

  async function saveProfileFromDialog(event) {
    event.preventDefault();
    const statusEl = $("skill-agent-profile-dialog-status");
    const submitBtn = $("skill-agent-profile-dialog-save");
    const isEdit = Boolean(mgrState.editingProfileId);
    const idValue = $("skill-agent-profile-dialog-id").value.trim();
    const roleValue = $("skill-agent-profile-dialog-role").value;

    const payload = {
      id: isEdit ? mgrState.editingProfileId : idValue,
      name: $("skill-agent-profile-dialog-name").value.trim(),
      agent_type: $("skill-agent-profile-dialog-type").value,
      description: $("skill-agent-profile-dialog-description").value.trim(),
      preset_selector: $("skill-agent-profile-dialog-preset-selector").value.trim(),
      preset_match: $("skill-agent-profile-dialog-preset-match").value,
      cwd: $("skill-agent-profile-dialog-cwd").value.trim(),
      project_path: $("skill-agent-profile-dialog-project").value.trim(),
      skill_name: $("skill-agent-profile-dialog-skill").value.trim(),
      initial_task: $("skill-agent-profile-dialog-task").value.trim(),
      terminal_name: $("skill-agent-profile-dialog-terminal-name").value.trim(),
    };

    if (submitBtn) submitBtn.disabled = true;
    try {
      const saved = await apiRequest(
        isEdit
          ? `/api/agent/terminal-profiles/${encodeURIComponent(mgrState.editingProfileId)}`
          : "/api/agent/terminal-profiles",
        {
          method: isEdit ? "PUT" : "POST",
          body: JSON.stringify(payload),
        },
      );
      writeSavedProfileRole(saved.id, roleValue);
      $("skill-agent-profile-dialog")?.close();
      setManagerStatus(`技能体「${saved.name}」已保存。`, "ok");
      await loadSkillAgentManager({ quiet: true });
    } catch (error) {
      if (statusEl) {
        statusEl.textContent = error.message;
        statusEl.dataset.tone = "warn";
        statusEl.hidden = false;
      }
    } finally {
      if (submitBtn) submitBtn.disabled = false;
    }
  }

  function updateSkillMarkdownBudgetHint(content) {
    const hint = $("skill-markdown-budget-hint");
    if (!hint) return;
    const desc = parseSkillFrontmatterDescription(content);
    const len = charLength(desc);
    hint.dataset.tone = len > RECOMMENDED_DESCRIPTION_CHARS ? "warn" : "ok";
    hint.textContent = desc
      ? `Frontmatter description 当前长度：${len} / ${RECOMMENDED_DESCRIPTION_CHARS} 字符${len > RECOMMENDED_DESCRIPTION_CHARS ? "（建议精简以节省 2% skills 上下文预算）" : "（符合建议预算）"}`
      : "未检测到 frontmatter description 字段，建议补充 100 字符以内触发描述。";
  }

  async function openSkillMarkdownDialog(skill) {
    const dialog = $("skill-markdown-editor-dialog");
    if (!dialog) return;
    const baseDir = (typeof state === "object" && state?.workspaceDir) || "/home/codes";
    const absSkillMd = `${normalizePath(skill.path)}/SKILL.md`;
    const relPath = relativePathFromBase(baseDir, absSkillMd);

    mgrState.editingSkill = skill;
    mgrState.editingSkillRelPath = relPath;

    $("skill-markdown-editor-title").textContent = `编辑 ${skill.name}/SKILL.md`;
    $("skill-markdown-file-path").textContent = `${absSkillMd} (相对路径: ${relPath})`;
    $("skill-markdown-editor-textarea").value = "";
    $("skill-markdown-editor-textarea").disabled = true;
    $("skill-markdown-editor-save").disabled = true;

    const statusEl = $("skill-markdown-editor-status");
    if (statusEl) {
      statusEl.textContent = "正在读取 SKILL.md…";
      statusEl.dataset.tone = "info";
      statusEl.hidden = false;
    }
    dialog.showModal();
    await reloadCurrentSkillMarkdown();
  }

  async function reloadCurrentSkillMarkdown() {
    const statusEl = $("skill-markdown-editor-status");
    const textarea = $("skill-markdown-editor-textarea");
    const saveBtn = $("skill-markdown-editor-save");
    if (!mgrState.editingSkillRelPath || !textarea) return;
    try {
      const fileData = await apiRequest(`/api/file?path=${encodeURIComponent(mgrState.editingSkillRelPath)}`);
      textarea.value = fileData.content || "";
      textarea.disabled = !fileData.editable;
      if (saveBtn) saveBtn.disabled = !fileData.editable;
      updateSkillMarkdownBudgetHint(textarea.value);
      if (statusEl) {
        statusEl.textContent = fileData.editable
          ? `已加载 (${fileData.size} 字节)`
          : (fileData.message || "该文件当前不可编辑。");
        statusEl.dataset.tone = fileData.editable ? "ok" : "warn";
        statusEl.hidden = false;
      }
    } catch (error) {
      textarea.disabled = true;
      if (saveBtn) saveBtn.disabled = true;
      if (statusEl) {
        statusEl.textContent = `无法通过文件接口读取（请检查系统工作目录访问范围）：${error.message}`;
        statusEl.dataset.tone = "warn";
        statusEl.hidden = false;
      }
    }
  }

  async function saveCurrentSkillMarkdown() {
    const statusEl = $("skill-markdown-editor-status");
    const textarea = $("skill-markdown-editor-textarea");
    const saveBtn = $("skill-markdown-editor-save");
    if (!mgrState.editingSkillRelPath || !textarea) return;
    if (saveBtn) saveBtn.disabled = true;
    if (statusEl) {
      statusEl.textContent = "正在保存 SKILL.md…";
      statusEl.dataset.tone = "info";
      statusEl.hidden = false;
    }
    try {
      await apiRequest("/api/file", {
        method: "PUT",
        body: JSON.stringify({
          path: mgrState.editingSkillRelPath,
          content: textarea.value,
        }),
      });
      if (statusEl) {
        statusEl.textContent = "SKILL.md 已保存，正在刷新技能列表…";
        statusEl.dataset.tone = "ok";
      }
      await loadSkillAgentManager({ quiet: true });
      if (statusEl) statusEl.textContent = "SKILL.md 已保存并刷新预算统计。";
    } catch (error) {
      if (statusEl) {
        statusEl.textContent = error.message;
        statusEl.dataset.tone = "warn";
      }
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  async function loadSkillAgentManager({ quiet = false } = {}) {
    if (mgrState.loading) return;
    mgrState.loading = true;
    if (!quiet) setManagerStatus("正在加载技能体、技能目录与 Codex 配置…", "info");
    try {
      const [profilesRes, skillsRes, codexPresetsRes, claudePresetsRes, sessionsRes, codexConfigRes] =
        await Promise.all([
          apiRequest("/api/agent/terminal-profiles"),
          apiRequest("/api/agent/skills"),
          apiRequest("/api/agent/api-presets").catch(() => ({ presets: [] })),
          apiRequest("/api/auth/claude-presets").catch(() => ({ presets: [] })),
          apiRequest("/api/terminal/sessions?all=true").catch(() => ({ sessions: [] })),
          apiRequest("/api/settings/config-file?key=codex_config").catch(() => ({
            content: "",
            exists: false,
            display_path: "~/.codex/config.toml",
          })),
        ]);

      mgrState.profiles = Array.isArray(profilesRes?.profiles) ? profilesRes.profiles : [];
      mgrState.skills = Array.isArray(skillsRes?.skills) ? skillsRes.skills : [];
      mgrState.codexPresets = Array.isArray(codexPresetsRes?.presets) ? codexPresetsRes.presets : [];
      mgrState.claudePresets = Array.isArray(claudePresetsRes?.presets) ? claudePresetsRes.presets : [];
      mgrState.terminalSessions = Array.isArray(sessionsRes?.sessions) ? sessionsRes.sessions : [];
      mgrState.codexConfigContent = String(codexConfigRes?.content || "");
      mgrState.codexConfigExists = Boolean(codexConfigRes?.exists);
      mgrState.codexConfigPath = codexConfigRes?.display_path || codexConfigRes?.path || "~/.codex/config.toml";
      mgrState.disabledSkillPaths = parseCodexConfigDisabledSkills(mgrState.codexConfigContent);
      mgrState.loadedOnce = true;

      renderProfilesSection();
      renderSkillsTable();
      if (!quiet) {
        setManagerStatus(
          `已加载 ${mgrState.profiles.length} 个技能体、${mgrState.skills.length} 个技能（配置文件：${mgrState.codexConfigPath}）。`,
          "ok",
        );
      }
    } catch (error) {
      setManagerStatus(`加载失败：${error.message}`, "warn");
    } finally {
      mgrState.loading = false;
    }
  }

  function bindSkillAgentManagerEvents() {
    $("skill-agent-mgr-refresh")?.addEventListener("click", () => {
      loadSkillAgentManager();
    });

    document.querySelectorAll("#skill-agent-subview-tabs .tab-button").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchSubview(btn.dataset.skillAgentSubview || "all");
      });
    });

    $("skill-agent-profile-create-btn")?.addEventListener("click", () => {
      openProfileDialog(null, { copy: false });
    });

    $("skill-agent-profile-dialog-close")?.addEventListener("click", () => {
      $("skill-agent-profile-dialog")?.close();
    });

    $("skill-agent-profile-dialog-type")?.addEventListener("change", (event) => {
      populateProfileDialogPresets(event.currentTarget.value, "", "id");
      const firstVal = $("skill-agent-profile-dialog-preset-select")?.options[1]?.value || "";
      if (firstVal && $("skill-agent-profile-dialog-preset-match")?.value === "id") {
        $("skill-agent-profile-dialog-preset-select").value = firstVal;
        $("skill-agent-profile-dialog-preset-selector").value = firstVal;
      }
    });

    $("skill-agent-profile-dialog-preset-select")?.addEventListener("change", (event) => {
      const presetId = event.currentTarget.value;
      if (!presetId) return;
      const agentType = $("skill-agent-profile-dialog-type")?.value || "codex";
      const matchMode = $("skill-agent-profile-dialog-preset-match")?.value || "id";
      const list = agentType === "claude" ? mgrState.claudePresets : mgrState.codexPresets;
      const preset = list.find((p) => p.id === presetId);
      if (!preset) return;
      $("skill-agent-profile-dialog-preset-selector").value =
        matchMode === "id" ? preset.id : (preset.name || preset.id);
    });

    $("skill-agent-profile-dialog-preset-match")?.addEventListener("change", () => {
      const presetId = $("skill-agent-profile-dialog-preset-select")?.value;
      if (!presetId) return;
      const agentType = $("skill-agent-profile-dialog-type")?.value || "codex";
      const matchMode = $("skill-agent-profile-dialog-preset-match")?.value || "id";
      const list = agentType === "claude" ? mgrState.claudePresets : mgrState.codexPresets;
      const preset = list.find((p) => p.id === presetId);
      if (!preset) return;
      $("skill-agent-profile-dialog-preset-selector").value =
        matchMode === "id" ? preset.id : (preset.name || preset.id);
    });

    $("skill-agent-profile-dialog-name")?.addEventListener("input", (event) => {
      const terminalNameEl = $("skill-agent-profile-dialog-terminal-name");
      if (!terminalNameEl || mgrState.editingProfileId) return;
      if (!terminalNameEl.dataset.userEdited) {
        terminalNameEl.value = event.currentTarget.value;
      }
    });

    $("skill-agent-profile-dialog-terminal-name")?.addEventListener("input", (event) => {
      event.currentTarget.dataset.userEdited = event.currentTarget.value ? "true" : "";
    });

    $("skill-agent-profile-dialog-skill-filter")?.addEventListener("input", (event) => {
      populateProfileDialogSkills(
        $("skill-agent-profile-dialog-skill")?.value || "",
        event.currentTarget.value,
        { preserveSelection: true },
      );
    });

    $("skill-agent-profile-form")?.addEventListener("submit", saveProfileFromDialog);

    $("skill-catalog-search")?.addEventListener("input", (event) => {
      mgrState.searchQuery = event.currentTarget.value || "";
      renderSkillsTable();
    });

    $("skill-catalog-filter")?.addEventListener("change", (event) => {
      mgrState.filterKind = event.currentTarget.value || "all";
      renderSkillsTable();
    });

    const filterOver100 = () => {
      if ($("skill-catalog-filter")) $("skill-catalog-filter").value = "over100";
      mgrState.filterKind = "over100";
      renderSkillsTable();
    };
    $("skill-stat-over100-card")?.addEventListener("click", filterOver100);
    $("skill-stat-over100-card")?.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        filterOver100();
      }
    });

    $("skill-catalog-sync-codex-refresh-btn")?.addEventListener("click", () => {
      loadSkillAgentManager();
    });

    $("skill-catalog-open-codex-config-btn")?.addEventListener("click", () => {
      if (typeof state === "object" && state) {
        state.settingsConfigFileKey = "codex_config";
        state.settingsConfigFileLoaded = false;
      }
      if (typeof setActiveSettingsTab === "function") {
        setActiveSettingsTab("config-files");
      }
    });

    $("skill-markdown-editor-close")?.addEventListener("click", () => {
      $("skill-markdown-editor-dialog")?.close();
    });

    $("skill-markdown-editor-reload")?.addEventListener("click", () => {
      reloadCurrentSkillMarkdown();
    });

    $("skill-markdown-editor-save")?.addEventListener("click", () => {
      saveCurrentSkillMarkdown();
    });

    $("skill-markdown-editor-textarea")?.addEventListener("input", (event) => {
      updateSkillMarkdownBudgetHint(event.currentTarget.value);
    });
  }

  const exportedHelpers = {
    parseSkillFrontmatterDescription,
    parseCodexConfigDisabledSkills,
    toggleCodexConfigSkillEntry,
    computeSkillBudgetStats,
    relativePathFromBase,
    isSkillDisabledInCodex,
  };

  if (typeof globalThis !== "undefined") {
    globalThis.WebClxSkillAgentManager = exportedHelpers;
    globalThis.loadSkillAgentManager = loadSkillAgentManager;
  }
  if (typeof module === "object" && module.exports) {
    module.exports = exportedHelpers;
  }

  function initSkillAgentManagerRuntime() {
    bindSkillAgentManagerEvents();
    const agentPanel = $("settings-panel-agent");
    if (agentPanel && !agentPanel.hidden && !mgrState.loadedOnce && !mgrState.loading) {
      loadSkillAgentManager();
    }
  }

  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", initSkillAgentManagerRuntime, { once: true });
    } else {
      initSkillAgentManagerRuntime();
    }
  }
})();
