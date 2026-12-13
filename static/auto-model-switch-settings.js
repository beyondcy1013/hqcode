(() => {
  const root = document.getElementById("auto-model-switch-card");
  if (!root) return;
  const enabledInput = document.getElementById("auto-model-switch-enabled");
  const agentsContainer = document.getElementById("auto-model-switch-agents");
  const triggerInput = document.getElementById("auto-model-switch-trigger-keywords");
  const statusElement = document.getElementById("auto-model-switch-status");
  const loadButton = document.getElementById("auto-model-switch-load");
  const saveButton = document.getElementById("auto-model-switch-save");

  const state = { agents: [], triggerKeywords: [] };

  const setStatus = (message, tone = "info") => {
    if (!statusElement) return;
    statusElement.textContent = message;
    statusElement.dataset.tone = tone;
  };

  const renderProbeFailure = (container, excerpt) => {
    if (!excerpt) return;
    const block = document.createElement("pre");
    block.className = "mono-text auto-model-probe-excerpt";
    block.textContent = excerpt;
    container.append(block);
  };

  const renderAgent = (agent) => {
    const wrapper = document.createElement("div");
    wrapper.className = "field";
    wrapper.dataset.agent = agent.agent;

    const enabled = document.createElement("label");
    enabled.className = "checkbox-label";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(agent.enabled);
    checkbox.addEventListener("change", () => {
      agent.enabled = checkbox.checked;
    });
    enabled.append(checkbox, document.createTextNode(` 启用 ${agent.agent}`));

    const current = document.createElement("p");
    current.className = "field-help";
    current.textContent = `当前模型：${
      agent.current_models?.length ? agent.current_models.join(" / ") : "未检测到"
    }（存活会话 ${agent.live_sessions || 0} 个）`;

    const ordered = document.createElement("ol");
    ordered.className = "entry-list mono-text";
    const syncOrdered = () => {
      ordered.replaceChildren(...agent.models.map((model, index) => {
        const row = document.createElement("li");
        const name = document.createElement("span");
        name.textContent = `${index + 1}. ${model}`;
        const up = document.createElement("button");
        up.type = "button";
        up.className = "button secondary";
        up.textContent = "↑";
        up.setAttribute("aria-label", `上移 ${model}`);
        up.disabled = index === 0;
        up.addEventListener("click", () => {
          if (index > 0) {
            [agent.models[index - 1], agent.models[index]] = [agent.models[index], agent.models[index - 1]];
            syncOrdered();
          }
        });
        const down = document.createElement("button");
        down.type = "button";
        down.className = "button secondary";
        down.textContent = "↓";
        down.setAttribute("aria-label", `下移 ${model}`);
        down.disabled = index === agent.models.length - 1;
        down.addEventListener("click", () => {
          if (index + 1 < agent.models.length) {
            [agent.models[index], agent.models[index + 1]] = [agent.models[index + 1], agent.models[index]];
            syncOrdered();
          }
        });
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "button secondary danger";
        remove.textContent = "×";
        remove.setAttribute("aria-label", `删除 ${model}`);
        remove.addEventListener("click", () => {
          agent.models.splice(index, 1);
          syncOrdered();
        });
        row.append(name, up, down, remove);
        return row;
      }));
    };
    syncOrdered();

    const command = document.createElement("label");
    command.className = "field field-inline-tight";
    const commandLabel = document.createElement("span");
    commandLabel.className = "field-label";
    commandLabel.textContent = `${agent.agent} 模型命令`;
    const commandInput = document.createElement("input");
    commandInput.className = "text-input mono-text";
    commandInput.value = agent.switch_command;
    commandInput.addEventListener("input", () => {
      agent.switch_command = commandInput.value;
    });
    command.append(commandLabel, commandInput);

    const manual = document.createElement("label");
    manual.className = "field field-inline-tight";
    const manualLabel = document.createElement("span");
    manualLabel.className = "field-label";
    manualLabel.textContent = "手工新增模型";
    const manualInput = document.createElement("input");
    manualInput.className = "text-input mono-text";
    const manualAdd = document.createElement("button");
    manualAdd.type = "button";
    manualAdd.className = "button secondary";
    manualAdd.textContent = "加入";
    manualAdd.addEventListener("click", () => {
      const value = manualInput.value.trim();
      if (!value) return;
      agent.models = [...new Set([...agent.models, value])];
      manualInput.value = "";
      syncOrdered();
    });
    manual.append(manualLabel, manualInput, manualAdd);

    const probeButton = document.createElement("button");
    probeButton.type = "button";
    probeButton.className = "button secondary";
    probeButton.textContent = "从终端读取模型";
    const sessionSelect = document.createElement("select");
    sessionSelect.className = "text-input";
    sessionSelect.hidden = true;
    sessionSelect.setAttribute("aria-label", `${agent.agent} 探测会话`);
    const candidateList = document.createElement("div");
    candidateList.className = "field";
    const candidateStatus = document.createElement("div");
    candidateStatus.className = "field-help";
    candidateStatus.setAttribute("aria-live", "polite");
    candidateStatus.textContent = agent.probe
      ? `上次探测：${agent.probe.models?.length || 0} 个模型`
      : "尚未探测";
    const renderCandidates = (probe) => {
      candidateList.replaceChildren(...(probe.models || []).map((model) => {
        const row = document.createElement("label");
        row.className = "checkbox-label";
        const input = document.createElement("input");
        input.type = "checkbox";
        input.checked = false;
        input.addEventListener("change", () => {
          if (!input.checked) return;
          agent.models = [...new Set([...agent.models, model])];
          syncOrdered();
          input.checked = false;
        });
        row.append(input, document.createTextNode(` ${model}`));
        return row;
      }));
    };
    if (agent.probe) {
      renderCandidates(agent.probe);
      if (agent.probe.parse_failure_reason) {
        candidateStatus.textContent = `上次读取失败：${agent.probe.parse_failure_reason}`;
        candidateStatus.dataset.tone = "warn";
        renderProbeFailure(candidateList, agent.probe.raw_excerpt);
      }
    }
    probeButton.addEventListener("click", async () => {
      probeButton.disabled = true;
      candidateStatus.textContent = "正在读取模型目录，最多等待 8 秒...";
      candidateStatus.dataset.tone = "info";
      try {
        const probe = await requestJson("/api/terminal/model-catalog/probe", {
          method: "POST",
          body: JSON.stringify({ agent: agent.agent, ...(sessionSelect.value ? { session_id: sessionSelect.value } : {}) }),
        });
        agent.probe = probe;
        renderCandidates(probe);
        candidateStatus.textContent = probe.models?.length
          ? `读取到 ${probe.models.length} 个模型，勾选后会追加到优先级列表。`
          : `未解析到模型：${probe.parse_failure_reason || "未知原因"}`;
        candidateStatus.dataset.tone = probe.models?.length ? "success" : "warn";
        if (!probe.models?.length) renderProbeFailure(candidateList, probe.raw_excerpt);
      } catch (error) {
        let detail;
        try { detail = JSON.parse(error.message); } catch { detail = { error: error.message }; }
        candidateStatus.textContent = `读取失败：${detail.error || error.message}`;
        candidateStatus.dataset.tone = "warn";
        candidateList.replaceChildren();
        renderProbeFailure(candidateList, detail.raw_excerpt);
        if (detail.candidates?.length) {
          const placeholder = document.createElement("option");
          placeholder.value = "";
          placeholder.textContent = "请选择会话，再点击读取模型";
          sessionSelect.replaceChildren(placeholder, ...detail.candidates.map((session) => {
            const option = document.createElement("option");
            option.value = session.session_id;
            option.textContent = `${session.name} (${session.session_id}) ${session.model_family || ""}`;
            return option;
          }));
          sessionSelect.value = "";
          sessionSelect.hidden = false;
        }
      } finally {
        probeButton.disabled = false;
      }
    });

    wrapper.append(enabled, current, ordered, command, manual, sessionSelect, probeButton, candidateStatus, candidateList);
    return wrapper;
  };

  const render = () => {
    agentsContainer.replaceChildren(...state.agents.map(renderAgent));
    triggerInput.value = state.triggerKeywords.join("\n");
    if (!state.agents.length) {
      const empty = document.createElement("p");
      empty.className = "field-help";
      empty.textContent = "尚未检测到智能体。启动智能体后点击读取配置。";
      agentsContainer.append(empty);
    }
  };

  const applyData = (data) => {
    enabledInput.checked = Boolean(data?.enabled);
    state.agents = Array.isArray(data?.agents) ? data.agents.map((agent) => ({ ...agent, models: [...agent.models] })) : [];
    state.triggerKeywords = Array.isArray(data?.trigger_keywords)
      ? [...data.trigger_keywords]
      : [];
    render();
  };

  const load = async () => {
    loadButton.disabled = saveButton.disabled = true;
    try {
      applyData(await requestJson("/api/terminal/auto-model-switch"));
      setStatus("自动模型切换配置已读取。", "success");
    } catch (error) {
      setStatus(`读取自动模型切换配置失败：${error.message}`, "warn");
    } finally {
      loadButton.disabled = saveButton.disabled = false;
    }
  };

  const save = async () => {
    loadButton.disabled = saveButton.disabled = true;
    try {
      const payload = {
        enabled: enabledInput.checked,
        agents: state.agents.map((agent) => ({
          agent: agent.agent,
          enabled: Boolean(agent.enabled),
          models: [...agent.models],
          switch_command: agent.switch_command,
          resume_text: agent.resume_text,
        })),
        trigger_keywords: triggerInput.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      };
      const data = await requestJson("/api/terminal/auto-model-switch", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      applyData(data);
      setStatus("自动模型切换配置已保存。", "success");
    } catch (error) {
      setStatus(`保存自动模型切换配置失败：${error.message}`, "warn");
    } finally {
      loadButton.disabled = saveButton.disabled = false;
    }
  };

  loadButton.addEventListener("click", load);
  saveButton.addEventListener("click", save);
  load();
})();
