//! 自动继续定时任务（cron）时间解析、活跃/避让窗口计算与过期任务归档。
//!
//! 复用 `runtime_paths_core::local_time` 的进程内本地时区转换原语（Unix 使用 `tzset`/`localtime_r`/`mktime`，
//! 非 Unix 回退 `time`），避免频繁 fork `/usr/bin/date` 进程，同时规避多线程进程下
//! `time::OffsetDateTime::now_local()` 退化为 UTC 的问题。

use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result};
use runtime_paths_core::local_time::{
    LocalDateTimeParts, local_calendar_to_epoch_secs, unix_epoch_to_local_parts,
};
use terminal_core::tmux_session_name;
use time::{Date, Month, OffsetDateTime};
use tracing::warn;

use super::super::tmux::tmux_socket_name;
use super::{TerminalManager, crontab::rewrite_crontab_without_markers};
use crate::atomic_file;

pub(super) const TERMINAL_AUTO_CONTINUE_RESET_GRACE_MS: u64 = 60_000;
pub(super) const TERMINAL_AUTO_CONTINUE_CRON_MARKER_PREFIX: &str = "webclx-auto-continue";
pub(super) const TERMINAL_AUTO_CONTINUE_HISTORY_FILE_NAME: &str =
    "terminal-auto-continue-history.json";
pub(super) const TERMINAL_AUTO_CONTINUE_HISTORY_MAX: usize = 200;

fn current_local_epoch_and_parts() -> Option<(i64, LocalDateTimeParts)> {
    let epoch_secs =
        i64::try_from(SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs()).ok()?;
    let parts = unix_epoch_to_local_parts(epoch_secs)?;
    Some((epoch_secs, parts))
}

/// Returns true when the current local time falls inside the configured
/// active window `HH:MM-HH:MM` (24h). Supports windows that cross midnight
/// (e.g. `22:00-08:00`). Empty or malformed windows are treated as "always
/// active" by the caller, so this only needs to handle the well-formed case.
pub(in crate::terminal) fn now_within_active_window(window: &str) -> bool {
    let Some((start, end)) = window.split_once('-') else {
        return false;
    };
    let Some(start_min) = parse_hhmm_to_minutes(start.trim(), false) else {
        return false;
    };
    let Some(end_min) = parse_hhmm_to_minutes(end.trim(), true) else {
        return false;
    };
    let Some((_, parts)) = current_local_epoch_and_parts() else {
        return false;
    };
    let now_min = u32::from(parts.hour) * 60 + u32::from(parts.minute);
    if start_min <= end_min {
        now_min >= start_min && now_min < end_min
    } else {
        // Crosses midnight, e.g. 22:00-08:00.
        now_min >= start_min || now_min < end_min
    }
}

fn parse_hhmm_to_minutes(value: &str, allow_next_day_endpoint: bool) -> Option<u32> {
    let (h, m) = value.split_once(':')?;
    let h: u32 = h.parse().ok()?;
    let m: u32 = m.parse().ok()?;
    (m < 60 && (h < 24 || (allow_next_day_endpoint && h == 24 && m == 0))).then_some(h * 60 + m)
}

/// Compute the epoch-millis timestamp of the end of the avoid window
/// `HH:MM-HH:MM` (24h). The end time is relative to today; if the end
/// minute has already passed today the window crosses midnight, so the
/// end falls tomorrow. Returns None on malformed input.
pub(in crate::terminal) fn avoid_window_end_epoch_millis(window: &str) -> Option<u64> {
    let (start, end) = window.split_once('-')?;
    let start_min = parse_hhmm_to_minutes(start.trim(), false)?;
    let end_min = parse_hhmm_to_minutes(end.trim(), false)?;
    let (_, parts) = current_local_epoch_and_parts()?;
    let now_min = u32::from(parts.hour) * 60 + u32::from(parts.minute);

    // If end <= start the window crosses midnight (e.g. 22:00-06:00).
    // In that case, if we are currently before end_min, the end is today;
    // otherwise the end is tomorrow.
    let mut end_date =
        Date::from_calendar_date(parts.year, Month::try_from(parts.month).ok()?, parts.day).ok()?;
    if end_min <= start_min && now_min >= end_min {
        end_date = end_date.next_day()?;
    }
    let epoch_secs = local_calendar_to_epoch_secs(
        end_date.year(),
        u8::from(end_date.month()),
        end_date.day(),
        u8::try_from(end_min / 60).ok()?,
        u8::try_from(end_min % 60).ok()?,
        0,
    )?;
    u64::try_from(epoch_secs)
        .ok()
        .map(|secs| secs.saturating_mul(1000))
}

