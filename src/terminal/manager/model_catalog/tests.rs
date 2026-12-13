use super::*;
use std::cell::RefCell;

struct FakeProbe {
    frames: RefCell<Vec<Vec<u8>>>,
    keys: RefCell<Vec<String>>,
    panic_capture: bool,
}
impl ProbeIo for FakeProbe {
    fn capture(&self, _: Duration) -> Result<Vec<u8>> {
        if self.frames.borrow().is_empty() {
            if self.panic_capture {
                panic!("capture panic");
            }
            anyhow::bail!("capture failed");
        }
        Ok(self.frames.borrow_mut().remove(0))
    }
    fn key(&self, literal: bool, key: &str, _: Duration) -> Result<()> {
        self.keys.borrow_mut().push(format!("{literal}:{key}"));
        Ok(())
    }
}
fn composer(body: &str) -> Vec<u8> {
    format!("────────────────────────\n> {body}\n────────────────────────\n").into_bytes()
}
fn fake(frames: Vec<Vec<u8>>) -> FakeProbe {
    FakeProbe {
        frames: RefCell::new(frames),
        keys: RefCell::new(vec![]),
        panic_capture: false,
    }
}

#[test]
fn model_catalog_probe_opens_reads_and_escapes_without_selecting() {
    let io = fake(vec![
        composer(""),
        composer("/model"),
        b"Select model\n > 1. provider/model-a\n   2. model-b\n Esc to cancel".to_vec(),
    ]);
    let (models, reason, _) = probe_picker(&io, "CodeBuddy", "/model");
    assert_eq!(models, ["provider/model-a", "model-b"]);
    assert!(reason.is_empty());
    assert_eq!(*io.keys.borrow(), ["true:/model", "false:C-m", "false:Escape"]);
}

#[test]
fn model_catalog_probe_draft_unknown_and_existing_picker_send_no_keys() {
    for frame in [
        composer("user draft"),
        b"$ shell prompt".to_vec(),
        b"Select model\n  model-a".to_vec(),
    ] {
        let io = fake(vec![frame]);
        let (models, reason, _) = probe_picker(&io, "CodeBuddy", "/model");
        assert!(models.is_empty());
        assert!(!reason.is_empty());
        assert!(io.keys.borrow().is_empty());
    }
}

#[test]
fn model_catalog_probe_capture_failure_after_command_still_escapes() {
    let io = fake(vec![composer(""), composer("/model")]);
    let (models, reason, excerpt) = probe_picker(&io, "CodeBuddy", "/model");
    assert!(models.is_empty());
    assert!(reason.contains("capture failed"));
    assert!(excerpt.contains("/model"));
    assert_eq!(*io.keys.borrow(), ["true:/model", "false:C-m", "false:Escape"]);
}

#[test]
fn model_catalog_probe_rechecks_command_ownership_before_enter() {
    let io = fake(vec![composer(""), composer("/model user typed")]);
    assert!(probe_picker(&io, "CodeBuddy", "/model").0.is_empty());
    assert_eq!(*io.keys.borrow(), ["true:/model", "false:Escape"]);
}

#[test]
fn model_catalog_probe_unwind_also_escapes() {
    let mut io = fake(vec![composer("")]);
    io.panic_capture = true;
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        probe_picker(&io, "CodeBuddy", "/model")
    }));
    assert_eq!(*io.keys.borrow(), ["true:/model", "false:Escape"]);
}

fn session(id: &str, agent: &str, model: &str) -> TerminalSessionInfo {
    let path = std::env::temp_dir();
    StoredTerminalSession::new(
        id.into(),
        path.clone(),
        "root".into(),
        format!("test-{id}"),
        String::new(),
        String::new(),
        TerminalSessionOrigin::Normal,
        String::new(),
    )
    .info(
        &path,
        &path,
        TerminalActivitySnapshot::agent(Some(agent.into()), 0).with_model_family(model.into()),
        true,
    )
}

#[test]
fn model_catalog_session_selection_and_dynamic_agent_merge() {
    let sessions = vec![
        session("s-a", "UnlistedNativeAgent", "native-live"),
        session("s-b", "UnlistedNativeAgent", "other-live"),
    ];
    let error = select_session("UnlistedNativeAgent", None, &sessions).unwrap_err();
    assert_eq!(error.status, axum::http::StatusCode::CONFLICT);
    assert_eq!(error.candidates.len(), 2);
    assert_eq!(
        select_session("UnlistedNativeAgent", Some("s-b"), &sessions).unwrap(),
        Some("s-b".into())
    );
    assert!(select_session("WrongAgent", Some("s-b"), &sessions).is_err());
    assert_eq!(select_session("NoSessions", None, &sessions).unwrap(), None);
    assert_eq!(
        select_session("UnlistedNativeAgent", None, &sessions[..1]).unwrap(),
        Some("s-a".into())
    );
    let mut settings = TerminalAutoModelSwitchSettings::default();
    settings.agents.insert(
        "SavedInactive".into(),
        TerminalAutoModelSwitchAgentSettings::for_agent("SavedInactive"),
    );
    let view = build_view(settings, &sessions);
    let detected = view
        .agents
        .iter()
        .find(|s| s.agent == "UnlistedNativeAgent")
        .unwrap();
    assert!(detected.detected);
    assert_eq!(detected.live_sessions, 2);
    assert_eq!(detected.current_models, ["native-live", "other-live"]);
    assert_eq!(detected.resume_text, "继续");
    assert!(
        !view
            .agents
            .iter()
            .find(|s| s.agent == "SavedInactive")
            .unwrap()
            .detected
    );
}

