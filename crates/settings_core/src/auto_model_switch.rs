use crate::{TerminalAutoModelSwitchAgentSettings, TerminalAutoModelSwitchSettings};
use std::collections::BTreeMap;

pub const MAX_AUTO_MODEL_SWITCH_BYTES: usize = 128 * 1024;

impl TerminalAutoModelSwitchAgentSettings {
    pub fn for_agent(agent: &str) -> Self {
        Self {
            enabled: false,
            models: Vec::new(),
            switch_command: if agent.eq_ignore_ascii_case("CodeArts") {
                "/models"
            } else {
                "/model"
            }
            .into(),
            resume_text: "继续".into(),
        }
    }
}

impl TerminalAutoModelSwitchSettings {
    /// Shared by settings-file loading and both settings APIs. Never discard
    /// excessive data silently; normalization preserves the first occurrence.
    pub fn normalized(mut self) -> Result<Self, String> {
        if serde_json::to_vec(&self).map_err(|e| e.to_string())?.len() > MAX_AUTO_MODEL_SWITCH_BYTES
        {
            return Err("自动模型切换配置不能超过 128 KiB".into());
        }
        if self.agents.len() > 64 || self.probe_cache.len() > 128 {
            return Err("智能体不能超过 64 个，探测缓存不能超过 128 个".into());
        }
        let mut agents = BTreeMap::new();
        let mut total = 0;
        for (name, mut config) in self.agents {
            let name = Self::validate_agent_name(&name)?;
            config.models = normalize_models(config.models)?;
            total += config.models.len();
            if total > 512 {
                return Err("模型总数不能超过 512 个".into());
            }
            config.switch_command = config.switch_command.trim().into();
            if config.switch_command.is_empty() {
                config.switch_command =
                    TerminalAutoModelSwitchAgentSettings::for_agent(&name).switch_command;
            }
            let command = &config.switch_command;
            if command.len() < 2
                || command.len() > 64
                || !command.starts_with('/')
                || !command[1..]
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
            {
                return Err(format!("{name} 模型命令必须为 / 开头的单个命令（最多64字节）"));
            }
            config.resume_text = config.resume_text.trim().into();
            if config.resume_text.is_empty() {
                config.resume_text = "继续".into();
            }
            if config.resume_text.chars().count() > 200
                || config.resume_text.chars().any(char::is_control)
            {
                return Err(format!("{name} 续跑文案最多200字符且不能包含控制字符"));
            }
            if agents.insert(name, config).is_some() {
                return Err("去空白后智能体名称重复".into());
            }
        }
        self.agents = agents;
        if self.trigger_keywords.len() > 100 {
            return Err("触发关键词不能超过100个".into());
        }
        self.trigger_keywords = trim_unique(self.trigger_keywords);
        if self
            .trigger_keywords
            .iter()
            .any(|k| k.chars().count() > 200 || k.chars().any(char::is_control))
        {
            return Err("触发关键词最多200字符且不能包含控制字符".into());
        }
        for (name, probe) in &mut self.probe_cache {
            if Self::validate_agent_name(name)? != *name {
                return Err("探测缓存智能体名称含空白".into());
            }
            probe.models = normalize_models(std::mem::take(&mut probe.models))?;
            if probe.raw_excerpt.len() > 4096
                || probe.parse_failure_reason.len() > 4096
                || probe.source_session.len() > 128
            {
                return Err("探测缓存字段超限".into());
            }
        }
        Ok(self)
    }

    pub fn validate_agent_name(name: &str) -> Result<String, String> {
        let name = name.trim();
        if name.is_empty() || name.chars().count() > 64 || name.chars().any(char::is_control) {
            return Err("智能体名必须为1..64字符且不能包含控制字符".into());
        }
        Ok(name.into())
    }

    pub fn matches_trigger(&self, output: &str) -> bool {
        let output = output.to_lowercase();
        self.trigger_keywords
            .iter()
            .any(|k| !k.trim().is_empty() && output.contains(&k.to_lowercase()))
    }
}

fn trim_unique(values: Vec<String>) -> Vec<String> {
    let mut out = Vec::new();
    for value in values {
        let value = value.trim();
        if !value.is_empty() && !out.iter().any(|s| s == value) {
            out.push(value.to_string());
        }
    }
    out
}

fn normalize_models(models: Vec<String>) -> Result<Vec<String>, String> {
    // Reject excessive input even when deduplication would make it smaller.
    if models.len() > 50 {
        return Err("单智能体模型数不能超过50个".into());
    }
    let models = trim_unique(models);
    if models.iter().any(|m| {
        !(2..=64).contains(&m.len())
            || !m
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._:/-".contains(&c))
    }) {
        return Err("模型名必须为2..64字节，仅含字母、数字和 ._:/-".into());
    }
    Ok(models)
}

#[cfg(test)]
mod tests;
