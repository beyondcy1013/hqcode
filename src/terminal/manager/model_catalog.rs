//! Explicit settings/probe actions only. P2 runtime recovery is deliberately absent.
use super::*;
use crate::terminal::auto_model_switch::{
    ModelCatalogProbeError, ModelCatalogProbeResponse, ProbeSessionCandidate, parse_model_catalog,
    picker_title, plain_snapshot, truncate_probe_excerpt,
};
use settings_core::{
    TerminalAutoModelSwitchAgentSettings, TerminalAutoModelSwitchProbe,
    TerminalAutoModelSwitchSettings,
};

impl TerminalManager {
    fn model_catalog_sessions(&self, settings: &SettingsManager) -> Vec<TerminalSessionInfo> {
        let ids = {
            let state = crate::lock_or_recover!(self.state.read());
            state
                .live_sessions
                .iter()
                .filter(|(_, s)| s.is_alive())
                .map(|(id, _)| id.clone())
                .collect()
        };
        // Same detector/model extraction as GET sessions, without scheduling
        // automatic continue, account rotation or any other runtime action.
        self.collect_session_infos_without_manager_lock(
            &self.env_snapshot.workspace_root,
            &self.env_snapshot.display_root,
            ids,
            settings.terminal_error_match_line_limit(),
            &settings.terminal_error_keywords(),
            &settings.terminal_auto_continue_time_patterns(),
            settings.terminal_auto_continue_respect_manual_interrupt(),
        )
        .0
    }

    pub fn auto_model_switch_view(
        &self,
        settings: &SettingsManager,
    ) -> super::super::TerminalAutoModelSwitchView {
        build_view(
            settings.terminal_auto_model_switch_settings(),
            &self.model_catalog_sessions(settings),
        )
    }

    pub fn update_auto_model_switch_settings(
        &self,
        settings: &SettingsManager,
        request: super::super::UpdateAutoModelSwitchSettingsRequest,
    ) -> crate::ApiResult<super::super::TerminalAutoModelSwitchView> {
        if request.agents.len() > 64 {
            return Err(crate::AppError::bad_request("智能体不能超过64个"));
        }
        let mut agents = std::collections::BTreeMap::new();
        for input in request.agents {
            let name = TerminalAutoModelSwitchSettings::validate_agent_name(&input.agent)
                .map_err(crate::AppError::bad_request)?;
            if agents
                .insert(
                    name,
                    TerminalAutoModelSwitchAgentSettings {
                        enabled: input.enabled,
                        models: input.models,
                        switch_command: input.switch_command,
                        resume_text: input.resume_text,
                    },
                )
                .is_some()
            {
                return Err(crate::AppError::bad_request("智能体名称重复"));
            }
        }
        let next = TerminalAutoModelSwitchSettings {
            enabled: request.enabled,
            agents,
            trigger_keywords: request.trigger_keywords,
            probe_cache: Default::default(), // manager preserves the latest cache atomically
        }
        .normalized()
        .map_err(crate::AppError::bad_request)?;
        settings
            .update_terminal_auto_model_switch_settings(next)
            .map_err(|error| match error.kind() {
                settings_core::SettingsErrorKind::BadRequest => {
                    crate::AppError::bad_request(error.to_string())
                }
                settings_core::SettingsErrorKind::Internal => {
                    crate::AppError::internal(error.to_string())
                }
            })?;
        Ok(self.auto_model_switch_view(settings))
    }