/// Parses relative reset durations such as `7m51s`, `3h57m27s`, `45s`, `1d2h3m4s`, or `7m 51s`.
pub(in crate::terminal) fn parse_terminal_reset_duration_secs(value: &str) -> Option<u64> {
    let bytes = value.trim().as_bytes();
    if bytes.is_empty() {
        return None;
    }
    const MAX_RESET_DURATION_SECS: u64 = 30 * 86_400;
    let mut index = 0usize;
    let mut seen_units = 0u8;
    let mut total_secs = 0u64;
    let mut components = 0usize;

    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() {
            break;
        }
        let digit_start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == digit_start {
            return None;
        }
        let amount: u64 = std::str::from_utf8(&bytes[digit_start..index])
            .ok()?
            .parse()
            .ok()?;
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= bytes.len() {
            return None;
        }
        let (unit_bit, multiplier) = match bytes[index].to_ascii_lowercase() {
            b'd' => (1u8 << 0, 86_400u64),
            b'h' => (1u8 << 1, 3_600u64),
            b'm' => (1u8 << 2, 60u64),
            b's' => (1u8 << 3, 1u64),
            _ => return None,
        };
        index += 1;
        if index < bytes.len() && bytes[index].is_ascii_alphabetic() {
            return None;
        }
        if (seen_units & unit_bit) != 0 {
            return None;
        }
        seen_units |= unit_bit;
        total_secs = total_secs.checked_add(amount.checked_mul(multiplier)?)?;
        components += 1;
    }

    if components == 0 || total_secs == 0 || total_secs > MAX_RESET_DURATION_SECS {
        return None;
    }
    Some(total_secs)
}

pub(in crate::terminal) fn terminal_auto_continue_due_millis(
    reset_at: &str,
    now_millis: u64,
) -> Option<u64> {
    if let Some(duration_secs) = parse_terminal_reset_duration_secs(reset_at) {
        return Some(
            now_millis
                .saturating_add(duration_secs.saturating_mul(1000))
                .saturating_add(TERMINAL_AUTO_CONTINUE_RESET_GRACE_MS),
        );
    }
    let reset_millis = terminal_reset_time_epoch_millis(reset_at)?;
    let due_millis = reset_millis.saturating_add(TERMINAL_AUTO_CONTINUE_RESET_GRACE_MS);
    (due_millis > now_millis).then_some(due_millis)
}

pub(in crate::terminal) fn terminal_reset_time_epoch_millis(reset_at: &str) -> Option<u64> {
    let (year, month, day, hour, minute, second) = parse_terminal_reset_datetime(reset_at)?;
    let epoch_secs = local_calendar_to_epoch_secs(year, month, day, hour, minute, second)?;
    u64::try_from(epoch_secs)
        .ok()
        .map(|secs| secs.saturating_mul(1000))
}

