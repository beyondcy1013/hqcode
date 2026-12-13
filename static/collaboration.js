(() => {
  "use strict";

  const AUTO_REFRESH_INTERVAL_MS = 10000;
  const ROLE_META = Object.freeze({
    super_admin: { key: "super_admin", label: "超级管理员", icon: "👑" },
    manager: { key: "manager", label: "普通管理员", icon: "🔱" },
    executor: { key: "executor", label: "执行者", icon: "🚀" },
    reviewer: { key: "reviewer", label: "复核者", icon: "🔍" },
  });
  const KIND_LABELS = Object.freeze({
    speech: "发言",
    task: "任务",
    reply: "回复",
    status: "状态",
    handoff: "交接",
    error: "异常",
  });
  const ACK_LABELS = Object.freeze({
    read: { label: "已读", cls: "" },
    accepted: { label: "已接单", cls: "ok" },
    completed: { label: "已完成", cls: "ok" },
    rejected: { label: "已拒绝", cls: "warn" },
    failed: { label: "失败", cls: "danger" },
  });

  const state = {
    currentGroupId: "",
    agents: [],
    groups: [],
    terminalSessions: [],
    terminalGroups: [],
    terminalProfiles: [],
    activeGroupDetail: null,
    activeMessages: [],
    lastForwardGroupId: "",
    knownForwardSessionIds: new Set(),
    refreshTimerId: 0,
    refreshInFlight: false,
  };

  const $ = (id) => (typeof document !== "undefined" ? document.getElementById(id) : null);

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function sanitizeCollaborationId(raw, fallback = "item") {
    const cleaned = String(raw || "")
      .trim()
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 96);
    return cleaned || fallback;
  }

  function normalizeRoleKey(role) {
    const value = String(role || "").trim().toLowerCase();
    if (["super_admin", "超级管理员"].includes(value)) return "super_admin";
    if (["manager", "普通管理员", "管理者", "管理", "planner", "计划者"].includes(value)) return "manager";
    if (["reviewer", "复核者", "复核"].includes(value)) return "reviewer";
    if (["executor", "执行者", "执行", "worker"].includes(value)) return "executor";
    return "";
  }

  function roleBadgeText(roleKey) {
    const meta = ROLE_META[normalizeRoleKey(roleKey)];
    return meta ? `${meta.icon} ${meta.label}` : "";
  }

  function extractRoleFromCapabilities(capabilities) {
    if (!Array.isArray(capabilities)) return "";
    for (const entry of capabilities) {
      const text = String(entry || "").trim();
      if (text.toLowerCase().startsWith("role:")) {
        return normalizeRoleKey(text.slice(5));
      }
    }
    return "";
  }

  function inferTerminalPlatform(session) {
    const agent = String(session?.activity_agent || "").trim().toLowerCase();
    if (!agent) return "terminal";
    if (agent.includes("codex")) return "codex";
    if (agent.includes("claude")) return "claude";
    if (agent.includes("agy") || agent.includes("antigravity")) return "agy";
    if (agent.includes("codebuddy")) return "codebuddy";
    if (agent.includes("codearts")) return "codearts";
    if (agent.includes("deepseek")) return "deepseek";
    return sanitizeCollaborationId(agent, "terminal");
  }

  function deriveProjectIdFromSessions(sessions) {
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const path = String(session?.path || session?.display_path || "").trim();
      if (!path) continue;
      const tail = path.split("/").filter(Boolean).pop();
      if (tail) return sanitizeCollaborationId(tail, "terminal-group");
    }
    return "terminal-group";
  }

  function groupTerminalSessions(sessions) {
    const byToken = new Map();
    for (const session of Array.isArray(sessions) ? sessions : []) {
      const id = String(session?.id || "").trim();
      const token = String(session?.group_token || "").trim();
      if (!id || !token) continue;
      if (!byToken.has(token)) {
        byToken.set(token, {
          token,
          name: "",
          color: "",
          members: [],
        });
      }
      const group = byToken.get(token);
      if (!group.name && session.group_name) {
        group.name = String(session.group_name).trim();
      }
      if (!group.color && /^#[0-9a-fA-F]{6}$/.test(String(session.group_color || "").trim())) {
        group.color = String(session.group_color).trim().toLowerCase();
      }
      group.members.push(session);
    }
    return [...byToken.values()]
      .filter((group) => group.members.length >= 2)
      .map((group) => {
        const sortedMembers = group.members.slice().sort(
          (a, b) => (Number(a.group_order) || 999) - (Number(b.group_order) || 999),
        );
        const owner = sortedMembers.find((m) => normalizeRoleKey(m.group_role) === "super_admin")
          || sortedMembers.find((m) => normalizeRoleKey(m.group_role) === "manager")
          || sortedMembers[0];
        return {
          ...group,
          members: sortedMembers,
          displayName: group.name || group.token,
          projectId: deriveProjectIdFromSessions(sortedMembers),
          ownerSession: owner || null,
        };
      })
      .sort((a, b) => a.displayName.localeCompare(b.displayName, "zh-Hans-CN", { numeric: true }));
  }

  function generateIdempotencyKey(prefix = "collab") {
    if (globalThis.crypto?.randomUUID) {
      return `${prefix}-${globalThis.crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  function formatUnixTimestamp(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return "";
    const ms = value < 1_000_000_000_000 ? value * 1000 : value;
    return new Date(ms).toLocaleString();
  }

  async function api(path, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const response = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers,
    });
    if (response.status === 401) {
      const next = `${window.location.pathname}${window.location.search}`;
      window.location.assign(`/login?next=${encodeURIComponent(next)}`);
      throw new Error("登录状态已过期，正在跳转到登录页…");
    }
    if (!response.ok) {
      const rawText = await response.text();
      let parsedMsg = rawText;
      try {
        const json = JSON.parse(rawText);
        if (json?.error) {
          parsedMsg = json.next_steps?.length
            ? `${json.error}（建议：${json.next_steps[0]}）`
            : json.error;
        } else if (json?.message) {
          parsedMsg = json.message;
        }
      } catch {}
      throw new Error(parsedMsg || `HTTP ${response.status}`);
    }
    const contentType = response.headers.get("content-type") || "";
    return contentType.includes("json") ? response.json() : response.text();
  }

  function setStatus(message = "", tone = "info") {
    const el = $("collab-status");
    if (!el) return;
    el.textContent = message;
    el.dataset.tone = tone;
    el.hidden = !message;
  }

  function fail(error) {
    const el = $("error");
    if (!el) return;
    const msg = error?.message || String(error || "");
    el.textContent = msg;
    el.hidden = !msg;
  }

  function clearError() {
    fail("");
  }

  function findLinkedSessionForAgent(agent) {
    if (!agent) return null;
    const sid = String(agent.session_id || "").trim();
    if (sid) {
      const matched = state.terminalSessions.find((s) => s.id === sid);
      if (matched) return matched;
    }
    const agentId = String(agent.agent_id || "").trim();
    if (agentId.startsWith("term-")) {
      const derivedId = agentId.slice(5);
      const matched = state.terminalSessions.find((s) => s.id === derivedId);
      if (matched) return matched;
    }
    return state.terminalSessions.find((s) => s.name && s.name === agent.name) || null;
  }

  function agentDisplayLabel(agentId) {
    const found = state.agents.find((a) => a.agent_id === agentId);
    if (!found) return agentId;
    return found.name && found.name !== found.agent_id
      ? `${found.name} (${found.agent_id})`
      : found.agent_id;
  }

  function updateOverviewStats() {
    if ($("collab-stat-agents")) $("collab-stat-agents").textContent = String(state.agents.length);
    if ($("collab-stat-terminals")) $("collab-stat-terminals").textContent = String(state.terminalSessions.length);
    if ($("collab-stat-terminal-groups")) $("collab-stat-terminal-groups").textContent = String(state.terminalGroups.length);
    if ($("collab-stat-groups")) $("collab-stat-groups").textContent = String(state.groups.length);
  }

  function populateQuickSourceSelect() {
    const select = $("collab-quick-source");
    if (!select) return;
    const prev = select.value;
    select.replaceChildren();
    const defaultOpt = document.createElement("option");
    defaultOpt.value = "";
    defaultOpt.textContent = "选择活动终端或技能体模板…";
    select.append(defaultOpt);

    if (state.terminalSessions.length > 0) {
      const group = document.createElement("optgroup");
      group.label = `活动终端 (${state.terminalSessions.length})`;
      for (const session of state.terminalSessions) {
        const option = document.createElement("option");
        option.value = `terminal:${session.id}`;
        const role = roleBadgeText(session.group_role);
        option.textContent = [
          session.name || session.id,
          `(${session.id})`,
          session.activity_agent || "shell",
          role,
        ].filter(Boolean).join(" · ");
        group.append(option);
      }
      select.append(group);
    }

    if (state.terminalProfiles.length > 0) {
      const group = document.createElement("optgroup");
      group.label = `技能体 Profiles (${state.terminalProfiles.length})`;
      for (const profile of state.terminalProfiles) {
        const option = document.createElement("option");
        option.value = `profile:${profile.id}`;
        option.textContent = `${profile.name} (${profile.id}) · ${profile.agent_type || "codex"} · $${profile.skill_name || ""}`;
        group.append(option);
      }
      select.append(group);
    }

    if (prev && [...select.options].some((o) => o.value === prev)) {
      select.value = prev;
    }
  }

  function populateProjectDatalist() {
    const datalist = $("collab-project-options");
    if (!datalist) return;
    const seen = new Set(["webClx"]);
    for (const group of state.groups) {
      if (group.project_id) seen.add(group.project_id);
    }
    for (const tg of state.terminalGroups) {
      if (tg.projectId) seen.add(tg.projectId);
    }
    datalist.replaceChildren();
    for (const projectId of seen) {
      const option = document.createElement("option");
      option.value = projectId;
      datalist.append(option);
    }
  }

  function populateAgentSelect(selectEl, agents, { placeholder = "请选择…", preferredValue = "", includeAllOption = false } = {}) {
    if (!selectEl) return;
    const prevValue = selectEl.value || preferredValue;
    selectEl.replaceChildren();
    if (placeholder) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = placeholder;
      selectEl.append(opt);
    }
    for (const agent of agents) {
      const opt = document.createElement("option");
      opt.value = agent.agent_id;
      const role = roleBadgeText(extractRoleFromCapabilities(agent.capabilities));
      opt.textContent = [agent.name || agent.agent_id, `(${agent.agent_id})`, agent.platform || "", role]
        .filter(Boolean)
        .join(" · ");
      selectEl.append(opt);
    }
    if (prevValue && [...selectEl.options].some((o) => o.value === prevValue)) {
      selectEl.value = prevValue;
    } else if (preferredValue && [...selectEl.options].some((o) => o.value === preferredValue)) {
      selectEl.value = preferredValue;
    } else if (!includeAllOption && selectEl.options.length > 1 && !selectEl.value) {
      selectEl.selectedIndex = 1;
    }
  }

  function renderTerminalGroups() {
    const container = $("collab-terminal-groups");
    if (!container) return;
    container.replaceChildren();
    if (state.terminalGroups.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "当前暂无多终端协作分组（在终端管理中为 2 个以上终端分配同组即可自动显示）。";
      container.append(empty);
      return;
    }

    for (const group of state.terminalGroups) {
      const item = document.createElement("div");
      item.className = "collab-item";

      const head = document.createElement("div");
      head.className = "collab-item-head";
      const titleWrap = document.createElement("div");
      titleWrap.style.display = "inline-flex";
      titleWrap.style.alignItems = "center";
      titleWrap.style.gap = "6px";
      if (group.color) {
        const dot = document.createElement("span");
        dot.className = "collab-color-dot";
        dot.style.backgroundColor = group.color;
        titleWrap.append(dot);
      }
      const title = document.createElement("strong");
      title.textContent = group.displayName;
      titleWrap.append(title);

      const syncBtn = document.createElement("button");
      syncBtn.type = "button";
      syncBtn.className = "button secondary";
      syncBtn.style.padding = "4px 10px";
      syncBtn.textContent = "同步建组";
      syncBtn.addEventListener("click", async () => {
        syncBtn.disabled = true;
        try {
          await syncTerminalGroupToCollaboration(group);
        } catch (error) {
          fail(error);
        } finally {
          syncBtn.disabled = false;
        }
      });
      head.append(titleWrap, syncBtn);

      const meta = document.createElement("div");
      meta.className = "muted";
      meta.textContent = `token: ${group.token} · 项目: ${group.projectId} · ${group.members.length} 终端`;

      const membersRow = document.createElement("div");
      membersRow.className = "collab-members-bar";
      for (const member of group.members) {
        const chip = document.createElement("span");
        chip.className = "collab-badge";
        const roleText = roleBadgeText(member.group_role) || "🚀 执行者";
        chip.textContent = `${roleText} · ${member.name || member.id}`;
        membersRow.append(chip);
      }

      item.append(head, meta, membersRow);
      container.append(item);
    }
  }

  function renderAgents() {
    const container = $("agents");
    if (!container) return;
    container.replaceChildren();
    if (state.agents.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "暂无已注册智能体。";
      container.append(empty);
      return;
    }

    for (const agent of state.agents) {
      const item = document.createElement("div");
      item.className = "collab-item";

      const head = document.createElement("div");
      head.className = "collab-item-head";
      const nameEl = document.createElement("strong");
      nameEl.textContent = agent.name || agent.agent_id;
      const badgeWrap = document.createElement("div");
      badgeWrap.className = "collab-item-actions";

      const roleKey = extractRoleFromCapabilities(agent.capabilities);
      if (roleKey) {
        const roleBadge = document.createElement("span");
        roleBadge.className = "collab-badge";
        roleBadge.textContent = roleBadgeText(roleKey);
        badgeWrap.append(roleBadge);
      }

      const linked = findLinkedSessionForAgent(agent);
      const linkBadge = document.createElement("span");
      linkBadge.className = linked ? "collab-badge ok" : "collab-badge";
      linkBadge.textContent = linked
        ? `${linked.id} · ${linked.activity_label || (linked.idle ? "闲置" : "在线")}`
        : (agent.session_id ? `${agent.session_id} (离线)` : "未关联终端");
      badgeWrap.append(linkBadge);
      head.append(nameEl, badgeWrap);

      const meta = document.createElement("div");
      meta.className = "muted mono-text";
      meta.textContent = `${agent.agent_id} · ${agent.platform || "unknown"} · ${agent.status}`;

      const actions = document.createElement("div");
      actions.className = "collab-item-actions";
      if (linked) {
        const openLink = document.createElement("a");
        openLink.className = "mini-button accent";
        openLink.href = `/terminal?${new URLSearchParams({ path: linked.path || "", session: linked.id })}`;
        openLink.textContent = "打开终端";
        actions.append(openLink);
      }
      const fillBtn = document.createElement("button");
      fillBtn.type = "button";
      fillBtn.className = "mini-button";
      fillBtn.textContent = "填入编辑";
      fillBtn.addEventListener("click", () => {
        const form = $("agent-form");
        if (!form) return;
        form.elements.agent_id.value = agent.agent_id;
        form.elements.name.value = agent.name || "";
        form.elements.platform.value = agent.platform || "";
        form.elements.session_id.value = agent.session_id || "";
        form.elements.role_hint.value = roleKey || "";
        form.elements.name.focus();
      });
      actions.append(fillBtn);

      item.append(head, meta, actions);
      container.append(item);
    }
  }

  function renderGroups() {
    const container = $("groups");
    if (!container) return;
    container.replaceChildren();
    if (state.groups.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "暂无讨论组，请创建一个或同步终端群组。";
      container.append(empty);
      return;
    }

    const sorted = state.groups.slice().sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));
    for (const group of sorted) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `collab-item ${group.group_id === state.currentGroupId ? "active" : ""}`;
      button.dataset.group = group.group_id;

      const head = document.createElement("div");
      head.className = "collab-item-head";
      const title = document.createElement("strong");
      title.textContent = group.name;
      const seq = document.createElement("span");
      seq.className = "collab-badge";
      seq.textContent = `#${group.last_sequence}`;
      head.append(title, seq);

      const meta = document.createElement("div");
      meta.className = "muted";
      const activeCount = (group.members || []).filter((m) => m.status === "active").length;
      meta.textContent = `${group.project_id} · ${activeCount} 成员 · owner: ${agentDisplayLabel(group.owner_agent_id)}`;

      button.append(head, meta);
      if (group.projection_degraded) {
        const warn = document.createElement("span");
        warn.className = "collab-badge danger";
        warn.textContent = `MD 投影降级: ${group.projection_error || "请点击重建 MD"}`;
        button.append(warn);
      }
      button.addEventListener("click", () => {
        openGroup(group.group_id).catch(fail);
      });
      container.append(button);
    }
  }

  function renderGroupMembersAndSelectors(group) {
    const membersBar = $("group-members-bar");
    if (membersBar) {
      membersBar.replaceChildren();
      const members = Array.isArray(group.members) ? group.members : [];
      membersBar.hidden = members.length === 0;
      for (const member of members) {
        const chip = document.createElement("span");
        chip.className = "collab-member-chip";
        const agentObj = state.agents.find((a) => a.agent_id === member.agent_id);
        const linked = findLinkedSessionForAgent(agentObj || { agent_id: member.agent_id });
        const roleBadge = member.role === "owner" ? "👑 owner" : member.role;
        const label = document.createElement("span");
        label.textContent = `${agentDisplayLabel(member.agent_id)} · ${roleBadge}${member.status !== "active" ? ` (${member.status})` : ""}`;
        chip.append(label);
        if (linked) {
          const termSpan = document.createElement("span");
          termSpan.className = "collab-badge ok";
          termSpan.textContent = `${linked.id}`;
          chip.append(termSpan);
        }
        if (member.status === "active") {
          const consultBtn = document.createElement("button");
          consultBtn.type = "button";
          consultBtn.className = "mini-button";
          consultBtn.title = "向该智能体单独发起咨询并落盘";
          consultBtn.textContent = "咨询";
          consultBtn.addEventListener("click", () => {
            const preset = linked?.preset_name || linked?.preset || agentObj?.preset || "";
            const agentHint = agentObj?.name || member.role || member.agent_id || "";
            const params = new URLSearchParams({
              mode: "consult",
              consult_agent: agentHint,
            });
            if (preset) params.set("preset", preset);
            if (linked?.id) params.set("session", linked.id);
            if (linked?.cwd || agentObj?.cwd) params.set("path", linked?.cwd || agentObj?.cwd);
            window.location.href = `/terminal?${params.toString()}`;
          });
          chip.append(consultBtn);
        }
        if (member.status === "active" && member.agent_id !== group.owner_agent_id) {
          const leaveBtn = document.createElement("button");
          leaveBtn.type = "button";
          leaveBtn.className = "mini-button";
          leaveBtn.title = "退出讨论组";
          leaveBtn.textContent = "退出";
          leaveBtn.addEventListener("click", async () => {
            try {
              await api(`/api/collaboration/groups/${encodeURIComponent(group.group_id)}/leave`, {
                method: "POST",
                body: JSON.stringify({ agent_id: member.agent_id }),
              });
              await openGroup(group.group_id);
            } catch (error) {
              fail(error);
            }
          });
          chip.append(leaveBtn);
        }
        membersBar.append(chip);
      }
    }

    const activeMembers = (group.members || [])
      .filter((m) => m.status === "active")
      .map((m) => state.agents.find((a) => a.agent_id === m.agent_id) || { agent_id: m.agent_id, name: m.agent_id, platform: "" });

    populateAgentSelect($("collab-join-agent-select"), state.agents, {
      placeholder: "选择要加入的智能体…",
    });

    const senderPool = activeMembers.length > 0 ? activeMembers : state.agents;
    populateAgentSelect($("collab-sender-select"), senderPool, {
      placeholder: "选择发言智能体…",
      preferredValue: group.owner_agent_id,
    });

    populateAgentSelect($("collab-active-actor"), activeMembers, {
      placeholder: "",
      preferredValue: group.owner_agent_id,
    });

    renderForwardTargets(group);
  }

  function renderForwardTargets(group) {
    const container = $("collab-forward-targets");
    const checkbox = $("collab-forward-to-terminal");
    if (!container || !checkbox) return;

    const groupId = String(group?.group_id || "");
    const sameGroup = groupId && groupId === state.lastForwardGroupId;
    const prevChecked = new Set(
      [...container.querySelectorAll("input[type=checkbox]:checked")].map((el) => el.value),
    );
    const prevKnown = sameGroup ? state.knownForwardSessionIds : new Set();

    container.replaceChildren();
    const candidates = [];
    const seenSessionIds = new Set();
    for (const member of group?.members || []) {
      if (member.status !== "active") continue;
      const agent = state.agents.find((a) => a.agent_id === member.agent_id) || { agent_id: member.agent_id };
      const linked = findLinkedSessionForAgent(agent);
      if (linked && !seenSessionIds.has(linked.id)) {
        seenSessionIds.add(linked.id);
        candidates.push({ member, agent, session: linked });
      }
    }

    state.lastForwardGroupId = groupId;
    state.knownForwardSessionIds = seenSessionIds;

    container.hidden = !checkbox.checked;
    if (candidates.length === 0) {
      const empty = document.createElement("span");
      empty.className = "muted";
      empty.textContent = "本组暂无关联活动终端（可在左侧注册智能体时填写 session_id 或使用「同步终端群组」）。";
      container.append(empty);
      return;
    }

    for (const item of candidates) {
      const label = document.createElement("label");
      label.className = "collab-forward-target-option";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.value = item.session.id;
      input.checked = sameGroup && prevKnown.has(item.session.id)
        ? prevChecked.has(item.session.id)
        : true;
      const text = document.createElement("span");
      const roleText = roleBadgeText(item.session.group_role);
      text.textContent = `${item.session.name || item.session.id} (${item.session.id})${roleText ? ` · ${roleText}` : ""}`;
      label.append(input, text);
      container.append(label);
    }
  }

  async function submitInlineAck(messageId, status) {
    const actor = $("collab-active-actor")?.value?.trim();
    if (!actor) {
      fail("请先在「快捷 ACK 身份」选择一个本组 active 成员。");
      return;
    }
    clearError();
    await api(`/api/collaboration/messages/${encodeURIComponent(messageId)}/ack`, {
      method: "POST",
      body: JSON.stringify({ agent_id: actor, status }),
    });
    setStatus(`已提交 ACK：${actor} -> ${status}`, "ok");
    await openGroup(state.currentGroupId, false);
  }

  function renderMessages(messages) {
    const container = $("messages");
    if (!container) return;
    container.replaceChildren();
    if (!Array.isArray(messages) || messages.length === 0) {
      const empty = document.createElement("div");
      empty.className = "muted";
      empty.textContent = "该讨论组暂无消息，发送第一条消息或任务吧。";
      container.append(empty);
      return;
    }

    for (const msg of messages) {
      const article = document.createElement("article");
      article.className = "message";

      const head = document.createElement("div");
      head.className = "message-head";
      const left = document.createElement("div");
      left.style.display = "flex";
      left.style.alignItems = "center";
      left.style.gap = "6px";
      left.style.flexWrap = "wrap";

      const seqAndSender = document.createElement("strong");
      seqAndSender.textContent = `#${msg.sequence} ${agentDisplayLabel(msg.sender_agent_id)}`;
      const kindBadge = document.createElement("span");
      kindBadge.className = msg.kind === "task" || msg.kind === "handoff" ? "collab-badge ok" : "collab-badge";
      kindBadge.textContent = KIND_LABELS[msg.kind] || msg.kind || "发言";
      left.append(seqAndSender, kindBadge);

      if (msg.admission === "forced") {
        const forcedBadge = document.createElement("span");
        forcedBadge.className = "collab-badge warn";
        forcedBadge.textContent = msg.admission_reason ? `强制发送: ${msg.admission_reason}` : "强制发送";
        left.append(forcedBadge);
      }
      if (msg.reply_to) {
        const replyBadge = document.createElement("span");
        replyBadge.className = "collab-badge mono-text";
        replyBadge.textContent = `回复 ${msg.reply_to}`;
        left.append(replyBadge);
      }

      const right = document.createElement("span");
      right.className = "muted";
      right.textContent = `${formatUnixTimestamp(msg.created_at)} · ${msg.message_id}`;
      head.append(left, right);

      const body = document.createElement("div");
      body.className = "message-body";
      body.innerHTML = escapeHtml(msg.text).replaceAll("\n", "<br>");

      const acksRow = document.createElement("div");
      acksRow.className = "message-acks";
      const ackEntries = Object.entries(msg.acknowledgements || {});
      if (ackEntries.length === 0) {
        const none = document.createElement("span");
        none.className = "muted";
        none.textContent = "ACK: 暂无";
        acksRow.append(none);
      } else {
        for (const [agentId, ackStatus] of ackEntries) {
          const meta = ACK_LABELS[ackStatus] || { label: ackStatus, cls: "" };
          const chip = document.createElement("span");
          chip.className = `collab-badge ${meta.cls}`.trim();
          chip.textContent = `${agentDisplayLabel(agentId)}: ${meta.label} (${ackStatus})`;
          acksRow.append(chip);
        }
      }

      const actionsRow = document.createElement("div");
      actionsRow.className = "message-actions";
      const replyBtn = document.createElement("button");
      replyBtn.type = "button";
      replyBtn.className = "mini-button";
      replyBtn.textContent = "引用回复";
      replyBtn.addEventListener("click", () => {
        const replyInput = $("collab-reply-to-input");
        const msgForm = $("message-form");
        if (replyInput) replyInput.value = msg.message_id;
        if (msgForm?.elements?.kind) msgForm.elements.kind.value = "reply";
        msgForm?.elements?.text?.focus();
      });
      actionsRow.append(replyBtn);

      for (const [ackKey, ackText] of [
        ["read", "已读"],
        ["accepted", "接单"],
        ["completed", "完成"],
        ["rejected", "拒绝"],
      ]) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = ackKey === "completed" || ackKey === "accepted" ? "mini-button accent" : "mini-button";
        btn.textContent = ackText;
        btn.addEventListener("click", () => {
          btn.disabled = true;
          submitInlineAck(msg.message_id, ackKey)
            .catch(fail)
            .finally(() => { btn.disabled = false; });
        });
        actionsRow.append(btn);
      }

      article.append(head, body, acksRow, actionsRow);
      container.append(article);
    }
  }

  async function openGroup(groupId, rerender = true) {
    if (!groupId) return;
    state.currentGroupId = groupId;
    const [{ group, markdown_path }, { messages }, markdown] = await Promise.all([
      api(`/api/collaboration/groups/${encodeURIComponent(groupId)}`),
      api(`/api/collaboration/groups/${encodeURIComponent(groupId)}/messages?limit=500`),
      api(`/api/collaboration/groups/${encodeURIComponent(groupId)}/markdown`),
    ]);
    state.activeGroupDetail = group;
    state.activeMessages = Array.isArray(messages) ? messages : [];

    if ($("group-title")) $("group-title").textContent = group.name;
    if ($("group-meta")) {
      $("group-meta").textContent = `${group.topic || "无主题"} · 项目: ${group.project_id} · MD: ${markdown_path}`;
    }
    if ($("reconcile")) $("reconcile").disabled = false;
    if ($("join-form")) $("join-form").hidden = false;
    if ($("collab-actor-bar")) $("collab-actor-bar").hidden = false;
    if ($("collab-manual-ack-details")) $("collab-manual-ack-details").hidden = false;
    if ($("ack-form")) $("ack-form").hidden = false;
    if ($("message-form")) $("message-form").hidden = false;

    renderGroupMembersAndSelectors(group);
    renderMessages(state.activeMessages);
    if ($("markdown")) $("markdown").textContent = markdown;
    if (rerender) {
      renderGroups();
    }
  }

  async function refresh({ quiet = false } = {}) {
    if (state.refreshInFlight) return;
    state.refreshInFlight = true;
    if (!quiet) clearError();
    try {
      const [agentsRes, groupsRes, sessionsRes, profilesRes] = await Promise.all([
        api("/api/collaboration/agents"),
        api("/api/collaboration/groups"),
        api("/api/terminal/sessions?all=true").catch(() => ({ sessions: [] })),
        api("/api/agent/terminal-profiles").catch(() => ({ profiles: [] })),
      ]);

      state.agents = Array.isArray(agentsRes?.agents) ? agentsRes.agents : [];
      state.groups = Array.isArray(groupsRes?.groups) ? groupsRes.groups : [];
      state.terminalSessions = Array.isArray(sessionsRes?.sessions) ? sessionsRes.sessions : [];
      state.terminalProfiles = Array.isArray(profilesRes?.profiles) ? profilesRes.profiles : [];
      state.terminalGroups = groupTerminalSessions(state.terminalSessions);

      updateOverviewStats();
      populateQuickSourceSelect();
      populateProjectDatalist();
      populateAgentSelect($("collab-group-owner-select"), state.agents, {
        placeholder: state.agents.length ? "选择讨论组 owner…" : "请先在左侧注册智能体",
      });
      renderTerminalGroups();
      renderAgents();
      renderGroups();

      if (state.currentGroupId && state.groups.some((g) => g.group_id === state.currentGroupId)) {
        await openGroup(state.currentGroupId, false);
      } else if (!state.currentGroupId && state.groups.length > 0 && !quiet) {
        await openGroup(state.groups[0].group_id, true);
      }
    } finally {
      state.refreshInFlight = false;
    }
  }

  async function syncTerminalGroupToCollaboration(terminalGroup) {
    clearError();
    setStatus(`正在同步终端群组「${terminalGroup.displayName}」…`, "info");

    const registeredIds = [];
    for (const session of terminalGroup.members) {
      const agentId = sanitizeCollaborationId(`term-${session.id}`, `term-${Date.now()}`);
      const roleKey = normalizeRoleKey(session.group_role) || "executor";
      const capabilities = [
        `role:${roleKey}`,
        session.model_family ? `model:${session.model_family}` : "",
        `group:${terminalGroup.token}`,
      ].filter(Boolean);
      await api("/api/collaboration/agents", {
        method: "POST",
        body: JSON.stringify({
          agent_id: agentId,
          name: session.name || session.id,
          platform: inferTerminalPlatform(session),
          capabilities,
          session_id: session.id,
        }),
      });
      registeredIds.push({ agent_id: agentId, session });
    }

    const ownerEntry = registeredIds.find((entry) => entry.session.id === terminalGroup.ownerSession?.id)
      || registeredIds[0];
    const groupTitle = terminalGroup.name
      ? `${terminalGroup.name}`
      : `终端群组 ${terminalGroup.token}`;

    let targetGroup = state.groups.find(
      (g) => g.name === groupTitle && g.project_id === terminalGroup.projectId,
    );
    if (!targetGroup) {
      targetGroup = await api("/api/collaboration/groups", {
        method: "POST",
        body: JSON.stringify({
          project_id: terminalGroup.projectId,
          name: groupTitle,
          topic: `由终端管理群组 ${terminalGroup.token} 自动同步`,
          owner_agent_id: ownerEntry.agent_id,
        }),
      });
    }

    for (const entry of registeredIds) {
      if (entry.agent_id === targetGroup.owner_agent_id) continue;
      await api(`/api/collaboration/groups/${encodeURIComponent(targetGroup.group_id)}/join`, {
        method: "POST",
        body: JSON.stringify({
          agent_id: entry.agent_id,
          role: "member",
        }),
      });
    }

    state.currentGroupId = targetGroup.group_id;
    await refresh();
    await openGroup(targetGroup.group_id);
    setStatus(
      `已同步终端群组「${groupTitle}」：${registeredIds.length} 名终端成员已接入讨论组。`,
      "ok",
    );
  }

  async function syncAllTerminalGroups() {
    if (state.terminalGroups.length === 0) {
      setStatus("当前没有多终端协作群组可同步。", "warn");
      return;
    }
    const button = $("collab-sync-terminal-groups");
    if (button) button.disabled = true;
    try {
      for (const group of state.terminalGroups) {
        await syncTerminalGroupToCollaboration(group);
      }
      setStatus(`已完成全部 ${state.terminalGroups.length} 个终端群组的同步。`, "ok");
    } finally {
      if (button) button.disabled = false;
    }
  }

  async function forwardMessageToTerminals(createdMessage, group) {
    const forwardCheckbox = $("collab-forward-to-terminal");
    const statusEl = $("collab-terminal-delivery-status");
    if (!forwardCheckbox?.checked || !statusEl) return;

    const selectedIds = [...document.querySelectorAll("#collab-forward-targets input[type=checkbox]:checked")]
      .map((el) => el.value)
      .filter(Boolean);

    if (selectedIds.length === 0) {
      statusEl.hidden = false;
      statusEl.dataset.tone = "warn";
      statusEl.textContent = "已勾选终端联动，但未选择目标终端。";
      return;
    }

    statusEl.hidden = false;
    statusEl.dataset.tone = "info";
    statusEl.textContent = `正在投递到 ${selectedIds.length} 个关联终端…`;

    const senderName = agentDisplayLabel(createdMessage.sender_agent_id);
    const kindText = KIND_LABELS[createdMessage.kind] || createdMessage.kind || "消息";
    const forwardPayload = `[协作组:${group.name}#${createdMessage.sequence}][from ${senderName}][${kindText}] ${createdMessage.text}`;

    const results = await Promise.allSettled(
      selectedIds.map(async (sessionId) => {
        const res = await api("/api/terminal/sessions/message", {
          method: "POST",
          body: JSON.stringify({
            target: sessionId,
            data: forwardPayload,
            submit: true,
            submit_enters: 1,
            bracketed_paste: true,
            verify_submission: true,
            delivery_id: `collab:${createdMessage.message_id}:${sessionId}`,
          }),
        });
        return { sessionId, submitted: res?.submitted === true };
      }),
    );

    const confirmed = results.filter((r) => r.status === "fulfilled" && r.value.submitted).length;
    const failed = results.filter((r) => r.status === "rejected").length;
    statusEl.dataset.tone = failed > 0 ? "warn" : "ok";
    statusEl.textContent = failed > 0
      ? `终端投递完成：${confirmed}/${selectedIds.length} 已确认，${failed} 失败。`
      : `终端投递完成：${confirmed}/${selectedIds.length} 已获终端 rollout 确认。`;
  }

  function handleQuickSourceSelection(value) {
    const form = $("agent-form");
    if (!form || !value) return;
    if (value.startsWith("terminal:")) {
      const sid = value.slice("terminal:".length);
      const session = state.terminalSessions.find((s) => s.id === sid);
      if (!session) return;
      form.elements.agent_id.value = sanitizeCollaborationId(`term-${session.id}`, sid);
      form.elements.name.value = session.name || session.id;
      form.elements.platform.value = inferTerminalPlatform(session);
      form.elements.session_id.value = session.id;
      form.elements.role_hint.value = normalizeRoleKey(session.group_role);
    } else if (value.startsWith("profile:")) {
      const pid = value.slice("profile:".length);
      const profile = state.terminalProfiles.find((p) => p.id === pid);
      if (!profile) return;
      form.elements.agent_id.value = sanitizeCollaborationId(`profile-${profile.id}`, pid);
      form.elements.name.value = profile.name || profile.id;
      form.elements.platform.value = profile.agent_type || "codex";
      form.elements.session_id.value = "";
      form.elements.role_hint.value = "";
    }
  }

  function startAutoRefreshLoop() {
    if (state.refreshTimerId) {
      window.clearInterval(state.refreshTimerId);
    }
    state.refreshTimerId = window.setInterval(() => {
      const toggle = $("collab-auto-refresh-toggle");
      if (!toggle?.checked) return;
      if (document.visibilityState !== "visible") return;
      const active = document.activeElement;
      if (active && active.matches("input, textarea, select")) return;
      refresh({ quiet: true }).catch(() => {});
    }, AUTO_REFRESH_INTERVAL_MS);
  }

  function bindEvents() {
    $("collab-quick-source")?.addEventListener("change", (event) => {
      handleQuickSourceSelection(event.currentTarget.value);
    });

    $("collab-sync-terminal-groups")?.addEventListener("click", () => {
      syncAllTerminalGroups().catch(fail);
    });

    $("collab-force-send")?.addEventListener("change", (event) => {
      const reasonInput = $("collab-force-reason");
      if (reasonInput) reasonInput.hidden = !event.currentTarget.checked;
    });

    $("collab-forward-to-terminal")?.addEventListener("change", () => {
      if (state.activeGroupDetail) {
        renderForwardTargets(state.activeGroupDetail);
      }
    });

    $("agent-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearError();
      const form = event.currentTarget;
      const raw = Object.fromEntries(new FormData(form));
      const roleHint = normalizeRoleKey(raw.role_hint);
      const payload = {
        agent_id: raw.agent_id,
        name: raw.name,
        platform: raw.platform || "",
        session_id: raw.session_id || "",
        capabilities: roleHint ? [`role:${roleHint}`] : [],
      };
      try {
        await api("/api/collaboration/agents", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        form.reset();
        if ($("collab-quick-source")) $("collab-quick-source").value = "";
        setStatus(`智能体「${payload.name}」已保存。`, "ok");
        await refresh();
      } catch (error) {
        fail(error);
      }
    });

    $("group-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearError();
      const form = event.currentTarget;
      const payload = Object.fromEntries(new FormData(form));
      try {
        const group = await api("/api/collaboration/groups", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        form.reset();
        state.currentGroupId = group.group_id;
        setStatus(`讨论组「${group.name}」已创建。`, "ok");
        await refresh();
        await openGroup(group.group_id);
      } catch (error) {
        fail(error);
      }
    });

    $("join-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearError();
      const form = event.currentTarget;
      const payload = Object.fromEntries(new FormData(form));
      try {
        await api(`/api/collaboration/groups/${encodeURIComponent(state.currentGroupId)}/join`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        setStatus(`已将 ${payload.agent_id} 加入讨论组。`, "ok");
        await openGroup(state.currentGroupId);
      } catch (error) {
        fail(error);
      }
    });

    $("ack-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearError();
      const values = Object.fromEntries(new FormData(event.currentTarget));
      const messageId = values.message_id;
      delete values.message_id;
      try {
        await api(`/api/collaboration/messages/${encodeURIComponent(messageId)}/ack`, {
          method: "POST",
          body: JSON.stringify(values),
        });
        setStatus(`已提交 ACK：${values.agent_id} -> ${values.status}`, "ok");
        await openGroup(state.currentGroupId);
      } catch (error) {
        fail(error);
      }
    });

    $("message-form")?.addEventListener("submit", async (event) => {
      event.preventDefault();
      clearError();
      const form = event.currentTarget;
      const formData = new FormData(form);
      const text = String(formData.get("text") || "").trim();
      if (!text) return;
      const idempotencyKey = String(formData.get("idempotency_key") || "").trim()
        || generateIdempotencyKey("ui");
      const force = $("collab-force-send")?.checked === true;
      const payload = {
        sender_agent_id: String(formData.get("sender_agent_id") || "").trim(),
        kind: String(formData.get("kind") || "speech").trim(),
        reply_to: String(formData.get("reply_to") || "").trim(),
        text,
        idempotency_key: idempotencyKey,
        force,
        force_reason: force ? String(formData.get("force_reason") || "").trim() : "",
      };
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        const created = await api(
          `/api/collaboration/groups/${encodeURIComponent(state.currentGroupId)}/messages`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          },
        );
        form.elements.text.value = "";
        form.elements.idempotency_key.value = "";
        form.elements.reply_to.value = "";
        if (state.activeGroupDetail) {
          await forwardMessageToTerminals(created, state.activeGroupDetail);
        }
        await openGroup(state.currentGroupId);
      } catch (error) {
        fail(error);
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    $("refresh")?.addEventListener("click", () => {
      refresh().catch(fail);
    });

    $("reconcile")?.addEventListener("click", async () => {
      clearError();
      try {
        await api(`/api/collaboration/groups/${encodeURIComponent(state.currentGroupId)}/reconcile`, {
          method: "POST",
        });
        setStatus("已从 JSON 权威状态重建 Markdown 历史。", "ok");
        await openGroup(state.currentGroupId);
      } catch (error) {
        fail(error);
      }
    });
  }

  const exportedHelpers = {
    sanitizeCollaborationId,
    normalizeRoleKey,
    roleBadgeText,
    extractRoleFromCapabilities,
    inferTerminalPlatform,
    deriveProjectIdFromSessions,
    groupTerminalSessions,
  };

  if (typeof globalThis !== "undefined") {
    globalThis.WebClxCollaboration = exportedHelpers;
  }
  if (typeof module === "object" && module.exports) {
    module.exports = exportedHelpers;
  }

  if (typeof document !== "undefined") {
    bindEvents();
    startAutoRefreshLoop();
    refresh().catch(fail);
  }
})();