    pub fn model_catalog_probe(
        &self,
        settings: &SettingsManager,
        base_dir: &Path,
        display_root: &Path,
        agent: &str,
        requested_session_id: Option<&str>,
    ) -> std::result::Result<ModelCatalogProbeResponse, ModelCatalogProbeError> {
        let agent = TerminalAutoModelSwitchSettings::validate_agent_name(agent)
            .map_err(ModelCatalogProbeError::bad_request)?;
        let sessions = self.model_catalog_sessions(settings);
        let selected = select_session(&agent, requested_session_id, &sessions)?;
        if selected
            .as_ref()
            .is_some_and(|id| sessions.iter().any(|s| &s.id == id && s.busy))
        {
            return Err(ModelCatalogProbeError {
                error: "智能体正在工作，请空闲后再探测".into(),
                candidates: vec![],
                status: axum::http::StatusCode::CONFLICT,
            });
        }
        // The guard owns only the newly created session, never a user's session.
        let mut temporary = TemporaryProbeSession {
            manager: self,
            base_dir,
            display_root,
            session_id: None,
        };
        let session_id = match selected {
            Some(id) => id,
            None => {
                let commands = settings.terminal_agent_commands();
                let commands: Vec<_> = commands
                    .iter()
                    .filter(|c| c.matches_agent(&agent) && !c.new_command().trim().is_empty())
                    .collect();
                if commands.len() != 1 {
                    return Err(ModelCatalogProbeError::bad_request(
                        "没有唯一的已配置智能体启动命令，请先启动该智能体或配置启动命令",
                    ));
                }
                let command = commands[0].new_command().trim();
                // Only launch a native executable + arguments. Shell programs,
                // assignments and operators are not a probe launch mechanism.
                let argv =
                    shell_words::split(command).map_err(ModelCatalogProbeError::bad_request)?;
                if argv.is_empty()
                    || argv.iter().any(|s| s.contains(['\n', '\r', '\0']))
                    || argv[0].contains('=')
                    || ["sh", "bash", "env", "sudo", "runuser", "webclx"].contains(
                        &Path::new(&argv[0])
                            .file_name()
                            .unwrap_or_default()
                            .to_string_lossy()
                            .to_ascii_lowercase()
                            .as_str(),
                    )
                {
                    return Err(ModelCatalogProbeError::bad_request(
                        "探测启动命令必须直接调用原生智能体，不支持 shell/环境或预设包装器",
                    ));
                }
                let native = shell_words::join(argv);
                let info = self
                    .create_session(
                        base_dir,
                        display_root,
                        base_dir.to_path_buf(),
                        settings
                            .terminal_user_profile()
                            .map_err(ModelCatalogProbeError::bad_request)?,
                        vec![],
                        None,
                        String::new(),
                        String::new(),
                    )
                    .map_err(ModelCatalogProbeError::bad_request)?;
                temporary.session_id = Some(info.id.clone());
                let safe_agent: String = agent
                    .chars()
                    .map(|c| {
                        if c.is_alphanumeric() || c == '-' {
                            c
                        } else {
                            '-'
                        }
                    })
                    .take(40)
                    .collect();
                self.rename_session(
                    base_dir,
                    display_root,
                    &info.id,
                    format!("probe-{safe_agent}-{:08x}", rand::random::<u32>()),
                )
                .map_err(ModelCatalogProbeError::bad_request)?;
                self.send_session_input_silent(&info.id, format!("{native}\r"))
                    .map_err(ModelCatalogProbeError::bad_request)?;
                let deadline = Instant::now() + Duration::from_secs(8);
                while Instant::now() < deadline {
                    let detected = TerminalAgentDetector::new()
                        .detect(&info.id)
                        .agents
                        .join("/");
                    if detected == agent {
                        break;
                    }
                    thread::sleep(Duration::from_millis(200));
                }
                if TerminalAgentDetector::new()
                    .detect(&info.id)
                    .agents
                    .join("/")
                    != agent
                {
                    return Err(ModelCatalogProbeError::bad_request(
                        "临时会话启动后未检测到目标智能体；已关闭，请检查原生启动命令",
                    ));
                }
                info.id
            }
        };
        let send_lock = self.session_send_lock(&session_id);
        let _send_guard = send_lock.try_lock().map_err(|_| ModelCatalogProbeError {
            error: "该会话正在投递输入或探测，请稍后重试".into(),
            candidates: vec![],
            status: axum::http::StatusCode::CONFLICT,
        })?;
        let config = settings.terminal_auto_model_switch_settings();
        let command = config
            .agents
            .get(&agent)
            .cloned()
            .unwrap_or_else(|| TerminalAutoModelSwitchAgentSettings::for_agent(&agent))
            .switch_command;
        // Recheck actual process identity immediately before writing terminal I/O.
        if TerminalAgentDetector::new()
            .detect(&session_id)
            .agents
            .join("/")
            != agent
        {
            return Err(ModelCatalogProbeError::bad_request(
                "探测前会话智能体已变化，请刷新后重试",
            ));
        }
        let (models, reason, excerpt) = probe_picker(
            &TmuxProbeIo {
                session_id: &session_id,
            },
            &agent,
            &command,
        );
        let probe = TerminalAutoModelSwitchProbe {
            probed_at: current_timestamp_millis(),
            models,
            source_session: session_id.clone(),
            raw_excerpt: excerpt,
            parse_failure_reason: reason,
        };
        settings
            .update_terminal_auto_model_switch_probe(agent.clone(), probe.clone())
            .map_err(|error| match error.kind() {
                settings_core::SettingsErrorKind::BadRequest => {
                    ModelCatalogProbeError::bad_request(error)
                }
                settings_core::SettingsErrorKind::Internal => {
                    ModelCatalogProbeError::internal(error)
                }
            })?;
        temporary
            .close()
            .map_err(ModelCatalogProbeError::internal)?;
        Ok(ModelCatalogProbeResponse {
            agent,
            session_id,
            probe,
        })
    }
}