fn parse_terminal_reset_datetime(reset_at: &str) -> Option<(i32, u8, u8, u8, u8, u8)> {
    let text = reset_at.trim().replace('T', " ");
    let mut parts = text.split_whitespace();
    let date_text = parts.next()?;
    let time_text = parts.next()?;
    if parts.next().is_some() {
        return None;
    }

    let normalized_date = date_text.replace('/', "-");
    let mut date_parts = normalized_date.split('-');
    let year: i32 = date_parts.next()?.parse().ok()?;
    let month: u8 = date_parts.next()?.parse().ok()?;
    let day: u8 = date_parts.next()?.parse().ok()?;
    if date_parts.next().is_some() {
        return None;
    }

    let mut time_parts = time_text.split(':');
    let hour: u8 = time_parts.next()?.parse().ok()?;
    let minute: u8 = time_parts.next()?.parse().ok()?;
    let second: u8 = match time_parts.next() {
        Some(value) => value.parse().ok()?,
        None => 0,
    };
    if time_parts.next().is_some() {
        return None;
    }

    Some((year, month, day, hour, minute, second))
}

pub(in crate::terminal) struct TerminalAutoContinueCronEntry {
    pub(in crate::terminal) fields: String,
    pub(in crate::terminal) sleep_seconds: u64,
}

pub(in crate::terminal) fn terminal_auto_continue_cron_entry(
    due_at_millis: u64,
) -> Result<TerminalAutoContinueCronEntry> {
    let due_seconds = due_at_millis / 1000;
    let sleep_seconds = due_seconds % 60;
    let minute_epoch = i64::try_from(due_seconds.saturating_sub(sleep_seconds))
        .context("auto-continue due timestamp exceeds i64 range")?;
    let parts = unix_epoch_to_local_parts(minute_epoch)
        .context("format terminal auto-continue cron time")?;
    let fields =
        format!("{:02} {:02} {:02} {:02} *", parts.minute, parts.hour, parts.day, parts.month);
    Ok(TerminalAutoContinueCronEntry {
        fields,
        sleep_seconds,
    })
}

pub(super) fn terminal_auto_continue_cron_marker(session_id: &str, signature: &str) -> String {
    format!("{}:{}:{}", TERMINAL_AUTO_CONTINUE_CRON_MARKER_PREFIX, session_id, signature)
}

pub(super) fn terminal_auto_continue_cron_marker_prefix(session_id: &str) -> String {
    format!("{}:{}:", TERMINAL_AUTO_CONTINUE_CRON_MARKER_PREFIX, session_id)
}

pub(super) fn terminal_auto_continue_due_marker_prefix(session_id: &str) -> String {
    format!("# webclx-auto-continue-due:{session_id}:")
}

pub(super) fn terminal_auto_continue_due_marker(
    session_id: &str,
    signature: &str,
    due_epoch_secs: u64,
) -> String {
    format!("# webclx-auto-continue-due:{session_id}:{signature}:{due_epoch_secs}")
}

