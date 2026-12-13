use super::*;
use tokio::process::Command as AsyncCommand;

struct Fixture {
    id: String,
    dir: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let id = format!("s{}", nonce as u64);
        let dir = std::env::temp_dir().join(format!("webclx-shutdown-input-{nonce}"));
        fs::create_dir(&dir).unwrap();
        Self { id, dir }
    }

    async fn tmux(&self, args: &[&str]) {
        let mut command = AsyncCommand::from(super::super::tmux::isolated_tmux_command(&self.id));
        let output = tokio::time::timeout(
            Duration::from_secs(3),
            command.args(args).kill_on_drop(true).output(),
        )
        .await
        .expect("tmux test command timed out")
        .unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    }

    fn record(&self, command: String) -> TerminalResumeRestoreRecord {
        serde_json::from_value(serde_json::json!({
            "session_id": self.id,
            "path": self.dir,
            "user_name": default_terminal_user_name(),
            "name": "shutdown_restore_fixture",
            "resume_id": "01a267e7-7d28-7c73-bf34-31296091336e",
            "command": command,
            "program": "codebuddy",
            "source": "test",
            "updated_at": 1,
        }))
        .unwrap()
    }

    async fn restore(&self, record: TerminalResumeRestoreRecord) -> TerminalManager {
        let state_file = self.dir.join("sessions.json");
        persist_terminal_shutdown_restore_registry(
            &state_file.with_file_name(super::super::TERMINAL_SHUTDOWN_RESTORE_FILE_NAME),
            &TerminalShutdownRestoreRegistry {
                records: vec![record],
            },
        )
        .unwrap();
        let dir = self.dir.clone();
        tokio::time::timeout(
            Duration::from_secs(8),
            tokio::task::spawn_blocking(move || {
                TerminalManager::new_with_environment(
                    state_file,
                    TerminalEnvironmentSnapshot {
                        workspace_root: dir.clone(),
                        display_root: dir,
                        user_profile: runtime_paths::resolve_current_user_profile().unwrap(),
                        proxy_env: Vec::new(),
                    },
                    crate::quota_reset_cache::QuotaResetCache::new(),
                )
            }),
        )
        .await
        .expect("initial restore timed out")
        .unwrap()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        // Also runs on assertion failures; targets only this test's isolated PTY.
        let _ = destroy_tmux_session(&self.id);
        let _ = fs::remove_dir_all(&self.dir);
    }
}

#[tokio::test]
async fn shutdown_restore_existing_tmux_does_not_receive_resume_input() {
    let fixture = Fixture::new();
    let received = fixture.dir.join("received-input");
    let ready = fixture.dir.join("ready");
    let script = format!(
        "stty -echo -icanon; : > '{}'; : > '{}'; exec cat > '{}'",
        received.display(),
        ready.display(),
        received.display(),
    );
    fixture
        .tmux(&[
            "new-session",
            "-d",
            "-s",
            &tmux_session_name(&fixture.id),
            &script,
        ])
        .await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !ready.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    let command = "codebuddy --resume=01a267e7-7d28-7c73-bf34-31296091336e".to_string();
    let mut stored = StoredTerminalSession::new(
        fixture.id.clone(),
        fixture.dir.clone(),
        default_terminal_user_name(),
        "current_name".to_string(),
        String::new(),
        String::new(),
        TerminalSessionOrigin::Normal,
        String::new(),
    );
    stored.manually_renamed = true;
    let mut registry = StoredTerminalRegistry::default();
    registry.sessions.push(stored);
    registry.input_histories.insert(
        fixture.id.clone(),
        vec![TerminalInputHistoryEntry {
            text: "current user message".to_string(),
            created_at: 10,
        }],
    );
    fs::write(fixture.dir.join("sessions.json"), serde_json::to_vec(&registry).unwrap()).unwrap();
    let mut record = fixture.record(command);
    record.input_history.push(TerminalInputHistoryEntry {
        text: "stale saved message".to_string(),
        created_at: 1,
    });
    let manager = fixture.restore(record).await;
    // A marker after restore is a causal barrier: cat must consume any injected
    // bytes before it consumes this explicit test input.
    manager
        .send_session_input_silent(&fixture.id, "BARRIER\n".to_string())
        .unwrap();
    let bytes = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let bytes = fs::read(&received).unwrap();
            if bytes.ends_with(b"BARRIER\n") {
                break bytes;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        String::from_utf8(bytes).unwrap(),
        "BARRIER\n",
        "reattaching a surviving PTY must not type a resume command"
    );
    assert!(
        crate::lock_or_recover!(manager.state.read())
            .live_sessions
            .contains_key(&fixture.id)
    );
    let state = crate::lock_or_recover!(manager.state.read());
    assert_eq!(state.sessions_by_id[&fixture.id].name, "current_name");
    assert_eq!(state.input_histories[&fixture.id].entries[0].text, "current user message");
    drop(state);
    let remaining =
        load_terminal_shutdown_restore_registry(&manager.shutdown_restore_file).unwrap();
    assert!(
        remaining.records.is_empty(),
        "consumed restore records must not replay next restart"
    );
}