fn build_view(
    settings: TerminalAutoModelSwitchSettings,
    sessions: &[TerminalSessionInfo],
) -> super::super::TerminalAutoModelSwitchView {
    let mut names: std::collections::BTreeSet<String> = settings.agents.keys().cloned().collect();
    names.extend(
        sessions
            .iter()
            .filter_map(|s| s.activity_agent.as_ref())
            .filter(|s| !s.is_empty())
            .cloned(),
    );
    let agents = names
        .into_iter()
        .map(|agent| {
            let saved = settings
                .agents
                .get(&agent)
                .cloned()
                .unwrap_or_else(|| TerminalAutoModelSwitchAgentSettings::for_agent(&agent));
            let live: Vec<_> = sessions
                .iter()
                .filter(|s| s.activity_agent.as_deref() == Some(agent.as_str()))
                .collect();
            let current_models = live
                .iter()
                .map(|s| s.model_family.clone())
                .filter(|s| !s.is_empty())
                .collect::<std::collections::BTreeSet<_>>()
                .into_iter()
                .collect();
            super::super::TerminalAutoModelSwitchAgentView {
                enabled: saved.enabled,
                models: saved.models,
                switch_command: saved.switch_command,
                resume_text: saved.resume_text,
                detected: !live.is_empty(),
                live_sessions: live.len(),
                current_models,
                probe: settings.probe_cache.get(&agent).cloned(),
                agent,
            }
        })
        .collect();
    super::super::TerminalAutoModelSwitchView {
        enabled: settings.enabled,
        agents,
        trigger_keywords: settings.trigger_keywords,
    }
}

fn select_session(
    agent: &str,
    requested: Option<&str>,
    sessions: &[TerminalSessionInfo],
) -> std::result::Result<Option<String>, ModelCatalogProbeError> {
    if let Some(id) = requested {
        return sessions
            .iter()
            .find(|s| s.id == id && s.activity_agent.as_deref() == Some(agent))
            .map(|s| Some(s.id.clone()))
            .ok_or_else(|| {
                ModelCatalogProbeError::bad_request("指定会话不存活或活动智能体不匹配")
            });
    }
    let candidates: Vec<_> = sessions
        .iter()
        .filter(|s| s.activity_agent.as_deref() == Some(agent))
        .map(|s| ProbeSessionCandidate {
            session_id: s.id.clone(),
            name: s.name.clone(),
            model_family: s.model_family.clone(),
        })
        .collect();
    if candidates.len() > 1 {
        return Err(ModelCatalogProbeError {
            error: "检测到多个存活会话，请选择会话后重试".into(),
            candidates,
            status: axum::http::StatusCode::CONFLICT,
        });
    }
    Ok(candidates.into_iter().next().map(|s| s.session_id))
}

struct TemporaryProbeSession<'a> {
    manager: &'a TerminalManager,
    base_dir: &'a Path,
    display_root: &'a Path,
    session_id: Option<String>,
}
impl TemporaryProbeSession<'_> {
    fn close(&mut self) -> Result<()> {
        if let Some(id) = self.session_id.as_ref() {
            self.manager
                .delete_session(self.base_dir, self.display_root, id)?;
            self.session_id = None;
        }
        Ok(())
    }
}
impl Drop for TemporaryProbeSession<'_> {
    fn drop(&mut self) {
        if let Err(error) = self.close() {
            if let Some(id) = &self.session_id {
                let state = crate::lock_or_recover!(self.manager.state.read());
                if let Some(session) = state.live_sessions.get(id) {
                    session.terminate_child();
                }
                drop(state);
                let _ = destroy_tmux_session(id);
                warn!(session_id = id, %error, "temporary model probe cleanup failed");
            }
        }
    }
}