pub(in crate::terminal) fn terminal_auto_continue_cron_script(
    marker: &str,
    session_id: &str,
    keyword: &str,
    reset_at: &str,
    sleep_seconds: u64,
) -> String {
    let marker_json = serde_json::to_string(marker).unwrap_or_else(|_| "\"\"".to_string());
    let session_id_json = serde_json::to_string(session_id).unwrap_or_else(|_| "\"\"".to_string());
    let keyword_json = serde_json::to_string(keyword).unwrap_or_else(|_| "\"\"".to_string());
    let reset_at_json = serde_json::to_string(reset_at).unwrap_or_else(|_| "\"\"".to_string());
    let tmux_target_json = serde_json::to_string(&tmux_session_name(session_id))
        .unwrap_or_else(|_| "\"\"".to_string());
    let tmux_socket_json =
        serde_json::to_string(&tmux_socket_name(session_id)).unwrap_or_else(|_| "\"\"".to_string());
    format!(
        r#"#!/usr/bin/env bash
set -u
MARKER={marker_json}
SESSION_ID={session_id_json}
KEYWORD={keyword_json}
RESET_AT={reset_at_json}
TMUX_TARGET={tmux_target_json}
TMUX_SOCKET={tmux_socket_json}
WEBCLX_BASE_URL="${{WEBCLX_BASE_URL:-http://127.0.0.1:${{WEBCLX_PORT:-11111}}}}"
sleep {sleep_seconds}
cleanup() {{
  current="$(crontab -l 2>/dev/null || true)"
  printf '%s\n' "$current" | grep -F -v "$MARKER" | crontab - 2>/dev/null || true
}}
trap cleanup EXIT
snapshot="$(tmux -L "$TMUX_SOCKET" capture-pane -p -t "$TMUX_TARGET" -S -80 2>/dev/null || true)"
if [ -z "$snapshot" ]; then
  exit 0
fi
SNAPSHOT="$snapshot" python3 - "$KEYWORD" "$RESET_AT" <<'PY'
import os
import sys
keyword = sys.argv[1]
reset_at = sys.argv[2]
snapshot = os.environ.get("SNAPSHOT", "")
compact_snapshot = " ".join(snapshot.split())
if keyword and keyword not in compact_snapshot:
    sys.exit(1)
if reset_at and reset_at not in compact_snapshot:
    sys.exit(1)
lines = snapshot.splitlines()
last_continue = max((index for index, line in enumerate(lines) if line.strip() in ("继续", "› 继续", "↳ 继续", "> 继续")), default=-1)
last_error = max((index for index, line in enumerate(lines) if (keyword and keyword in " ".join(line.split())) or (reset_at and reset_at in " ".join(line.split()))), default=-1)
if last_error < 0 or last_continue > last_error:
    sys.exit(1)
PY
if [ "$?" -ne 0 ]; then
  exit 0
fi
SESSION_ID_ENCODED="$(python3 - "$SESSION_ID" <<'PY'
import sys
from urllib.parse import quote
print(quote(sys.argv[1], safe=""))
PY
)"
curl -fsS --noproxy '*' -X POST \
  "$WEBCLX_BASE_URL/api/terminal/sessions/${{SESSION_ID_ENCODED}}/auto-continue" \
  -H 'Content-Type: application/json' \
  --data '{{"scheduled_reset":true}}' >/dev/null 2>&1 || true
"#
    )
}

/// Parse the 5-field cron schedule ("M H DoM Mo *") that this module itself
/// generates and compute, for the given reference year, the local epoch seconds
/// of its occurrence. Returns None when the fields are not the expected shape.
fn auto_continue_cron_occurrence_for_year(schedule_fields: &str, year: i32) -> Option<i64> {
    let parts: Vec<&str> = schedule_fields.split_whitespace().collect();
    if parts.len() != 5 || parts[4] != "*" {
        return None;
    }
    let minute: u8 = parts[0].parse().ok()?;
    let hour: u8 = parts[1].parse().ok()?;
    let day: u8 = parts[2].parse().ok()?;
    let month_num: u8 = parts[3].parse().ok()?;
    local_calendar_to_epoch_secs(year, month_num, day, hour, minute, 0)
}

/// Earliest local occurrence of the one-shot cron schedule at or after the
/// search start, checking the start year and the next year (a 5-field cron has
/// no year field, so the soonest valid occurrence is within at most one year).
fn auto_continue_cron_next_occurrence_epoch(schedule_fields: &str) -> Option<i64> {
    let (start_epoch, parts) = current_local_epoch_and_parts()?;
    for year in [parts.year, parts.year + 1] {
        if let Some(epoch) = auto_continue_cron_occurrence_for_year(schedule_fields, year)
            && epoch >= start_epoch
        {
            return Some(epoch);
        }
    }
    None
}

/// A snapshot of an expired auto-continue cron entry kept for the history view.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(in crate::terminal) struct ExpiredAutoContinueTaskRecord {
    pub marker: String,
    pub session_id: String,
    pub session_name: Option<String>,
    pub webclx_terminal_name: Option<String>,
    pub tmux_session_name: String,
    pub signature: String,
    pub schedule: String,
    pub expired_at: i64,
}

