use std::{
    collections::{HashMap, hash_map::DefaultHasher},
    hash::{Hash, Hasher},
};

use terminal_core::current_timestamp_millis;

use super::super::{TerminalOutputObservation, TerminalRestoreReplayState, TerminalState};
use super::error_detection::{compact_terminal_search_line, count_non_overlapping_matches};

/// 从关机/工作现场记录重建终端并发送 resume 命令后，CLI 会把历史画面重绘
/// 一遍。回放通常几秒内结束；这个上限只兜底持续动画的 TUI，不是等待启动成功。
const TERMINAL_RESTORE_REPLAY_VIEW_GRACE_MS: u64 = 60_000;
/// 回放结束的判据：连续多次扫描指纹不变（每次扫描至少间隔一个探针缓存周期）。
const TERMINAL_RESTORE_REPLAY_STABLE_SCANS: u32 = 3;

// Codex's status line and idle-composer braille particles are terminal UI, not
// conversation output. Normalize them only when the recognizable Codex footer
// identifies the composer layout; preserve all other programs and pane text.
pub(super) fn terminal_output_fingerprint(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    let Ok(text) = std::str::from_utf8(bytes) else {
        bytes.hash(&mut hasher);
        return hasher.finish();
    };
    let mut lines: Vec<&str> = text.lines().collect();
    if let Some(footer) = lines.iter().rposition(|line| {
        line.contains(" · Context ") && line.contains(" used · ") && line.contains(" · Fast ")
    }) {
        // The status/quota footer is refreshed by the TUI independently of agent output.
        lines[footer] = "";
        if footer >= 3 {
            let prompt = footer - 2;
            let clean: String = lines[prompt]
                .chars()
                .filter(|ch| !is_particle(*ch))
                .collect();
            if clean
                .trim()
                .strip_prefix('›')
                .is_some_and(|rest| rest.trim() == "Ask Codex to do anything")
                && [prompt - 1, prompt + 1].iter().all(|&row| {
                    lines[row]
                        .chars()
                        .all(|ch| ch.is_whitespace() || is_particle(ch))
                })
            {
                lines[prompt - 1] = "";
                lines[prompt] = "› Ask Codex to do anything";
                lines[prompt + 1] = "";
            }
        }
    }
    lines.hash(&mut hasher);
    hasher.finish()
}

fn is_particle(ch: char) -> bool {
    matches!(ch, '⠁' | '⠂' | '⠄' | '⠈' | '⠐' | '⠠' | '⡀' | '⢀')
}

pub(super) fn observe_terminal_output_locked(
    state: &mut TerminalState,
    session_id: &str,
    live_last_output_at: u64,
    snapshot_fingerprint: Option<u64>,
    snapshot_probe_sequence: u64,
) -> u64 {
    let observation = state
        .output_observations
        .entry(session_id.to_string())
        .or_default();

    let now = current_timestamp_millis();
    if let Some(fingerprint) = snapshot_fingerprint
        && snapshot_probe_sequence > observation.last_fingerprint_probe_sequence
    {
        observation.last_fingerprint_probe_sequence = snapshot_probe_sequence;
        if observation.rebaseline_after_restore {
            observation.rebaseline_after_restore = false;
            observation.fingerprint = Some(fingerprint);
            return observation.last_output_at;
        }
        match observation.fingerprint {
            None => {
                observation.fingerprint = Some(fingerprint);
                observation.last_output_at = observation.last_output_at.max(live_last_output_at);
            }
            Some(previous) if previous != fingerprint => {
                observation.fingerprint = Some(fingerprint);
                observation.last_output_at =
                    observation.last_output_at.max(live_last_output_at).max(now);
                if replay_pins_output_as_viewed(&mut state.restore_replay_states, session_id, now) {
                    observation.last_viewed_output_at = observation.last_output_at;
                } else {
                    observation.last_output_at = observation
                        .last_output_at
                        .max(observation.last_viewed_output_at.saturating_add(1));
                }
            }
            Some(_) => {
                advance_replay_stable_scan(&mut state.restore_replay_states, session_id, now)
            }
        }
    } else if snapshot_fingerprint.is_none() {
        observation.last_output_at = observation.last_output_at.max(live_last_output_at);
        if replay_pins_output_as_viewed(&mut state.restore_replay_states, session_id, now) {
            observation.last_viewed_output_at = observation.last_output_at;
        }
    }

    observation.last_output_at
}

/// 恢复回放期间的输出变化不算“新内容”：恢复前已查看过的终端继续把
/// last_viewed_output_at 锚定在最新输出上，恢复前的未查看终端保持未查看。
fn replay_pins_output_as_viewed(
    replay_states: &mut HashMap<String, TerminalRestoreReplayState>,
    session_id: &str,
    now: u64,
) -> bool {
    if replay_states
        .get(session_id)
        .is_some_and(|replay| now >= replay.until)
    {
        replay_states.remove(session_id);
        return false;
    }
    let Some(replay) = replay_states.get_mut(session_id) else {
        return false;
    };
    replay.saw_output_change = true;
    replay.stable_scans = 0;
    replay.viewed
}