trait ProbeIo {
    fn capture(&self, budget: Duration) -> Result<Vec<u8>>;
    fn key(&self, literal: bool, key: &str, budget: Duration) -> Result<()>;
}
struct TmuxProbeIo<'a> {
    session_id: &'a str,
}
impl ProbeIo for TmuxProbeIo<'_> {
    fn capture(&self, budget: Duration) -> Result<Vec<u8>> {
        super::super::tmux::capture_tmux_model_probe_snapshot(self.session_id, budget)
    }
    fn key(&self, literal: bool, key: &str, budget: Duration) -> Result<()> {
        super::super::tmux::send_tmux_model_probe_key(self.session_id, literal, key, budget)
    }
}
struct DismissPicker<'a, T: ProbeIo> {
    io: &'a T,
    armed: bool,
}
impl<T: ProbeIo> DismissPicker<'_, T> {
    fn dismiss(&mut self) -> Result<()> {
        self.armed = false;
        self.io.key(false, "Escape", Duration::from_millis(500))
    }
}
impl<T: ProbeIo> Drop for DismissPicker<'_, T> {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.dismiss();
        }
    }
}

fn probe_composer(agent: &str, snapshot: &[u8]) -> ComposerScan {
    let format = match agent.to_ascii_lowercase().as_str() {
        "codex" => ComposerAgent::Codex,
        "claude" => ComposerAgent::Claude,
        "agy" => ComposerAgent::Agy,
        "qoder" => ComposerAgent::Qoder,
        _ => ComposerAgent::CodeBuddy, // structural framed > parser; unknown layouts fail closed
    };
    composer_draft::scan_composer_draft(format, &String::from_utf8_lossy(snapshot))
}

fn probe_picker(io: &impl ProbeIo, agent: &str, command: &str) -> (Vec<String>, String, String) {
    let deadline = Instant::now() + Duration::from_millis(7500); // reserve 500ms for Esc
    let budget = || {
        deadline
            .saturating_duration_since(Instant::now())
            .min(Duration::from_millis(500))
    };
    let mut latest = Vec::new();
    let mut dismiss = DismissPicker { io, armed: false };
    let result = (|| -> Result<(Vec<String>, String)> {
        latest = io.capture(budget())?;
        let baseline = plain_snapshot(&latest);
        anyhow::ensure!(
            !baseline.lines().any(picker_title) && !pane_has_selection_dialog(&baseline, "\0"),
            "终端已有选择器，请先退出后重试"
        );
        anyhow::ensure!(
            probe_composer(agent, &latest) == ComposerScan::Empty,
            "输入框有草稿或无法确认为空；未发送模型命令，请清空后重试或手工添加模型"
        );
        dismiss.armed = true;
        io.key(true, command, budget())?;
        // Never Enter against a foreign draft or shell. Prove the exact typed
        // command is now the entire composer before issuing the single Enter.
        let mut owned = false;
        for _ in 0..8 {
            thread::sleep(Duration::from_millis(100));
            latest = io.capture(budget())?;
            match probe_composer(agent, &latest) {
                ComposerScan::Draft(lines) if lines == [command.to_string()] => {
                    owned = true;
                    break;
                }
                ComposerScan::Draft(_) => anyhow::bail!("输入框内容发生变化；未发送 Enter"),
                _ => {}
            }
            if Instant::now() >= deadline {
                break;
            }
        }
        anyhow::ensure!(owned, "无法回读确认模型命令；未发送 Enter");
        io.key(false, "C-m", budget())?;
        let mut reason = "等待模型选择器超时".to_string();
        for _ in 0..24 {
            if Instant::now() >= deadline {
                break;
            }
            thread::sleep(Duration::from_millis(150).min(budget()));
            latest = io.capture(budget())?;
            let plain = plain_snapshot(&latest);
            if plain == baseline {
                continue;
            }
            let (models, why) = parse_model_catalog(&latest);
            if !models.is_empty() {
                return Ok((models, String::new()));
            }
            reason = why;
        }
        Ok((vec![], reason))
    })();
    let escaped = if dismiss.armed {
        dismiss.dismiss()
    } else {
        Ok(())
    };
    let excerpt = truncate_probe_excerpt(&latest);
    if let Err(error) = escaped {
        return (vec![], format!("Esc 还原失败，请检查终端：{error}"), excerpt);
    }
    match result {
        Ok((models, reason)) => (models, reason, excerpt),
        Err(error) => (vec![], error.to_string(), excerpt),
    }
}

#[cfg(test)]
mod tests;