impl TerminalManager {
    /// Read the current auto-continue crontab, split it into still-valid and
    /// expired entries, purge the expired entries from crontab, and archive
    /// them into the history file. Returns (expired_records, crontab_error).
    ///
    /// `active_tasks` is the parsed view of every current crontab line; the
    /// caller keeps only the non-expired ones for the live list.
    pub(in crate::terminal) fn prune_expired_auto_continue_tasks(
        &self,
        active_tasks: &mut Vec<crate::terminal::TerminalAutoContinueTaskInfo>,
    ) -> (Vec<ExpiredAutoContinueTaskRecord>, Option<String>) {
        let history_path = self
            .state_file
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(TERMINAL_AUTO_CONTINUE_HISTORY_FILE_NAME);

        let now_epoch = current_local_epoch_and_parts()
            .map(|(epoch, _)| epoch)
            .unwrap_or_else(|| OffsetDateTime::now_utc().unix_timestamp());

        // Partition live tasks into expired / active. An entry is expired when its
        // intended fire moment has already passed: prefer the deterministic
        // `due_epoch` metadata written at install time; for legacy entries that
        // predate that metadata, fall back to checking whether this year's cron
        // occurrence is in the past (with a short grace for scheduling jitter).
        const LEGACY_GRACE_SECS: i64 = 15 * 60;
        let mut expired: Vec<ExpiredAutoContinueTaskRecord> = Vec::new();
        let mut expired_markers: Vec<String> = Vec::new();
        active_tasks.retain(|task| {
            let is_expired = if let Some(due_epoch) = task.due_epoch {
                now_epoch - due_epoch > LEGACY_GRACE_SECS
            } else {
                match auto_continue_cron_next_occurrence_epoch(&task.schedule) {
                    Some(epoch) => epoch - now_epoch > 86_400,
                    None => false,
                }
            };
            if is_expired {
                expired_markers.push(task.marker.clone());
                expired.push(ExpiredAutoContinueTaskRecord {
                    marker: task.marker.clone(),
                    session_id: task.session_id.clone(),
                    session_name: task.session_name.clone(),
                    webclx_terminal_name: task.webclx_terminal_name.clone(),
                    tmux_session_name: task.tmux_session_name.clone(),
                    signature: task.signature.clone(),
                    schedule: task.schedule.clone(),
                    expired_at: now_epoch,
                });
                false
            } else {
                true
            }
        });

        if expired.is_empty() {
            let history = load_auto_continue_history(&history_path).unwrap_or_default();
            return (history, None);
        }

        let crontab_error = match rewrite_crontab_without_markers(&expired_markers) {
            Ok(()) => None,
            Err(error) => {
                warn!("prune expired auto-continue crontab lines failed: {error}");
                Some(format!("清理过期定时任务失败: {error}"))
            }
        };

        let mut history = load_auto_continue_history(&history_path).unwrap_or_default();
        for record in &expired {
            history.retain(|item| item.marker != record.marker);
            history.insert(0, record.clone());
        }
        if history.len() > TERMINAL_AUTO_CONTINUE_HISTORY_MAX {
            history.truncate(TERMINAL_AUTO_CONTINUE_HISTORY_MAX);
        }
        if let Err(error) = save_auto_continue_history(&history_path, &history) {
            warn!("persist auto-continue history failed: {error}");
        }

        (history, crontab_error)
    }

    /// Wipe the archived expired-task history file. Returns the number of
    /// records that were removed. Missing file is treated as already empty.
    pub(in crate::terminal) fn clear_auto_continue_history(&self) -> Result<usize> {
        let history_path = self
            .state_file
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join(TERMINAL_AUTO_CONTINUE_HISTORY_FILE_NAME);
        let removed = match load_auto_continue_history(&history_path) {
            Ok(records) => records.len(),
            Err(_) => 0,
        };
        let _ = save_auto_continue_history(&history_path, &[]);
        Ok(removed)
    }
}

