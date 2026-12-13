use super::*;
use crate::*;

#[test]
fn auto_model_switch_defaults_missing_fields_and_agent_defaults() {
    let defaults = TerminalAutoModelSwitchSettings::default();
    assert!(!defaults.enabled);
    assert_eq!(defaults.trigger_keywords.len(), 7);
    assert_eq!(serde_json::from_str::<TerminalAutoModelSwitchSettings>("{}").unwrap(), defaults);
    let mut s = defaults;
    s.agents
        .insert("CodeArts".into(), serde_json::from_str("{}").unwrap());
    let s = s.normalized().unwrap();
    assert_eq!(s.agents["CodeArts"].switch_command, "/models");
    assert_eq!(s.agents["CodeArts"].resume_text, "继续");
}

#[test]
fn auto_model_switch_normalization_preserves_priority() {
    let s: TerminalAutoModelSwitchSettings = serde_json::from_value(serde_json::json!({
        "agents": {" CodeArts ": {"models": [" model-b ", "", "model-a", "model-b"]}},
        "trigger_keywords": [" quota exhausted ", "quota exhausted", ""]
    }))
    .unwrap();
    let s = s.normalized().unwrap();
    assert_eq!(s.agents["CodeArts"].models, ["model-b", "model-a"]);
    assert_eq!(s.trigger_keywords, ["quota exhausted"]);
}

#[test]
fn auto_model_switch_rejects_names_commands_models_and_size_limits() {
    for agent in ["", "\n", &"a".repeat(65)] {
        assert!(TerminalAutoModelSwitchSettings::validate_agent_name(agent).is_err());
    }
    for patch in [
        serde_json::json!({"models": ["a".repeat(65)]}),
        serde_json::json!({"models": vec!["model"; 51]}),
        serde_json::json!({"switch_command":"/model\nhello"}),
        serde_json::json!({"switch_command":"/model;evil"}),
        serde_json::json!({"models":["bad model"]}),
    ] {
        let s: TerminalAutoModelSwitchSettings =
            serde_json::from_value(serde_json::json!({"agents":{"Codex":patch}})).unwrap();
        assert!(s.normalized().is_err());
    }
    let mut s = TerminalAutoModelSwitchSettings::default();
    s.trigger_keywords = vec!["x".repeat(MAX_AUTO_MODEL_SWITCH_BYTES + 1)];
    assert!(s.normalized().is_err());
}

#[test]
fn auto_model_switch_matches_real_quota_errors_only() {
    let s = TerminalAutoModelSwitchSettings::default();
    for text in [
        "403 error_code=TM.000010051 多模态功能或当前所选模型的使用权益已耗尽",
        "Quota exhausted",
        "insufficient credits",
        "insufficient balance",
        "Individual quota reached",
        "Third-party quota reached",
    ] {
        assert!(s.matches_trigger(text));
    }
    assert!(!s.matches_trigger("network timeout HTTP 503"));
    assert!(!s.matches_trigger("403 permission denied"));
}

struct TempSettings(std::path::PathBuf);
impl TempSettings {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!(
            "webclx-model-settings-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        Self(dir)
    }
}
impl Drop for TempSettings {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn auto_model_switch_legacy_file_without_new_keys_loads_defaults() {
    let dir = TempSettings::new();
    std::fs::write(
        dir.0.join(SETTINGS_FILE_NAME),
        serde_json::to_vec(&serde_json::json!({"workspace_dir":dir.0})).unwrap(),
    )
    .unwrap();
    assert_eq!(
        SettingsManager::load(&dir.0)
            .unwrap()
            .terminal_auto_model_switch_settings(),
        TerminalAutoModelSwitchSettings::default()
    );
}

#[tokio::test]
async fn auto_model_switch_file_round_trip_general_save_and_cache_updates() {
    let dir = TempSettings::new();
    let manager = SettingsManager::load(&dir.0).unwrap();
    let s: TerminalAutoModelSwitchSettings = serde_json::from_value(
        serde_json::json!({"enabled":true, "agents":{"CodeArts":{"models":["model-b","model-a"]}}}),
    )
    .unwrap();
    manager
        .update_terminal_auto_model_switch_settings(s)
        .unwrap();
    let probe = TerminalAutoModelSwitchProbe {
        probed_at: 123,
        models: vec!["model-c".into()],
        source_session: "s-test".into(),
        raw_excerpt: "选择模型".into(),
        parse_failure_reason: String::new(),
    };
    manager
        .update_terminal_auto_model_switch_probe("CodeArts".into(), probe.clone())
        .unwrap();
    save_settings(
        &manager,
        serde_json::from_value(serde_json::json!({"show_dot_entries":true})).unwrap(),
    )
    .await
    .unwrap();
    let raw: serde_json::Value =
        serde_json::from_slice(&std::fs::read(manager.config_path()).unwrap()).unwrap();
    assert_eq!(raw["terminal_auto_model_switch_enabled"], true);
    assert_eq!(
        raw["terminal_auto_model_switch_agents"]["CodeArts"]["models"],
        serde_json::json!(["model-b", "model-a"])
    );
    assert!(raw.get("terminal_auto_model_switch_settings").is_none());
    let loaded = SettingsManager::load(&dir.0)
        .unwrap()
        .terminal_auto_model_switch_settings();
    assert_eq!(loaded.probe_cache["CodeArts"], probe);
    assert_eq!(loaded.agents["CodeArts"].models, ["model-b", "model-a"]);
    let err = save_settings(&manager, serde_json::from_value(serde_json::json!({"terminal_auto_model_switch_agents":{"Codex":{"models":["x".repeat(65)]}}})).unwrap()).await.unwrap_err();
    assert_eq!(err.kind(), SettingsErrorKind::BadRequest);
    assert_eq!(
        SettingsManager::load(&dir.0)
            .unwrap()
            .terminal_auto_model_switch_settings(),
        loaded
    );
}