struct TempApp(PathBuf);
impl Drop for TempApp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
struct TestServer(tokio::task::JoinHandle<()>);
impl Drop for TestServer {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn http_state(dir: &Path) -> crate::AppState {
    let home = dir.join("home");
    fs::create_dir_all(&home).unwrap();
    crate::AppState {
        static_dir: dir.join("static"),
        listen_addr: "127.0.0.1:0".parse().unwrap(),
        version: "p1-test".into(),
        app_dir: dir.to_path_buf(),
        local_api_token: Arc::from("isolated-test-token"),
        workspace_settings: SettingsManager::load(dir).unwrap(),
        auth_manager: crate::auth::AuthPresetManager::load(dir).unwrap(),
        codebuddy_manager: crate::codebuddy::CodeBuddyManager::load(
            dir.to_path_buf(),
            home.clone(),
        )
        .unwrap(),
        agy_manager: crate::agy::Manager::load(dir.to_path_buf(), home.clone()),
        devin_manager: crate::devin::DevinManager::load(dir.to_path_buf(), home.clone()),
        qoder_manager: crate::qoder::QoderManager::load(dir.to_path_buf(), home),
        codex_oauth_manager: crate::auth::CodexOAuthManager::new(),
        codex_proxy_history: crate::codex_proxy::CodexProxyHistory::new(),
        proxy_manager: crate::proxy::ProxyManager::load(dir).unwrap(),
        quota_reset_cache: crate::quota_reset_cache::QuotaResetCache::new(),
        quota_manager: crate::quota::QuotaConfigManager::load(dir),
        frpc_manager: crate::frpc::FrpcManager::load(dir, 0).unwrap(),
        frps_manager: crate::frpc::FrpsManager::load(dir).unwrap(),
        frp_role_manager: crate::frpc::FrpRoleManager::load(dir, 0).unwrap(),
        terminal_manager: TerminalManager::new(dir.join("terminal-sessions.json")),
        preset_test_scheduler: crate::auth::PresetTestScheduler::new(
            &dir.join("terminal-sessions.json"),
        ),
        workflow_scheduler: crate::workflow_scheduler::WorkflowScheduler::new(
            &dir.join("terminal-sessions.json"),
        ),
        agent_manager: crate::agent::AgentManager::new(dir),
        agent_config: crate::agent::AgentConfigManager::new(dir),
        collaboration_manager: crate::collaboration::CollaborationManager::new(dir),
    }
}

#[tokio::test]
async fn model_catalog_http_real_curl() {
    tokio::time::timeout(Duration::from_secs(20), async {
        let dir = TempApp(std::env::temp_dir().join(format!("webclx-model-http-{}-{}", std::process::id(), rand::random::<u64>())));
        fs::create_dir_all(&dir.0).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        // Exercise the production handlers, without starting/restarting the
        // main service or enabling its background agent/recovery loops.
        use axum::{Router, routing::{get, post}};
        let router = Router::new()
            .route("/api/terminal/auto-model-switch", get(super::super::super::get_auto_model_switch_settings).put(super::super::super::update_auto_model_switch_settings))
            .route("/api/terminal/model-catalog/probe", post(super::super::super::probe_terminal_model_catalog))
            .with_state(http_state(&dir.0));
        let _server = TestServer(tokio::spawn(async move { axum::serve(listener, router).await.unwrap(); }));
        let requests = [
            ("GET", "/api/terminal/auto-model-switch", None, 200),
            ("PUT", "/api/terminal/auto-model-switch", Some(r#"{"enabled":false,"agents":[{"agent":"CodeArts","enabled":true,"models":[" model-b ","model-a","model-b"],"switch_command":"/models","resume_text":"继续"}],"trigger_keywords":["TM.000010051"]}"#), 200),
            ("PUT", "/api/terminal/auto-model-switch", Some(r#"{"agents":[{"agent":" ","models":[]}]}"#), 400),
            ("POST", "/api/terminal/model-catalog/probe", Some(r#"{"agent":"CodeArts","session_id":"not-a-session"}"#), 400),
        ];
        for (method, path, body, status) in requests {
            let mut command = tokio::process::Command::new("curl");
            command.kill_on_drop(true).args(["-sS", "--noproxy", "*", "--max-time", "3", "-X", method, "-w", "\nHTTP_STATUS:%{http_code}\n"]);
            if let Some(body) = body { command.args(["-H", "Content-Type: application/json", "--data-raw", body]); }
            let output = tokio::time::timeout(Duration::from_secs(4), command.arg(format!("http://{address}{path}")).output()).await.unwrap().unwrap();
            assert!(output.status.success());
            let text = String::from_utf8(output.stdout).unwrap();
            println!("CURL {method} http://{address}{path}\nREQUEST {}\n{text}", body.unwrap_or(""));
            assert!(text.contains(&format!("HTTP_STATUS:{status}")), "{text}");
            if method == "PUT" && status == 200 {
                let json: serde_json::Value = serde_json::from_str(text.split("\nHTTP_STATUS:").next().unwrap()).unwrap();
                assert_eq!(json["agents"][0]["models"], serde_json::json!(["model-b", "model-a"]));
            }
        }
    }).await.expect("HTTP smoke exceeded 20s");
}