fn load_auto_continue_history(path: &Path) -> Result<Vec<ExpiredAutoContinueTaskRecord>> {
    let content = match fs::read_to_string(path) {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Vec::new());
        }
        Err(error) => {
            return Err(anyhow::anyhow!(error));
        }
    };
    let history: Vec<ExpiredAutoContinueTaskRecord> =
        serde_json::from_str(&content).unwrap_or_default();
    Ok(history)
}

fn save_auto_continue_history(
    path: &Path,
    history: &[ExpiredAutoContinueTaskRecord],
) -> Result<()> {
    let json = serde_json::to_string_pretty(history)?;
    atomic_file::write_atomic(path, json.as_bytes())
        .with_context(|| format!("write auto-continue history {}", path.display()))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_time_and_cron_entry_round_trip_in_process_without_subprocesses() {
        let reset_at = "2099-06-21 10:27:11";
        let reset_millis = terminal_reset_time_epoch_millis(reset_at).expect("reset millis");
        let due_millis =
            terminal_auto_continue_due_millis(reset_at, reset_millis - 1).expect("due millis");
        assert_eq!(due_millis, reset_millis + TERMINAL_AUTO_CONTINUE_RESET_GRACE_MS);

        let entry = terminal_auto_continue_cron_entry(due_millis).expect("cron entry");
        assert_eq!(entry.fields, "28 10 21 06 *");
        assert_eq!(entry.sleep_seconds, 11);

        let occurrence =
            auto_continue_cron_occurrence_for_year(&entry.fields, 2099).expect("occurrence");
        assert_eq!(u64::try_from(occurrence).unwrap() * 1000, reset_millis + 60_000 - 11_000);
    }

    #[test]
    fn reset_time_rejects_malformed_and_invalid_calendar_dates() {
        assert_eq!(terminal_reset_time_epoch_millis("not-a-date"), None);
        assert_eq!(terminal_reset_time_epoch_millis("2099-02-31 10:00:00"), None);
        assert_eq!(terminal_reset_time_epoch_millis("2099-06-21 25:00:00"), None);
    }

    #[test]
    fn parse_terminal_reset_duration_parses_agy_countdowns_and_rejects_invalid() {
        assert_eq!(parse_terminal_reset_duration_secs("7m51s"), Some(471));
        assert_eq!(parse_terminal_reset_duration_secs("3h57m27s"), Some(14_247));
        assert_eq!(parse_terminal_reset_duration_secs("45s"), Some(45));
        assert_eq!(parse_terminal_reset_duration_secs("1d2h3m4s"), Some(93_784));
        assert_eq!(parse_terminal_reset_duration_secs("7m 51s"), Some(471));
        assert_eq!(parse_terminal_reset_duration_secs("0s"), None);
        assert_eq!(parse_terminal_reset_duration_secs("2026-06-18 04:32:41"), None);
        assert_eq!(parse_terminal_reset_duration_secs("7m5m"), None);
        assert_eq!(parse_terminal_reset_duration_secs("5min"), None);
        assert_eq!(parse_terminal_reset_duration_secs("123"), None);

        let now = 1_700_000_000_000u64;
        assert_eq!(
            terminal_auto_continue_due_millis("7m51s", now),
            Some(now + 471_000 + TERMINAL_AUTO_CONTINUE_RESET_GRACE_MS)
        );
    }

    #[test]
    fn cron_script_recognizes_agy_continue_prompt_and_flags_scheduled_reset() {
        let script = terminal_auto_continue_cron_script(
            "webclx-auto-continue:s1:sig",
            "s1",
            "Individual quota reached",
            "7m51s",
            12,
        );
        assert!(script.contains("\"> 继续\""));
        assert!(script.contains("\"scheduled_reset\":true"));
    }
}