/// 指纹连续稳定若干次说明 resume 回放已经收尾；之后的新输出重新按未查看处理。
fn advance_replay_stable_scan(
    replay_states: &mut HashMap<String, TerminalRestoreReplayState>,
    session_id: &str,
    now: u64,
) {
    let finished = replay_states.get(session_id).is_some_and(|replay| {
        now >= replay.until
            || (replay.saw_output_change
                && replay.stable_scans + 1 >= TERMINAL_RESTORE_REPLAY_STABLE_SCANS)
    });
    if finished {
        replay_states.remove(session_id);
    } else if let Some(replay) = replay_states
        .get_mut(session_id)
        .filter(|replay| replay.saw_output_change)
    {
        replay.stable_scans += 1;
    }
}

fn arm_replay_output_locked(state: &mut TerminalState, session_id: &str, clear_on_working: bool) {
    let viewed = state
        .output_observations
        .get(session_id)
        .is_none_or(|observation| observation.last_output_at <= observation.last_viewed_output_at);
    state.restore_replay_states.insert(
        session_id.to_string(),
        TerminalRestoreReplayState {
            until: current_timestamp_millis().saturating_add(TERMINAL_RESTORE_REPLAY_VIEW_GRACE_MS),
            stable_scans: 0,
            saw_output_change: false,
            clear_on_working,
            viewed,
        },
    );
}

/// Record the redraw window for an existing tmux session attached after a
/// service restart. A working pre-attach baseline skips the window entirely;
/// otherwise an explicit working signal can still end replay protection.
pub(in crate::terminal) fn arm_attach_replay_output_locked(
    state: &mut TerminalState,
    session_id: &str,
    baseline_working: bool,
) {
    if baseline_working {
        state.restore_replay_states.remove(session_id);
        if let Some(observation) = state.output_observations.get_mut(session_id) {
            observation.rebaseline_after_restore = false;
        }
    } else {
        arm_replay_output_locked(state, session_id, true);
    }
}

/// Record the redraw window after sending a resume command. A restored CLI can
/// temporarily render historical working UI, so working alone cannot end it.
pub(in crate::terminal) fn arm_restore_replay_output_locked(
    state: &mut TerminalState,
    session_id: &str,
) {
    arm_replay_output_locked(state, session_id, false);
}

pub(in crate::terminal) fn restore_replay_ends_on_working_locked(
    state: &TerminalState,
    session_id: &str,
) -> bool {
    state
        .restore_replay_states
        .get(session_id)
        .is_some_and(|replay| replay.clear_on_working)
}

/// 识别到真实工作/压缩/错误信号时立即结束回放窗口，后续输出按新内容处理。
pub(in crate::terminal) fn clear_restore_replay_output_locked(
    state: &mut TerminalState,
    session_id: &str,
) {
    state.restore_replay_states.remove(session_id);
}

pub(in crate::terminal) fn rebaseline_terminal_output_locked(
    state: &mut TerminalState,
    session_id: &str,
    snapshot_fingerprint: Option<u64>,
    snapshot_probe_sequence: u64,
) {
    let Some(fingerprint) = snapshot_fingerprint else {
        return;
    };
    let observation = state
        .output_observations
        .entry(session_id.to_string())
        .or_default();
    if snapshot_probe_sequence < observation.last_fingerprint_probe_sequence {
        return;
    }
    observation.last_fingerprint_probe_sequence = snapshot_probe_sequence;
    observation.fingerprint = Some(fingerprint);
}

pub(in crate::terminal) fn restore_system_probe_output_observation_locked(
    state: &mut TerminalState,
    session_id: &str,
    before: Option<&TerminalOutputObservation>,
    after_fingerprint: Option<u64>,
    snapshot_probe_sequence: u64,
) {
    let observation = state
        .output_observations
        .entry(session_id.to_string())
        .or_default();
    observation.fingerprint =
        after_fingerprint.or_else(|| before.and_then(|item| item.fingerprint));
    observation.last_fingerprint_probe_sequence = snapshot_probe_sequence;
    observation.rebaseline_after_restore = false;
    observation.last_output_at = before.map(|item| item.last_output_at).unwrap_or(0);
    observation.last_viewed_output_at = before.map(|item| item.last_viewed_output_at).unwrap_or(0);
}

pub(in crate::terminal) fn arm_output_observations_for_restore_locked(state: &mut TerminalState) {
    for observation in state.output_observations.values_mut() {
        observation.rebaseline_after_restore = true;
    }
}

/// Rebase a restored session's pane fingerprint before the first activity scan.
///
/// tmux attach/replay after a restart can redraw the same pane. The observation
/// must keep its old `last_output_at` for that restore-time fingerprint and let
/// the first scan consume the flag; otherwise restart alone can turn an already
/// viewed idle terminal back into `待查看`.
pub(in crate::terminal) fn prepare_restored_output_observation_locked(
    state: &mut TerminalState,
    session_id: &str,
    fingerprint: Option<u64>,
    snapshot_probe_sequence: u64,
) -> bool {
    let created = !state.output_observations.contains_key(session_id);
    if let Some(fingerprint) = fingerprint {
        rebaseline_terminal_output_locked(
            state,
            session_id,
            Some(fingerprint),
            snapshot_probe_sequence,
        );
    }
    state
        .output_observations
        .entry(session_id.to_string())
        .or_default()
        .rebaseline_after_restore = true;
    created
}