#[tokio::test]
async fn shutdown_restore_missing_tmux_executes_saved_command_once() {
    let fixture = Fixture::new();
    let marker = fixture.dir.join("restored");
    let command = format!("printf RESTORED >> '{}'", marker.display());
    let record = fixture.record(command);
    let manager = fixture.restore(record.clone()).await;
    tokio::time::timeout(Duration::from_secs(2), async {
        while !marker.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(fs::read_to_string(&marker).unwrap(), "RESTORED");
    let repeat = tokio::time::timeout(
        Duration::from_secs(3),
        tokio::task::spawn_blocking(move || {
            let result = manager.restore_shutdown_sessions(&[record]);
            assert_eq!(result.skipped.len(), 1);
            assert!(result.succeeded.is_empty());
            manager
        }),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(fs::read_to_string(&marker).unwrap(), "RESTORED");
    assert!(
        load_terminal_shutdown_restore_registry(&repeat.shutdown_restore_file)
            .unwrap()
            .records
            .is_empty()
    );
}

#[tokio::test]
async fn restart_restore_preserves_viewed_and_unread_output() {
    for path in ["live", "shutdown", "browser"] {
        for viewed in [true, false] {
            let fixture = Fixture::new();
            let frames = fixture.dir.join("frames");
            let ready = fixture.dir.join("ready");
            // The agent redraws saved history in multiple frames. Control the
            // output through a FIFO, without sending any terminal input.
            let script = format!(
                "stty -echo; mkfifo '{}'; printf 'Saved reply\\n'; : > '{}'; \
                 while IFS= read -r frame; do printf '\\033[2J\\033[H%s\\n' \"$frame\"; done < '{}'",
                frames.display(),
                ready.display(),
                frames.display(),
            );
            fixture
                .tmux(&[
                    "new-session",
                    "-d",
                    "-s",
                    &tmux_session_name(&fixture.id),
                    &script,
                ])
                .await;
            tokio::time::timeout(Duration::from_secs(2), async {
                while !ready.exists() {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            let mut writer = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(frames)
                .unwrap();
            let state_file = fixture.dir.join("sessions.json");
            let stored = StoredTerminalSession::new(
                fixture.id.clone(),
                fixture.dir.clone(),
                default_terminal_user_name(),
                "saved_name".to_string(),
                String::new(),
                String::new(),
                TerminalSessionOrigin::Normal,
                String::new(),
            );
            let mut registry = StoredTerminalRegistry::default();
            registry.sessions.push(stored);
            registry.output_observations.insert(
                fixture.id.clone(),
                TerminalOutputObservation {
                    fingerprint: Some(7),
                    last_output_at: 100,
                    last_viewed_output_at: if viewed { 100 } else { 50 },
                    ..Default::default()
                },
            );
            persist_terminal_registry(&state_file, &registry).unwrap();
            let manager = if path == "shutdown" {
                fixture
                    .restore(fixture.record("must_not_be_sent".to_string()))
                    .await
            } else {
                // Reproduce the initial state before deferred startup recovery:
                // the registry is loaded, tmux survives, live_sessions is empty.
                let empty = fixture.dir.join("empty.json");
                let manager = TerminalManager::new(empty);
                let (mut loaded, _, _) = load_terminal_state(&state_file, &HashSet::new());
                arm_output_observations_for_restore_locked(&mut loaded);
                *crate::lock_or_recover!(manager.state.write()) = loaded;
                let dir = fixture.dir.clone();
                let id = fixture.id.clone();
                tokio::time::timeout(
                    Duration::from_secs(8),
                    tokio::task::spawn_blocking(move || {
                        if path == "browser" {
                            manager
                                .get_for_connection(
                                    dir,
                                    Some(&id),
                                    runtime_paths::resolve_current_user_profile().unwrap(),
                                    Vec::new(),
                                    None,
                                    String::new(),
                                    String::new(),
                                    false,
                                )
                                .unwrap();
                        } else {
                            manager.restore_live_sessions();
                        }
                        manager
                    }),
                )
                .await
                .expect("reattach timed out")
                .unwrap()
            };
            let probe = |fingerprint, sequence| TerminalActivityProbe {
                session_id: fixture.id.clone(),
                live_last_output_at: 200,
                snapshot_fingerprint: Some(fingerprint),
                snapshot_probe_sequence: sequence,
                agent_activity: TerminalAgentActivity::default(),
                explicit_working_status: false,
                working_status: false,
                compacting_status: false,
                cline_idle_prompt: false,
                codex_idle_prompt: false,
                error_match: None,
                worked_status: true,
                pending_build: false,
                model_family: String::new(),
            };
            let expected = if viewed { "idle" } else { "completed" };
            for (index, frame) in ["Saved reply", "Restoring saved reply", "Saved reply"]
                .into_iter()
                .enumerate()
            {
                writeln!(writer, "{frame}").unwrap();
                let mut latest_snapshot = String::new();
                let fingerprint = tokio::time::timeout(Duration::from_secs(4), async {
                    loop {
                        let mut command = AsyncCommand::from(
                            super::super::tmux::isolated_tmux_command(&fixture.id),
                        );
                        let output = tokio::time::timeout(
                            Duration::from_secs(2),
                            command
                                .args([
                                    "capture-pane",
                                    "-p",
                                    "-J",
                                    "-t",
                                    &tmux_session_name(&fixture.id),
                                    "-S",
                                    "-200",
                                ])
                                .kill_on_drop(true)
                                .output(),
                        )
                        .await
                        .unwrap()
                        .unwrap();
                        assert!(output.status.success());
                        latest_snapshot = String::from_utf8_lossy(&output.stdout).into_owned();
                        if latest_snapshot
                            .lines()
                            .rev()
                            .map(str::trim_end)
                            .find(|line| !line.is_empty())
                            == Some(frame)
                        {
                            break terminal_output_fingerprint(&normalize_tmux_snapshot(
                                &output.stdout,
                            ));
                        }
                        tokio::time::sleep(Duration::from_millis(10)).await;
                    }
                })
                .await
                .unwrap_or_else(|_| panic!("{path}, viewed={viewed}, frame={frame}: agent redraw timed out; snapshot={latest_snapshot:?}"));
                let sequence = TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
                let activity = terminal_activity_snapshot_from_probe_locked(
                    &mut *crate::lock_or_recover!(manager.state.write()),
                    &probe(fingerprint, sequence),
                );
                assert_eq!(activity.state, expected, "{path}, viewed={viewed}, frame={index}");
            }
            manager.persist_state();
            let persisted = load_terminal_registry(&manager.state_file).unwrap();
            let observation = &persisted.output_observations[&fixture.id];
            assert_eq!(
                observation.last_output_at <= observation.last_viewed_output_at,
                viewed,
                "{path}"
            );
            assert_eq!(
                observation.last_viewed_output_at,
                if viewed {
                    observation.last_output_at
                } else {
                    50
                }
            );
            // A genuine new turn ends redraw protection and must become unread.
            manager.record_session_input(&fixture.id, "new task\r");
            let sequence = TERMINAL_ACTIVITY_PROBE_SEQUENCE.fetch_add(1, Ordering::SeqCst);
            let activity = terminal_activity_snapshot_from_probe_locked(
                &mut *crate::lock_or_recover!(manager.state.write()),
                &probe(123, sequence),
            );
            assert_eq!(activity.state, "completed", "new output after {path} must stay unread");
        }
    }
}