pub(super) fn mark_session_output_viewed_locked(
    state: &mut TerminalState,
    session_id: &str,
    snapshot_fingerprint: Option<u64>,
    snapshot_probe_sequence: u64,
) {
    let live_last_output_at = state
        .live_sessions
        .get(session_id)
        .filter(|session| session.is_alive())
        .map(|session| session.last_output_at())
        .unwrap_or(0);
    let last_output_at = observe_terminal_output_locked(
        state,
        session_id,
        live_last_output_at,
        snapshot_fingerprint,
        snapshot_probe_sequence,
    );
    let observation = state
        .output_observations
        .entry(session_id.to_string())
        .or_default();
    observation.last_viewed_output_at = observation.last_viewed_output_at.max(last_output_at);
    // 回放期间用户主动查看过：后续回放也视为已查看，避免再次翻回“待查看”。
    if let Some(replay) = state.restore_replay_states.get_mut(session_id) {
        replay.viewed = true;
    }
}

pub(super) fn find_terminal_output_match(
    text: &str,
    needle: &str,
) -> Option<(usize, String, usize)> {
    let needle_lower = needle.to_lowercase();
    if needle_lower.is_empty() {
        return None;
    }

    let text_lower = text.to_lowercase();
    let match_count = count_non_overlapping_matches(&text_lower, &needle_lower);
    if match_count == 0 {
        return None;
    }

    for (index, line) in text.lines().enumerate() {
        if line.to_lowercase().contains(&needle_lower) {
            return Some((index + 1, compact_terminal_search_line(line), match_count));
        }
    }

    Some((1, String::new(), match_count))
}

pub(in crate::terminal) fn should_notify_session_list_sync(
    cleanup_dirty: bool,
    _info_dirty: bool,
) -> bool {
    cleanup_dirty
}

#[cfg(test)]
mod tests {
    use super::terminal_output_fingerprint as fingerprint;

    fn pane(body: &str, top: &str, prompt: &str, bottom: &str) -> String {
        format!(
            "{body}\n{top}\n{prompt}\n{bottom}\n  gpt-6-astra low · Context 4% used · Fast off\n\n"
        )
    }

    #[test]
    fn idle_particles_do_not_make_viewed_output_new() {
        let still = pane("Completed", " ", "› Ask Codex to do anything", "");
        let first = pane("Completed", " ⠈  ⢀", "›⠁Ask Codex to do anything⡀ ", " ⠠ ⠐ ");
        let next = pane("Completed", "⠠ ⠂", "› Ask Codex to do anything ⠈⠁", "⢀");
        assert_eq!(fingerprint(still.as_bytes()), fingerprint(first.as_bytes()));
        assert_eq!(fingerprint(first.as_bytes()), fingerprint(next.as_bytes()));
        assert_ne!(
            fingerprint(first.as_bytes()),
            fingerprint(next.replace("Completed", "New reply").as_bytes())
        );
        assert_ne!(
            fingerprint(first.as_bytes()),
            fingerprint(
                next.replace("Ask Codex to do anything", "run tests")
                    .as_bytes()
            )
        );
    }

    #[test]
    fn quota_footer_updates_and_idle_particles_are_not_new_output() {
        let still = pane("Completed", "", "› Ask Codex to do anything", "")
            .replace("used · Fast", "used · 5h 9% left · Fast");
        let animated = pane("Completed", "⠁", "› Ask Codex to do anything ⠂", "⡀")
            .replace("used · Fast", "used · 5h 9% left · Fast");
        assert_eq!(fingerprint(still.as_bytes()), fingerprint(animated.as_bytes()));
        // Status/quota changes do not count as conversation output.
        assert_eq!(
            fingerprint(still.as_bytes()),
            fingerprint(still.replace("9% left", "7% left").as_bytes())
        );
        assert_ne!(
            fingerprint(still.as_bytes()),
            fingerprint(still.replace("Completed", "New reply").as_bytes())
        );
    }

    #[test]
    fn braille_in_output_and_other_programs_is_preserved() {
        let first = pane("Result ⠁", "", "› Ask Codex to do anything", "");
        assert_ne!(
            fingerprint(first.as_bytes()),
            fingerprint(first.replace("Result ⠁", "Result ⠂").as_bytes())
        );
        assert_ne!(fingerprint("⠁\n".as_bytes()), fingerprint("⠂\n".as_bytes()));
        let other = first.replace(" · Context ", " · Other ");
        assert_ne!(
            fingerprint(other.as_bytes()),
            fingerprint(other.replace("\n\n›", "\n⠁\n›").as_bytes())
        );
    }
}
