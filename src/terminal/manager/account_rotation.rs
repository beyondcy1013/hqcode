//! CodeBuddy / AGY quota recovery. Owns a bounded recovery operation, never an Agent lease.
use super::*;
use serde_json::{Value, json};
use std::sync::{LazyLock, Mutex};

const EXHAUSTED: &[&str] = &[
    "余额不足",
    "积分不足",
    "insufficient balance",
    "insufficient credits",
    "credit balance is too low",
    "您的使用量已超出频率限制",
    "额度已用尽",
    "Individual quota reached",
    "Third-party quota reached",
    "You have exhausted your quota on this model",
    "upgrade your subscription to increase your limits",
    "to increase your limits. Resets in",
    "配额超限",
    "额度不足",
    "超出使用限制",
    "使用量已超出",
    "Usage limit reached",
    "Quota exceeded",
    "Request limit reached",
    "Rate limit reached",
    "Rate limit exceeded",
    "insufficient quota",
    "Authentication expired. Please log back in.",
];
const RETRY_MS: u64 = 300_000;
const SUCCESS_COOLDOWN_MS: u64 = 20_000;
const CONTENT_CHANGED_COOLDOWN_MS: u64 = 45_000;
const AGY_MIN_USABLE_REMAINING_FRACTION: f64 = 0.05;
const DEFAULT_EXHAUSTED_QUARANTINE_MS: u64 = 3_600_000;
const RESET_TIME_GRACE_MS: u64 = 5_000;
const EXIT_POLL_INTERVAL: Duration = Duration::from_millis(300);
const EXIT_AGENT_GONE_FALLBACK_WAIT: Duration = Duration::from_secs(3);
const POST_RESUME_POLL_INTERVAL: Duration = Duration::from_millis(500);
const POST_RESUME_STABLE_GRACE: Duration = Duration::from_millis(800);
const POST_RESUME_FALLBACK_WAIT: Duration = Duration::from_secs(6);
const POST_RESUME_MAX_WAIT: Duration = Duration::from_secs(15);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgyModelFamily {
    Claude,
    Gemini,
}

#[cfg_attr(not(test), allow(dead_code))]
fn agy_model_family(pane: &str) -> Option<AgyModelFamily> {
    agy_model_family_with_home(pane, None)
}

fn agy_model_family_with_home(pane: &str, home: Option<&Path>) -> Option<AgyModelFamily> {
    // Only the real, most recent native footer identifies the active model.
    let footer = pane
        .lines()
        .rev()
        .filter(|l| !l.trim().is_empty())
        .take(10)
        .find(|l| l.contains("? for shortcuts") || l.contains("esc to cancel"))
        .map(|l| l.to_ascii_lowercase());
    if let Some(footer) = footer {
        if footer.contains("claude") || footer.contains("gpt") {
            return Some(AgyModelFamily::Claude);
        } else if footer.contains("gemini") {
            return Some(AgyModelFamily::Gemini);
        }
    }
    // When AGY exits or during turn execution, footer is absent. Check
    // banner/switch lines or user's settings.json under home.
    for line in pane.lines().rev().filter(|l| !l.trim().is_empty()).take(30) {
        let l = line.to_ascii_lowercase();
        if l.contains("antigravity cli") || l.starts_with("switched model to") {
            if l.contains("claude") || l.contains("gpt") {
                return Some(AgyModelFamily::Claude);
            } else if l.contains("gemini") {
                return Some(AgyModelFamily::Gemini);
            }
        }
    }
    if let Some(home) = home {
        let settings_path = home.join(".gemini/antigravity-cli/settings.json");
        if let Ok(content) = fs::read_to_string(settings_path) {
            if let Ok(v) = serde_json::from_str::<Value>(&content) {
                if let Some(model) = v.get("model").and_then(Value::as_str) {
                    let m = model.to_ascii_lowercase();
                    if m.contains("claude") || m.contains("gpt") {
                        return Some(AgyModelFamily::Claude);
                    } else if m.contains("gemini") {
                        return Some(AgyModelFamily::Gemini);
                    }
                }
            }
        }
        return Some(AgyModelFamily::Gemini);
    }
    None
}

fn agy_group_matches_family(group: &Value, family: AgyModelFamily) -> bool {
    let display_name = group["displayName"]
        .as_str()
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut bucket_ids = String::new();
    if let Some(buckets) = group["buckets"].as_array() {
        for bucket in buckets {
            bucket_ids.push_str(
                &bucket["bucketId"]
                    .as_str()
                    .unwrap_or("")
                    .to_ascii_lowercase(),
            );
        }
    }
    let label = format!(
        "{} {} {}",
        display_name,
        group["description"]
            .as_str()
            .unwrap_or("")
            .to_ascii_lowercase(),
        bucket_ids
    );
    match family {
        AgyModelFamily::Gemini => {
            label.contains("gemini")
                && !display_name.contains("argon")
                && !bucket_ids.contains("argon")
        }
        AgyModelFamily::Claude => {
            !label.contains("gemini") && ["claude", "3p", "gpt"].iter().any(|s| label.contains(s))
        }
    }
}

fn agy_model_matches_family(name: &str, family: AgyModelFamily) -> bool {
    let lower = name.to_ascii_lowercase();
    match family {
        AgyModelFamily::Gemini => lower.contains("gemini"),
        AgyModelFamily::Claude => lower.contains("claude") || lower.contains("gpt"),
    }
}

fn agy_remaining_fraction_usable(val: &Value) -> bool {
    val.as_f64()
        .is_some_and(|v| v.is_finite() && v >= AGY_MIN_USABLE_REMAINING_FRACTION && v <= 1.0)
}

fn parse_rfc3339_millis(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let parsed =
        time::OffsetDateTime::parse(trimmed, &time::format_description::well_known::Rfc3339)
            .ok()?;
    let millis = parsed.unix_timestamp_nanos() / 1_000_000;
    u64::try_from(millis).ok()
}

fn agy_quarantine_until_ms(summary: &Value, family: AgyModelFamily, now: u64) -> u64 {
    let default_until = now.saturating_add(DEFAULT_EXHAUSTED_QUARANTINE_MS);
    if summary["ok"] != true {
        return default_until;
    }
    let mut max_reset_ms: Option<u64> = None;
    let mut record_reset = |container: &Value| {
        if let Some(ms) = container
            .get("resetTime")
            .and_then(Value::as_str)
            .or_else(|| container.get("reset_time").and_then(Value::as_str))
            .and_then(parse_rfc3339_millis)
            && ms > now
        {
            max_reset_ms = Some(max_reset_ms.map_or(ms, |cur| cur.max(ms)));
        }
    };

    if let Some(groups) = summary["quotaSummary"]["groups"].as_array() {
        let matching: Vec<_> = groups
            .iter()
            .filter(|group| agy_group_matches_family(group, family))
            .collect();
        if !matching.is_empty() {
            for group in matching {
                if let Some(buckets) = group["buckets"].as_array() {
                    for bucket in buckets {
                        let blocking = bucket["disabled"] == true
                            || bucket["enabled"] == false
                            || !agy_remaining_fraction_usable(&bucket["remainingFraction"]);
                        if blocking {
                            record_reset(bucket);
                        }
                    }
                }
            }
            return max_reset_ms
                .map(|ms| ms.saturating_add(RESET_TIME_GRACE_MS).min(default_until))
                .unwrap_or(default_until);
        }
    }

    if let Some(models) = summary["models"].as_object() {
        for (name, model) in models {
            if !agy_model_matches_family(name, family) {
                continue;
            }
            if let Some(quota_info) = model.get("quotaInfo") {
                let blocking = model.get("disabled") == Some(&Value::Bool(true))
                    || !agy_remaining_fraction_usable(&quota_info["remainingFraction"]);
                if blocking {
                    record_reset(quota_info);
                }
            }
        }
    }

    max_reset_ms
        .map(|ms| ms.saturating_add(RESET_TIME_GRACE_MS).min(default_until))
        .unwrap_or(default_until)
}

fn usable_agy_quota(summary: &Value, family: AgyModelFamily) -> bool {
    if summary["ok"] != true {
        return false;
    }
    if let Some(groups) = summary["quotaSummary"]["groups"].as_array() {
        let matching: Vec<_> = groups
            .iter()
            .filter(|group| agy_group_matches_family(group, family))
            .collect();
        if !matching.is_empty() {
            return matching.iter().all(|group| {
                let Some(buckets) = group["buckets"].as_array() else {
                    return false;
                };
                let required_windows: &[&str] = if family == AgyModelFamily::Gemini
                    && !buckets.iter().any(|b| {
                        b["window"]
                            .as_str()
                            .or_else(|| b["bucketId"].as_str())
                            .unwrap_or("")
                            .to_ascii_lowercase()
                            .contains("weekly")
                    }) {
                    &["5h"]
                } else {
                    &["weekly", "5h"]
                };
                required_windows.iter().all(|window| {
                    let windows: Vec<_> = buckets
                        .iter()
                        .filter(|b| {
                            b["window"]
                                .as_str()
                                .or_else(|| b["bucketId"].as_str())
                                .unwrap_or("")
                                .to_ascii_lowercase()
                                .contains(window)
                        })
                        .collect();
                    windows.len() == 1
                        && agy_remaining_fraction_usable(&windows[0]["remainingFraction"])
                        && windows[0]["disabled"] != true
                        && windows[0]["enabled"] != false
                })
            });
        }
    }
    // When quotaSummary has no matching group (e.g. Gemini models which Google reports under `models`
    // instead of `retrieveUserQuotaSummary.groups`), inspect `models` map.
    if let Some(models) = summary["models"].as_object() {
        let matching_models: Vec<_> = models
            .iter()
            .filter(|(name, _)| agy_model_matches_family(name, family))
            .collect();
        if !matching_models.is_empty() {
            let any_usable = matching_models.iter().any(|(_, model)| {
                if model.get("disabled") == Some(&Value::Bool(true)) {
                    return false;
                }
                if let Some(quota_info) = model.get("quotaInfo") {
                    agy_remaining_fraction_usable(&quota_info["remainingFraction"])
                } else {
                    true
                }
            });
            return any_usable;
        }
    }
    false
}

fn agy_quota_error_is_auth_failure(summary: &Value) -> bool {
    if summary["ok"] == true {
        return false;
    }
    let Some(error) = summary.get("error").filter(|v| !v.is_null()) else {
        return false;
    };
    if error
        .get("code")
        .and_then(Value::as_i64)
        .is_some_and(|code| matches!(code, 401 | 403))
    {
        return true;
    }
    let lower = match error.as_str() {
        Some(text) => text.to_ascii_lowercase(),
        None => error.to_string().to_ascii_lowercase(),
    };
    [
        "oauth 刷新失败",
        "invalid_grant",
        "unauthenticated",
        "authentication expired",
        "please log back in",
        "缺少 oauth",
        "validation_required",
        "verify your account",
        "not eligible",
        "subscription_required",
    ]
    .iter()
    .any(|marker| lower.contains(marker))
}

#[derive(Clone, Copy)]
enum AccountAgent<'a> {
    CodeBuddy(&'a crate::codebuddy::CodeBuddyManager),
    Agy(&'a crate::agy::Manager),
    Qoder(&'a crate::qoder::QoderManager),
}
impl AccountAgent<'_> {
    fn block_international(self) -> bool {
        match self {
            Self::CodeBuddy(m) => m.block_international_auto_switch(),
            Self::Agy(_) => false,
            Self::Qoder(m) => m.block_international_auto_switch(),
        }
    }

    fn check_candidate_policy(self, account: &Value) -> Result<()> {
        if self.block_international() {
            anyhow::ensure!(
                account["variant"] != "ai" && account["variant"] != "intl",
                "已禁止自动切换到国际版账号，取消恢复"
            );
        }
        Ok(())
    }

    fn name(self) -> &'static str {
        match self {
            Self::CodeBuddy(_) => "CodeBuddy",
            Self::Agy(_) => "AGY",
            Self::Qoder(_) => "Qoder",
        }
    }
    fn composer(self) -> ComposerAgent {
        match self {
            Self::CodeBuddy(_) => ComposerAgent::CodeBuddy,
            Self::Agy(_) => ComposerAgent::Agy,
            Self::Qoder(_) => ComposerAgent::Qoder,
        }
    }
    fn manages_home(self, home: &std::path::Path) -> bool {
        match self {
            Self::CodeBuddy(m) => m.manages_home(home),
            Self::Agy(m) => m.manages_home(home),
            Self::Qoder(m) => m.manages_home(home),
        }
    }
    fn accounts(self) -> Vec<Value> {
        match self {
            Self::CodeBuddy(m) => m.list_accounts(),
            Self::Agy(m) => m
                .list()
                .into_iter()
                .map(|a| {
                    let is_paid = crate::agy::is_paid_quota_cache(&a["quota_cache"]);
                    json!({
                        "id":a["id"], "active":a["current"], "needsRelogin":a["valid"] != true,
                        "lastSwitchAt":a["last_switch_at"], "variant":"agy", "disabled":a["disabled"],
                        "isPaid": is_paid
                    })
                })
                .collect(),
            Self::Qoder(m) => m.list_accounts(),
        }
    }
    fn initial_quarantine_until_ms(
        self,
        id: &str,
        family: Option<AgyModelFamily>,
        now: u64,
    ) -> u64 {
        match self {
            Self::Agy(m) => {
                let cached = m.cached_quota(id);
                agy_quarantine_until_ms(&cached, family.unwrap_or(AgyModelFamily::Gemini), now)
            }
            Self::CodeBuddy(_) | Self::Qoder(_) => {
                now.saturating_add(DEFAULT_EXHAUSTED_QUARANTINE_MS)
            }
        }
    }
    async fn check_usable(
        self,
        id: &str,
        family: Option<AgyModelFamily>,
        now: u64,
    ) -> std::result::Result<(), u64> {
        let default_until = now.saturating_add(DEFAULT_EXHAUSTED_QUARANTINE_MS);
        match self {
            Self::CodeBuddy(m) => {
                let ok = tokio::time::timeout(Duration::from_secs(90), m.credits_account(id))
                    .await
                    .is_ok_and(|s| usable_credits(&s, now));
                if ok { Ok(()) } else { Err(default_until) }
            }
            Self::Agy(m) => {
                let family = family.unwrap_or(AgyModelFamily::Gemini);
                let live_res = tokio::time::timeout(Duration::from_secs(90), m.quota(id)).await;
                match live_res {
                    Ok(summary) if summary["ok"] == true => {
                        if usable_agy_quota(&summary, family) {
                            Ok(())
                        } else {
                            Err(agy_quarantine_until_ms(&summary, family, now))
                        }
                    }
                    Ok(summary) if agy_quota_error_is_auth_failure(&summary) => Err(default_until),
                    _ => {
                        let cached = m.cached_quota(id);
                        if cached["ok"] == true {
                            if usable_agy_quota(&cached, family) {
                                Ok(())
                            } else {
                                Err(agy_quarantine_until_ms(&cached, family, now))
                            }
                        } else if agy_quota_error_is_auth_failure(&cached) {
                            Err(default_until)
                        } else {
                            // If live query failed and no cached quota, assume candidate is usable rather than blocking rotation
                            Ok(())
                        }
                    }
                }
            }
            Self::Qoder(m) => {
                if m.is_usable(id) {
                    Ok(())
                } else {
                    Err(default_until)
                }
            }
        }
    }
    async fn apply(self, id: &str) -> Result<()> {
        match self {
            Self::CodeBuddy(m) => {
                let (m, id) = (m.clone(), id.to_owned());
                blocking(move || {
                    m.switch_account(&id)
                        .map(|_| ())
                        .map_err(anyhow::Error::msg)
                })
                .await
            }
            Self::Agy(m) => tokio::time::timeout(Duration::from_secs(90), m.apply(id))
                .await
                .context("AGY 账号切换超时（超过 90 秒）")?
                .map_err(anyhow::Error::msg),
            Self::Qoder(m) => {
                let (m, id) = (m.clone(), id.to_owned());
                blocking(move || {
                    m.switch_account(&id)
                        .map(|_| ())
                        .map_err(anyhow::Error::msg)
                })
                .await
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RecoveryCooldownKind {
    /// Failed on an unchanged error: back off for RETRY_MS on the same/unknown
    /// signature, while allowing a genuinely new signature immediately.
    FailedSameSignature,
    /// Error or content changed mid-recovery (e.g. "终端错误已变化，取消换号"):
    /// enforce a short stabilization cooldown even if signature shifts again.
    ContentChangedStabilize,
    /// Rotation succeeded and sent "继续": block the previous/unknown signature
    /// briefly so stale scrollback cannot trigger another switch immediately,
    /// while letting a distinct new quota error proceed right away.
    SucceededTransition,
}

impl RecoveryCooldownKind {
    fn duration_ms(self) -> u64 {
        match self {
            Self::FailedSameSignature => RETRY_MS,
            Self::ContentChangedStabilize => CONTENT_CHANGED_COOLDOWN_MS,
            Self::SucceededTransition => SUCCESS_COOLDOWN_MS,
        }
    }
}

#[derive(Clone, Debug)]
struct AttemptedRecovery {
    at: u64,
    signature: Option<String>,
    kind: RecoveryCooldownKind,
}

#[derive(Default)]
struct RotationState {
    running: HashSet<String>,
    /// Shared account pools currently rotating (`pool_key -> owner session_id`),
    /// so sessions sharing the same native credential store do not race each other.
    running_pools: HashMap<String, String>,
    attempted: HashMap<String, AttemptedRecovery>,
    phases: HashMap<String, String>,
    exhausted_accounts: HashMap<String, u64>,
    all_exhausted: HashMap<String, Vec<String>>,
    session_accounts: HashMap<String, String>,
}
static ROTATIONS: LazyLock<Mutex<RotationState>> = LazyLock::new(Mutex::default);
pub(super) fn exhaustion_keyword(keyword: &str) -> bool {
    EXHAUSTED.iter().any(|s| keyword.eq_ignore_ascii_case(s))
}

pub(super) fn is_agy_session(session: &TerminalSessionInfo) -> bool {
    if session.activity_agent.as_deref() == Some("AGY") {
        return true;
    }
    session.activity_error_keyword.as_deref().is_some_and(|kw| {
        kw.contains("Individual quota reached")
            || kw.contains("Third-party quota reached")
            || kw.contains("exhausted your quota on this model")
            || kw.contains("increase your limits")
            || kw.contains("to increase your limits. Resets in")
    })
}

pub(super) fn owns_agy_error(session: &TerminalSessionInfo) -> bool {
    owns_error(session) && is_agy_session(session)
}

pub(super) fn is_all_exhausted(session_id: &str, signature: &str) -> bool {
    if signature.is_empty() {
        return false;
    }
    crate::lock_or_recover!(ROTATIONS.lock())
        .all_exhausted
        .get(session_id)
        .is_some_and(|sigs| sigs.iter().any(|s| s == signature))
}

fn mark_all_exhausted(session_id: &str, signatures: impl IntoIterator<Item = String>) {
    let mut state = crate::lock_or_recover!(ROTATIONS.lock());
    let entry = state
        .all_exhausted
        .entry(session_id.to_owned())
        .or_default();
    for sig in signatures {
        let sig = sig.trim();
        if !sig.is_empty() && !entry.iter().any(|s| s == sig) {
            entry.push(sig.to_owned());
        }
    }
    if entry.is_empty() {
        state.all_exhausted.remove(session_id);
    }
}

pub(super) fn clear_all_exhausted(session_id: &str) {
    crate::lock_or_recover!(ROTATIONS.lock())
        .all_exhausted
        .remove(session_id);
}

fn unlock_blocked_rotations_locked(state: &mut RotationState) {
    state.all_exhausted.clear();
    state
        .attempted
        .retain(|_, entry| entry.kind != RecoveryCooldownKind::FailedSameSignature);
}

fn prune_expired_quarantines_locked(state: &mut RotationState, now: u64) -> bool {
    let before = state.exhausted_accounts.len();
    state.exhausted_accounts.retain(|_, until| *until > now);
    let expired = state.exhausted_accounts.len() < before;
    if expired {
        unlock_blocked_rotations_locked(state);
    }
    expired
}

fn clear_account_quarantine_in_state(state: &mut RotationState, account_id: &str) -> bool {
    let was_quarantined = state.exhausted_accounts.remove(account_id).is_some();
    if was_quarantined || !state.all_exhausted.is_empty() {
        unlock_blocked_rotations_locked(state);
    }
    was_quarantined
}

pub(in crate::terminal) fn clear_account_quarantine(account_id: &str) {
    let mut state = crate::lock_or_recover!(ROTATIONS.lock());
    clear_account_quarantine_in_state(&mut state, account_id);
}

pub(in crate::terminal) fn on_agy_quota_updated(account_id: &str, summary: &Value) {
    if usable_agy_quota(summary, AgyModelFamily::Gemini)
        || usable_agy_quota(summary, AgyModelFamily::Claude)
    {
        clear_account_quarantine(account_id);
    }
}

pub(in crate::terminal) fn on_codebuddy_credits_updated(account_id: &str, summary: &Value) {
    if usable_credits(summary, current_timestamp_millis()) {
        clear_account_quarantine(account_id);
    }
}

pub(super) fn prune_exhausted_sessions(sessions: &[TerminalSessionInfo]) {
    let active_by_id: HashMap<&str, &TerminalSessionInfo> =
        sessions.iter().map(|s| (s.id.as_str(), s)).collect();
    let mut state = crate::lock_or_recover!(ROTATIONS.lock());
    prune_expired_quarantines_locked(&mut state, current_timestamp_millis());
    state.all_exhausted.retain(|session_id, sigs| {
        let Some(session) = active_by_id.get(session_id.as_str()) else {
            return false;
        };
        if !matches!(session.activity_state.as_str(), "error" | "retrying")
            || !owns_agy_error(session)
        {
            return false;
        }
        let Some(current_sig) = session.activity_error_signature.as_deref() else {
            return false;
        };
        !current_sig.is_empty() && sigs.iter().any(|s| s == current_sig)
    });
    state
        .session_accounts
        .retain(|session_id, _| active_by_id.contains_key(session_id.as_str()));
}

pub(super) fn should_defer_reset_schedule(
    session: &TerminalSessionInfo,
    agy_auto_switch_enabled: bool,
) -> bool {
    if recovering(&session.id) {
        return true;
    }
    if agy_auto_switch_enabled && owns_agy_error(session) {
        let sig = session.activity_error_signature.as_deref().unwrap_or("");
        return !is_all_exhausted(&session.id, sig);
    }
    false
}

pub(super) fn suppress_deferred_reset_times(
    sessions: &mut [TerminalSessionInfo],
    agy_auto_switch_enabled: bool,
) {
    for session in sessions.iter_mut() {
        if should_defer_reset_schedule(session, agy_auto_switch_enabled) {
            session.activity_error_auto_continue_at = None;
        }
    }
}

pub(super) fn owns_error(session: &TerminalSessionInfo) -> bool {
    let has_exhaustion_keyword = session
        .activity_error_keyword
        .as_deref()
        .is_some_and(exhaustion_keyword);
    if !has_exhaustion_keyword {
        return false;
    }
    if matches!(session.activity_agent.as_deref(), Some("CodeBuddy" | "AGY" | "Qoder")) {
        return true;
    }
    // When AGY, CodeBuddy, or Qoder exits to the shell upon quota exhaustion,
    // activity_agent becomes None. Specific exhaustion keywords prove
    // that this session belongs to AGY / CodeBuddy / Qoder rotation.
    if let Some(keyword) = session.activity_error_keyword.as_deref() {
        if keyword.contains("Individual quota reached")
            || keyword.contains("Third-party quota reached")
            || keyword.contains("exhausted your quota on this model")
            || keyword.contains("increase your limits")
            || keyword.contains("您的使用量已超出频率限制")
            || keyword.contains("额度已用尽")
            || keyword.contains("配额超限")
            || keyword.contains("额度不足")
            || keyword.contains("超出使用限制")
            || keyword.contains("使用量已超出")
            || keyword.contains("Usage limit reached")
            || keyword.contains("Quota exceeded")
            || keyword.contains("Request limit reached")
            || keyword.contains("Rate limit")
            || keyword.contains("insufficient quota")
            || (session.activity_agent.is_none()
                && keyword.contains("Authentication expired. Please log back in."))
        {
            return true;
        }
    }
    false
}

pub(super) fn recovering(session_id: &str) -> bool {
    crate::lock_or_recover!(ROTATIONS.lock())
        .running
        .contains(session_id)
}

struct RecoveryGuard(String);
impl Drop for RecoveryGuard {
    fn drop(&mut self) {
        let mut state = crate::lock_or_recover!(ROTATIONS.lock());
        state.running.remove(&self.0);
        state.phases.remove(&self.0);
        state.running_pools.retain(|_, owner| owner != &self.0);
    }
}

fn session_pool_key(session: &TerminalSessionInfo) -> Option<String> {
    let user = session.user_name.trim();
    if user.is_empty() {
        return None;
    }
    let agent = if is_agy_session(session) {
        "AGY"
    } else if matches!(session.activity_agent.as_deref(), Some("CodeBuddy"))
        || session
            .activity_error_keyword
            .as_deref()
            .is_some_and(|kw| kw.contains("您的使用量已超出频率限制") || kw.contains("额度已用尽"))
    {
        "CodeBuddy"
    } else if matches!(session.activity_agent.as_deref(), Some("Qoder")) {
        "Qoder"
    } else {
        return None;
    };
    Some(format!("{agent}:{user}"))
}

fn attach_pool(session_id: &str, pool_key: &str) -> Result<()> {
    let mut state = crate::lock_or_recover!(ROTATIONS.lock());
    if let Some(owner) = state.running_pools.get(pool_key)
        && owner != session_id
    {
        anyhow::bail!("同账号池终端 {owner} 正在换号中，请稍候");
    }
    state
        .running_pools
        .insert(pool_key.to_string(), session_id.to_string());
    Ok(())
}

#[cfg_attr(not(test), allow(dead_code))]
fn claim(session_id: &str, signature: Option<&str>, now: u64) -> Option<RecoveryGuard> {
    claim_with_pool(session_id, None, signature, now)
}

fn claim_with_pool(
    session_id: &str,
    pool_key: Option<&str>,
    signature: Option<&str>,
    now: u64,
) -> Option<RecoveryGuard> {
    let mut state = crate::lock_or_recover!(ROTATIONS.lock());
    state
        .attempted
        .retain(|_, entry| now.saturating_sub(entry.at) < entry.kind.duration_ms());
    prune_expired_quarantines_locked(&mut state, now);
    if state.running.contains(session_id) {
        return None;
    }
    if let Some(pool_key) = pool_key
        && state.running_pools.contains_key(pool_key)
    {
        return None;
    }
    if let Some(prev) = state.attempted.get(session_id) {
        let blocked = match prev.kind {
            RecoveryCooldownKind::ContentChangedStabilize => true,
            RecoveryCooldownKind::FailedSameSignature
            | RecoveryCooldownKind::SucceededTransition => {
                match (prev.signature.as_deref(), signature) {
                    (Some(a), Some(b)) => a == b,
                    _ => true,
                }
            }
        };
        if blocked {
            return None;
        }
    }
    state.running.insert(session_id.into());
    if let Some(pool_key) = pool_key {
        state
            .running_pools
            .insert(pool_key.to_string(), session_id.to_string());
    }
    Some(RecoveryGuard(session_id.into()))
}

fn phase(id: &str, stage: &str) {
    crate::lock_or_recover!(ROTATIONS.lock())
        .phases
        .insert(id.into(), stage.into());
    info!(session_id = id, phase = stage, "Agent account recovery progress");
}

fn claim_status(id: &str) -> String {
    let state = crate::lock_or_recover!(ROTATIONS.lock());
    if state.running.contains(id) {
        format!(
            "正在恢复：{}",
            state
                .phases
                .get(id)
                .map(String::as_str)
                .unwrap_or("核查原生错误")
        )
    } else {
        let now = current_timestamp_millis();
        match state.attempted.get(id) {
            Some(entry) => {
                let seconds = (entry
                    .at
                    .saturating_add(entry.kind.duration_ms())
                    .saturating_sub(now)
                    + 999)
                    / 1000;
                match entry.kind {
                    RecoveryCooldownKind::FailedSameSignature => {
                        format!("上次恢复失败，{} 秒后重试", seconds)
                    }
                    RecoveryCooldownKind::ContentChangedStabilize => {
                        format!("终端内容已变化，冷却中，{} 秒后可重试", seconds)
                    }
                    RecoveryCooldownKind::SucceededTransition => {
                        format!("刚刚已完成换号恢复，缓冲中，{} 秒后可重试", seconds)
                    }
                }
            }
            None => "上次恢复失败，0 秒后重试".to_string(),
        }
    }
}

fn finish_success(id: &str) {
    finish_success_at(id, current_timestamp_millis());
}

fn finish_success_at(id: &str, now: u64) {
    // Keep a short transition cooldown on the just-recovered signature so
    // stale scrollback right after "继续" cannot re-trigger a switch, while a
    // genuinely new quota error signature still tries the next account immediately.
    let mut state = crate::lock_or_recover!(ROTATIONS.lock());
    if let Some(prev) = state.attempted.get_mut(id) {
        prev.at = now;
        prev.kind = RecoveryCooldownKind::SucceededTransition;
    }
    state.all_exhausted.remove(id);
}

fn mark_content_changed_cooldown(id: &str, signature: Option<String>, now: u64) {
    crate::lock_or_recover!(ROTATIONS.lock()).attempted.insert(
        id.into(),
        AttemptedRecovery {
            at: now,
            signature,
            kind: RecoveryCooldownKind::ContentChangedStabilize,
        },
    );
}

fn has_bogus_shell_continue(snapshot: &[u8]) -> bool {
    let text = String::from_utf8_lossy(snapshot);
    text.contains("继续: 未找到命令") || text.contains("继续: command not found")
}

fn has_native_error_prefix(line: &str) -> bool {
    line.starts_with("⚠ ")
        || line.starts_with("└ ")
        || line.starts_with("API Error:")
        || line.starts_with("Error:")
        || line.starts_with("✕ ")
        || line.starts_with("✖ ")
}

fn is_wrapped_error_boundary(line: &str) -> bool {
    has_native_error_prefix(line)
        || line.starts_with('>')
        || line.starts_with('›')
        || line.starts_with('─')
        || line.starts_with("Error ID:")
        || line.starts_with("? for shortcuts")
}

fn strip_whitespace_ascii_lower(text: &str) -> String {
    text.chars()
        .filter(|c| !c.is_whitespace())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

fn exhaustion(snapshot: &[u8], respect_interrupt: bool) -> Option<TerminalErrorKeywordMatch> {
    error_detection::terminal_error_keyword_match_from_snapshot(
        snapshot,
        30,
        &EXHAUSTED.iter().map(|s| (*s).into()).collect::<Vec<_>>(),
        &[],
        respect_interrupt,
    )
    .filter(|m| !m.input_queued && (!m.continue_sent || has_bogus_shell_continue(snapshot)))
    .filter(|m| {
        let text = String::from_utf8_lossy(snapshot);
        let mut lines: Vec<&str> = text
            .lines()
            .rev()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .take(30)
            .collect();
        lines.reverse();
        let needle = m.keyword.to_ascii_lowercase();
        let squashed_needle = strip_whitespace_ascii_lower(&m.keyword);
        lines.iter().enumerate().any(|(i, line)| {
            let lower = line.to_ascii_lowercase();
            if lower.contains(&needle)
                && (has_native_error_prefix(line)
                    || lower.contains("resets in")
                    || lower.contains("to increase your limits"))
            {
                return true;
            }
            if !has_native_error_prefix(line) {
                return false;
            }
            let mut window = vec![*line];
            for next in lines.iter().skip(i + 1).take(2) {
                if is_wrapped_error_boundary(next) {
                    break;
                }
                window.push(*next);
            }
            window.join(" ").to_ascii_lowercase().contains(&needle)
                || (!squashed_needle.is_empty()
                    && strip_whitespace_ascii_lower(&window.concat()).contains(&squashed_needle))
        })
    })
}

fn usable_credits(summary: &Value, now: u64) -> bool {
    // Points from expired packages must not make an account appear usable.
    summary["ok"] == true
        && summary["resources"].as_array().is_some_and(|resources| {
            resources.iter().any(|r| {
                r["remaining"]
                    .as_f64()
                    .is_some_and(|v| v.is_finite() && v > 0.0)
                    && r["expired"] != true
                    && r["expireAt"].as_u64().is_none_or(|at| at > now)
            })
        })
}

fn agy_max_last_switch_at(accounts: &[Value]) -> Option<i64> {
    accounts
        .iter()
        .filter_map(|a| a["lastSwitchAt"].as_i64())
        .max()
}

fn account_changed_externally(
    is_agy: bool,
    fresh_accounts: &[Value],
    original: &str,
    initial_agy_max_switch_at: Option<i64>,
) -> bool {
    if is_agy {
        agy_max_last_switch_at(fresh_accounts) != initial_agy_max_switch_at
    } else {
        !fresh_accounts
            .iter()
            .any(|a| a["id"] == original && a["active"] == true)
    }
}

fn exhausted_account_to_quarantine(
    is_agy: bool,
    recorded_session_account: Option<&str>,
    original: &str,
) -> String {
    if is_agy && let Some(acc) = recorded_session_account.filter(|s| !s.is_empty()) {
        acc.to_owned()
    } else {
        original.to_owned()
    }
}

fn candidates(accounts: Vec<Value>, now: u64, block_international: bool) -> Vec<Value> {
    if !accounts.iter().any(|a| a["active"] == true) {
        return vec![];
    }
    // Regional policy applies only to automatic recovery; native manual
    // account switching remains available independently of this setting.
    let state = crate::lock_or_recover!(ROTATIONS.lock());
    let mut accounts: Vec<_> = accounts
        .iter()
        .filter(|a| {
            a["active"] != true
                && a["disabled"] != true
                && (!block_international || (a["variant"] != "ai" && a["variant"] != "intl"))
                && a["needsRelogin"] != true
                && !state
                    .exhausted_accounts
                    .get(a["id"].as_str().unwrap_or(""))
                    .is_some_and(|at| *at > now)
        })
        .cloned()
        .collect();
    accounts.sort_by_key(|a| {
        (
            !a["isPaid"].as_bool().unwrap_or(false),
            a["lastSwitchAt"].as_i64().unwrap_or(0),
            a["id"].as_str().unwrap_or("").to_owned(),
        )
    });
    accounts
}

fn shell_ready(text: &str) -> bool {
    let last = text
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    (last.starts_with('[') && (last.ends_with("#") || last.ends_with("$")))
        || (last.contains('@')
            && last.contains(':')
            && (last.ends_with('#') || last.ends_with('$')))
        || matches!(last, "#" | "$")
}

pub(super) fn schedule(
    manager: &TerminalManager,
    codebuddy: &crate::codebuddy::CodeBuddyManager,
    agy: &crate::agy::Manager,
    qoder: &crate::qoder::QoderManager,
    sessions: &[TerminalSessionInfo],
    immediate_auto_continue_enabled: bool,
    agy_auto_switch_enabled: bool,
    active_window_allows_immediate: bool,
) {
    if !active_window_allows_immediate {
        return;
    }
    for session in sessions {
        if !owns_error(session) || session.hidden || session.activity_error_input_queued {
            continue;
        }
        if is_agy_session(session) {
            if !agy_auto_switch_enabled {
                continue;
            }
            if session
                .activity_error_signature
                .as_deref()
                .is_some_and(|sig| is_all_exhausted(&session.id, sig))
            {
                continue;
            }
        } else if !immediate_auto_continue_enabled {
            continue;
        }
        let pool_key = session_pool_key(session);
        let Some(guard) = claim_with_pool(
            &session.id,
            pool_key.as_deref(),
            session.activity_error_signature.as_deref(),
            current_timestamp_millis(),
        ) else {
            continue;
        };
        let manager = manager.clone();
        let codebuddy = codebuddy.clone();
        let agy = agy.clone();
        let qoder = qoder.clone();
        let id = session.id.clone();
        let trigger_signature = session.activity_error_signature.clone();
        tokio::spawn(async move {
            let _guard = guard;
            if let Err(error) =
                recover(&manager, &codebuddy, &agy, &qoder, &id, true, trigger_signature).await
            {
                warn!("Agent account recovery {id}: {error:#}");
                toast(&manager, &id, &format!("自动换号恢复停止：{error}"), "warn");
            }
        });
    }
}

fn toast(manager: &TerminalManager, id: &str, message: &str, tone: &str) {
    let _ = manager.event_sender.send(TerminalManagerEvent::Toast {
        session_id: id.into(),
        message: message.into(),
        tone: tone.into(),
    });
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .context("恢复任务异常")?
}

async fn snapshot(id: &str) -> Result<Vec<u8>> {
    let id = id.to_owned();
    blocking(move || capture_tmux_recent_pane_snapshot(&id)).await
}

async fn visible_snapshot(id: &str) -> Result<Vec<u8>> {
    let id = id.to_owned();
    blocking(move || capture_tmux_visible_text_pane_snapshot(&id)).await
}

async fn visible_styled_snapshot(id: &str) -> Result<Vec<u8>> {
    let id = id.to_owned();
    blocking(move || capture_tmux_visible_styled_pane_snapshot(&id)).await
}

async fn activity(id: &str) -> Result<TerminalAgentActivity> {
    let id = id.to_owned();
    blocking(move || Ok(TerminalAgentDetector::new_fresh().detect(&id))).await
}

async fn input(manager: &TerminalManager, id: &str, text: &str) -> Result<()> {
    let (manager, id, text) = (manager.clone(), id.to_owned(), text.to_owned());
    blocking(move || manager.send_session_input_silent(&id, text)).await
}

pub(in crate::terminal) async fn manual_recover(
    manager: &TerminalManager,
    codebuddy: &crate::codebuddy::CodeBuddyManager,
    agy: &crate::agy::Manager,
    qoder: &crate::qoder::QoderManager,
    id: &str,
) -> Result<Value> {
    let _guard = claim(id, None, current_timestamp_millis())
        .ok_or_else(|| anyhow::anyhow!(claim_status(id)))?;
    clear_all_exhausted(id);
    recover(manager, codebuddy, agy, qoder, id, true, None).await
}

fn stopped_resume_info(
    before: &[u8],
    after: &[u8],
    program: &str,
    known: Option<&terminal_core::ResumeCommandInfo>,
) -> Result<terminal_core::ResumeCommandInfo> {
    const MARKER: &str = "To resume this session:";
    let before = String::from_utf8_lossy(before);
    let after = String::from_utf8_lossy(after);
    let native = after
        .rsplit_once(MARKER)
        .and_then(|(_, tail)| terminal_core::resume_command_info_from_text(tail))
        .filter(|info| info.program == program);
    if program == "codebuddy" {
        let info = native.context("CodeBuddy 已退出，但未提取到原生退出恢复命令，未切换账号")?;
        anyhow::ensure!(
            terminal_core::codebuddy_session_id_from_path(std::path::Path::new(&format!(
                "/.codebuddy/projects/native/{}.jsonl",
                info.resume_id
            )))
            .is_some(),
            "原生退出 ID 无效，未切换账号"
        );
        if let Some(known) = known {
            anyhow::ensure!(
                known.resume_id == info.resume_id,
                "原生退出 ID 与运行中会话不符，未切换账号"
            );
        } else {
            anyhow::ensure!(
                after.matches(MARKER).count() > before.matches(MARKER).count()
                    || before
                        .rsplit_once(MARKER)
                        .and_then(|(_, tail)| terminal_core::resume_command_info_from_text(tail))
                        .is_none_or(
                            |old| old.program != info.program || old.resume_id != info.resume_id
                        ),
                "没有新的原生退出提示，未使用旧 ID 换号"
            );
        }
        Ok(info)
    } else if program == "agy" {
        const AGY_MARKER: &str = "Resume with";
        let native_agy = after
            .rsplit_once(AGY_MARKER)
            .and_then(|(_, tail)| terminal_core::resume_command_info_from_text(tail))
            .filter(|info| info.program == "agy")
            .or_else(|| {
                terminal_core::resume_command_info_from_text(&after)
                    .filter(|info| info.program == "agy")
            });
        let info = native_agy
            .or_else(|| known.cloned())
            .context("AGY 已退出，但未提取到原生退出恢复命令，未切换账号")?;
        anyhow::ensure!(
            info.resume_id.len() == 36
                && info.resume_id.bytes().enumerate().all(|(i, b)| {
                    if [8, 13, 18, 23].contains(&i) {
                        b == b'-'
                    } else {
                        b.is_ascii_hexdigit()
                    }
                }),
            "原生 AGY 退出 ID 格式无效，未切换账号"
        );
        if let Some(known) = known {
            anyhow::ensure!(
                known.resume_id == info.resume_id,
                "原生退出 ID 与运行中会话不符，未切换账号"
            );
        }
        Ok(info)
    } else if program == "qoder" || program == "qodercli" || program == "qoderclicn" {
        let native = terminal_core::resume_command_info_from_text(&after).filter(|info| {
            info.program == "qoder" || info.program == "qodercli" || info.program == "qoderclicn"
        });
        let info = native
            .or_else(|| known.cloned())
            .context("Qoder 已退出，但未提取到原生退出恢复命令，未切换账号")?;
        anyhow::ensure!(
            terminal_core::is_uuid_like(&info.resume_id),
            "原生 Qoder 退出 ID 格式无效，未切换账号"
        );
        if let Some(known) = known {
            anyhow::ensure!(
                known.resume_id == info.resume_id,
                "原生退出 ID 与运行中会话不符，未切换账号"
            );
        }
        Ok(info)
    } else {
        known.cloned().context("未确认原会话 ID，未切换账号")
    }
}

fn strip_ansi_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\x1b' {
            out.push(ch);
            continue;
        }
        match chars.peek() {
            Some('[') => {
                chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                while let Some(c) = chars.next() {
                    if c == '\x07' {
                        break;
                    }
                    if c == '\x1b' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            Some(_) => {
                chars.next();
            }
            None => {}
        }
    }
    out
}

fn resolve_stopped_resume_info(
    fresh: &[u8],
    stopped_result: Result<Vec<u8>>,
    program: &str,
    known: Option<&terminal_core::ResumeCommandInfo>,
) -> Result<terminal_core::ResumeCommandInfo> {
    match stopped_result {
        Ok(stopped) => stopped_resume_info(fresh, &stopped, program, known),
        Err(err) => {
            if let Some(info) = known {
                warn!(
                    program,
                    resume_id = %info.resume_id,
                    "读取退出后 tmux 快照失败，回退使用退出前已确认的原生会话 ID: {err:#}"
                );
                Ok(info.clone())
            } else {
                Err(err)
            }
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PostResumePaneObservation {
    composer: ComposerScan,
    has_fresh_prompt: bool,
    working: bool,
    shell_ready: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PostResumeWaitDecision {
    ContinueWaiting,
    ReadyConfirmed,
    ReadyByFallback,
    AbortUserDraft,
    AbortBackToShell,
    AbortWorkingTimeout,
}

fn evaluate_post_resume_wait(
    elapsed: Duration,
    stable_elapsed: Duration,
    agent_running: Option<bool>,
    pane: Option<&PostResumePaneObservation>,
) -> PostResumeWaitDecision {
    if let Some(pane) = pane {
        if matches!(pane.composer, ComposerScan::Draft(_)) {
            return PostResumeWaitDecision::AbortUserDraft;
        }
        if pane.composer == ComposerScan::Empty
            && pane.has_fresh_prompt
            && !pane.working
            && stable_elapsed >= POST_RESUME_STABLE_GRACE
            && agent_running == Some(true)
        {
            return PostResumeWaitDecision::ReadyConfirmed;
        }
    }
    if elapsed < POST_RESUME_FALLBACK_WAIT {
        return PostResumeWaitDecision::ContinueWaiting;
    }
    if agent_running == Some(false) && pane.is_some_and(|p| p.shell_ready) {
        return PostResumeWaitDecision::AbortBackToShell;
    }
    if pane.is_some_and(|p| p.working) {
        return if elapsed < POST_RESUME_MAX_WAIT {
            PostResumeWaitDecision::ContinueWaiting
        } else {
            PostResumeWaitDecision::AbortWorkingTimeout
        };
    }
    PostResumeWaitDecision::ReadyByFallback
}

fn verify_resumed_session_id(
    expected: &terminal_core::ResumeCommandInfo,
    detected: Option<&DetectedResumeSession>,
) -> Result<()> {
    if let Some(resumed) = detected {
        anyhow::ensure!(
            resumed.info.program == expected.program && resumed.info.resume_id == expected.resume_id,
            "恢复后的会话 ID 不符，未发送继续"
        );
    }
    Ok(())
}

fn composer_draft_safe_to_interrupt(agent: AccountAgent<'_>, styled: &str) -> bool {
    match composer_draft::scan_composer_draft(agent.composer(), styled) {
        ComposerScan::Empty => true,
        ComposerScan::Unrecognized => {
            matches!(agent, AccountAgent::Agy(_)) && composer_draft::agy_has_feedback_prompt(styled)
        }
        ComposerScan::Draft(_) => false,
    }
}

async fn recover(
    manager: &TerminalManager,
    codebuddy: &crate::codebuddy::CodeBuddyManager,
    agy: &crate::agy::Manager,
    qoder: &crate::qoder::QoderManager,
    id: &str,
    allow_exited: bool,
    trigger_signature: Option<String>,
) -> Result<Value> {
    let baseline = snapshot(id).await?;
    let Some(error) = exhaustion(&baseline, !allow_exited) else {
        return Ok(json!({"recovered":false,"reason":"没有当前余额、频率额度耗尽或认证过期错误"}));
    };
    phase(id, "检测到原生额度耗尽或认证过期");
    let manager_copy = manager.clone();
    let target = id.to_owned();
    let detected = blocking(move || manager_copy.current_resume_session_complete(&target)).await?;
    let live = activity(id).await?;
    let program = match live.agents.as_slice() {
        [name] if name == "CodeBuddy" => "codebuddy",
        [name] if name == "AGY" => "agy",
        [name] if name == "Qoder" => "qoder",
        [] if allow_exited => detected
            .as_ref()
            .map(|d| d.info.program.as_str())
            .or_else(|| {
                terminal_core::resume_command_info_from_text(&String::from_utf8_lossy(&baseline))
                    .map(|info| match info.program.as_str() {
                        "agy" => "agy",
                        "codebuddy" => "codebuddy",
                        "qoder" => "qoder",
                        "qodercli" => "qoder",
                        "qoderclicn" => "qoderclicn",
                        _ => "",
                    })
            })
            .unwrap_or(""),
        _ => "",
    };
    let agent = match program {
        "codebuddy" => AccountAgent::CodeBuddy(codebuddy),
        "agy" => AccountAgent::Agy(agy),
        "qoder" | "qodercli" | "qoderclicn" => AccountAgent::Qoder(qoder),
        _ => anyhow::bail!("未识别到 CodeBuddy / AGY / Qoder 原生进程或退出恢复命令"),
    };
    let program = program.to_owned();
    let detected = detected.filter(|d| d.info.program == program);
    let user_name = manager.session_user_name(id)?;
    let user = runtime_paths::resolve_user_profile(&user_name)?;
    anyhow::ensure!(agent.manages_home(&user.home), "目标终端用户与账号管理用户不同，未切换");
    attach_pool(id, &format!("{}:{user_name}", agent.name()))?;
    // Mark the attempt before any network work; a failed query must not spin
    // on the same error signature, while a genuinely new error signature may retry.
    let attempt_signature = trigger_signature
        .clone()
        .or_else(|| Some(error.signature.clone()));
    crate::lock_or_recover!(ROTATIONS.lock()).attempted.insert(
        id.into(),
        AttemptedRecovery {
            at: current_timestamp_millis(),
            signature: attempt_signature.clone(),
            kind: RecoveryCooldownKind::FailedSameSignature,
        },
    );
    let model_family = if matches!(agent, AccountAgent::Agy(_)) {
        Some(
            agy_model_family_with_home(&String::from_utf8_lossy(&baseline), Some(&user.home))
                .context("未识别原生 AGY 模型，未切换")?,
        )
    } else {
        None
    };
    let exited = live.agents.is_empty() && shell_ready(&String::from_utf8_lossy(&baseline));
    anyhow::ensure!(
        live.agents == [agent.name()] || (allow_exited && exited),
        "目标终端 Agent 已退出或被其他进程接管"
    );
    if !exited {
        let styled = {
            let id = id.to_owned();
            blocking(move || capture_tmux_visible_styled_pane_snapshot(&id)).await?
        };
        anyhow::ensure!(
            composer_draft_safe_to_interrupt(agent, &String::from_utf8_lossy(&styled)),
            "输入框非空或无法识别，保留用户输入，未中断"
        );
    }
    let accounts = agent.accounts();
    let initial_agy_max_switch_at = agy_max_last_switch_at(&accounts);
    let original = accounts
        .iter()
        .find(|a| a["active"] == true)
        .context("无法确定当前账号，未切换")?["id"]
        .as_str()
        .context("当前账号 ID 无效")?
        .to_owned();
    // Keep a known exhausted account out of later rotations until its resetTime (or 1h fallback).
    {
        let now = current_timestamp_millis();
        let mut state = crate::lock_or_recover!(ROTATIONS.lock());
        let quarantine_id = exhausted_account_to_quarantine(
            matches!(agent, AccountAgent::Agy(_)),
            state.session_accounts.get(id).map(String::as_str),
            &original,
        );
        let until = agent.initial_quarantine_until_ms(&quarantine_id, model_family, now);
        state.exhausted_accounts.insert(quarantine_id, until);
    }
    let mut selected = None;
    for account in candidates(accounts, current_timestamp_millis(), agent.block_international()) {
        let account_id = account["id"].as_str().context("候选账号 ID 无效")?;
        phase(id, &format!("查询候选账号额度 {account_id}"));
        match agent
            .check_usable(account_id, model_family, current_timestamp_millis())
            .await
        {
            Ok(()) => {
                selected = Some(account);
                break;
            }
            Err(until) => {
                crate::lock_or_recover!(ROTATIONS.lock())
                    .exhausted_accounts
                    .insert(account_id.to_string(), until);
                warn!(
                    session_id = id,
                    account_id, until, "候选账号额度不足，已按复位时间隔离并尝试下一个账号"
                );
            }
        }
    }
    let selected_account = match selected {
        Some(account) => account,
        None => {
            if matches!(agent, AccountAgent::Agy(_)) {
                mark_all_exhausted(
                    id,
                    trigger_signature
                        .into_iter()
                        .chain(std::iter::once(error.signature.clone())),
                );
                anyhow::bail!(
                    "所有 AGY 候选账号（含付费 PRO 与免费 PRO）均已额度不足或已隔离，将改用 reset 时间生成定时任务"
                );
            }
            anyhow::bail!(if agent.block_international() {
                "已禁止自动切换到国际版账号，且所有国内账号均已循环尝试或额度不足，保留原终端"
            } else {
                "所有候选账号均已额度不足或已隔离，已循环一遍无可用账号，保留原终端"
            });
        }
    };
    let selected = selected_account["id"]
        .as_str()
        .context("候选账号 ID 无效")?;
    // Network queries may take time. Require the same error and pane before
    // sending any control bytes or modifying shared native credentials.
    let bail_content_changed = |reason: &str| -> anyhow::Error {
        mark_content_changed_cooldown(id, attempt_signature.clone(), current_timestamp_millis());
        anyhow::anyhow!("{reason}")
    };
    let fresh = snapshot(id).await?;
    if !exhaustion(&fresh, !allow_exited).is_some_and(|m| m.signature == error.signature) {
        return Err(bail_content_changed("终端错误已变化，取消换号"));
    }
    let fresh_accounts = agent.accounts();
    if account_changed_externally(
        matches!(agent, AccountAgent::Agy(_)),
        &fresh_accounts,
        &original,
        initial_agy_max_switch_at,
    ) {
        return Err(bail_content_changed("当前账号已被其他操作切换，取消恢复"));
    }
    if let Some(family) = model_family
        && agy_model_family_with_home(&String::from_utf8_lossy(&fresh), Some(&user.home))
            != Some(family)
    {
        return Err(bail_content_changed("原生模型已变化，取消换号"));
    }
    let (copy, target) = (manager.clone(), id.to_owned());
    let current = blocking(move || copy.current_resume_session_complete(&target)).await?;
    if let Some(known) = &detected {
        anyhow::ensure!(
            current.is_some_and(|s| s.info.program == known.info.program
                && s.info.resume_id == known.info.resume_id),
            "原会话已变化，取消恢复"
        );
    }
    let mut had_feedback_prompt = false;
    if !exited {
        let live = activity(id).await?;
        if live.agents != [agent.name()] {
            return Err(bail_content_changed("Agent 状态已变化，取消恢复"));
        }
        let target = id.to_owned();
        let styled = blocking(move || capture_tmux_visible_styled_pane_snapshot(&target)).await?;
        let styled_text = String::from_utf8_lossy(&styled);
        if !composer_draft_safe_to_interrupt(agent, &styled_text) {
            return Err(bail_content_changed("查询期间用户已输入内容，取消恢复"));
        }
        had_feedback_prompt = matches!(agent, AccountAgent::Agy(_))
            && composer_draft::agy_has_feedback_prompt(&styled_text);
        agent.check_candidate_policy(&selected_account)?;
        phase(id, "发送两次 Ctrl+C");
        input(manager, id, "\u{3}").await?;
        tokio::time::sleep(Duration::from_millis(250)).await;
        input(manager, id, "\u{3}").await?;
    }
    let started = Instant::now();
    let mut feedback_fallback_sent = false;
    let mut agent_gone_since: Option<Instant> = None;
    loop {
        let live_now = activity(id).await?;
        if live_now.agents.is_empty() {
            let gone_since = *agent_gone_since.get_or_insert_with(Instant::now);
            if let Ok(vis) = visible_snapshot(id).await
                && shell_ready(&String::from_utf8_lossy(&vis))
            {
                break;
            }
            if gone_since.elapsed() >= EXIT_AGENT_GONE_FALLBACK_WAIT {
                warn!(
                    session_id = id,
                    "Agent 进程已退出且等待 shell 提示符超时，按默认回退继续切换账号"
                );
                break;
            }
        } else {
            agent_gone_since = None;
        }
        if !exited
            && had_feedback_prompt
            && !feedback_fallback_sent
            && !live_now.agents.is_empty()
            && started.elapsed() >= Duration::from_millis(1500)
        {
            if let Ok(styled) = visible_styled_snapshot(id).await {
                let styled_text = String::from_utf8_lossy(&styled);
                if composer_draft::agy_has_feedback_prompt(&styled_text)
                    && !activity(id).await?.agents.is_empty()
                {
                    feedback_fallback_sent = true;
                    phase(id, "跳过 AGY 反馈提示并重试退出");
                    input(manager, id, "0").await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    input(manager, id, "\u{3}").await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    input(manager, id, "\u{3}").await?;
                } else if composer_draft::scan_composer_draft(agent.composer(), &styled_text)
                    == ComposerScan::Empty
                    && !activity(id).await?.agents.is_empty()
                {
                    feedback_fallback_sent = true;
                    phase(id, "反馈提示已关闭，补发两次 Ctrl+C 退出");
                    input(manager, id, "\u{3}").await?;
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    input(manager, id, "\u{3}").await?;
                }
            }
        }
        anyhow::ensure!(
            started.elapsed() < Duration::from_secs(12),
            "两次 Ctrl+C 后未确认退出，未切换账号"
        );
        tokio::time::sleep(EXIT_POLL_INTERVAL).await;
    }
    let resume = resolve_stopped_resume_info(
        &fresh,
        snapshot(id).await,
        &program,
        detected.as_ref().map(|d| &d.info),
    )?;
    agent.check_candidate_policy(&selected_account)?;
    phase(id, &format!("原生退出 ID 已核对 {}，切换账号 {selected}", resume.resume_id));
    agent.apply(selected).await?;
    crate::lock_or_recover!(ROTATIONS.lock())
        .session_accounts
        .insert(id.into(), selected.to_owned());
    phase(id, &format!("已切换账号 {original} -> {selected}，恢复原生会话"));
    // Use exactly the native command from the same extractor as the shortcut.
    input(manager, id, &resume.command).await?;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let target = id.to_owned();
    let manager_copy = manager.clone();
    blocking(move || manager_copy.send_session_enter_key(&target)).await?;
    phase(id, "等待恢复后的原生空输入框");
    let started = Instant::now();
    let mut stable_since = Instant::now();
    let mut previous = Vec::new();
    let mut logged_snapshot_err = false;
    tokio::time::sleep(POST_RESUME_POLL_INTERVAL).await;
    loop {
        let pane_obs = match visible_styled_snapshot(id).await {
            Ok(styled_bytes) => {
                if styled_bytes != previous {
                    previous = styled_bytes.clone();
                    stable_since = Instant::now();
                }
                let styled_text = String::from_utf8_lossy(&styled_bytes);
                let plain_text = strip_ansi_escapes(&styled_text);
                let lines: Vec<_> = plain_text.lines().collect();
                let last_prompt = lines.iter().rposition(|l| l.trim_start().starts_with('>'));
                let last_launch = lines.iter().rposition(|l| l.contains(&resume.command));
                let has_fresh_prompt = last_prompt
                    .is_some_and(|prompt| last_launch.is_none_or(|launch| prompt > launch));
                let working_tail = plain_text
                    .trim_end()
                    .lines()
                    .rev()
                    .take(10)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                Some(PostResumePaneObservation {
                    composer: composer_draft::scan_composer_draft(
                        agent.composer(),
                        &styled_text,
                    ),
                    has_fresh_prompt,
                    working: error_detection::terminal_tail_has_working_status(&working_tail),
                    shell_ready: shell_ready(&plain_text),
                })
            }
            Err(err) => {
                if !logged_snapshot_err {
                    warn!(
                        session_id = id,
                        "恢复后读取可见终端快照失败，将按默认等待策略回退: {err:#}"
                    );
                    logged_snapshot_err = true;
                }
                None
            }
        };
        let agent_running = activity(id).await.ok().map(|a| a.agents == [agent.name()]);
        match evaluate_post_resume_wait(
            started.elapsed(),
            stable_since.elapsed(),
            agent_running,
            pane_obs.as_ref(),
        ) {
            PostResumeWaitDecision::ContinueWaiting => {
                tokio::time::sleep(POST_RESUME_POLL_INTERVAL).await;
            }
            PostResumeWaitDecision::ReadyConfirmed => break,
            PostResumeWaitDecision::ReadyByFallback => {
                warn!(
                    session_id = id,
                    elapsed_ms = started.elapsed().as_millis(),
                    "恢复后画面未确认或快照不可用，按默认等待策略继续发送“继续”"
                );
                break;
            }
            PostResumeWaitDecision::AbortUserDraft => {
                anyhow::bail!("恢复后检测到用户输入草稿，未发送继续");
            }
            PostResumeWaitDecision::AbortBackToShell => {
                anyhow::bail!("恢复命令已退回 shell，未发送继续");
            }
            PostResumeWaitDecision::AbortWorkingTimeout => {
                anyhow::bail!("恢复后 Agent 持续处于工作状态，未重复发送继续");
            }
        }
    }
    let (copy, target) = (manager.clone(), id.to_owned());
    let resumed = blocking(move || copy.current_resume_session_complete(&target))
        .await
        .ok()
        .flatten();
    verify_resumed_session_id(&resume, resumed.as_ref())?;
    let (copy, target) = (manager.clone(), id.to_owned());
    phase(id, "原生会话及输入框已核对，发送继续");
    blocking(move || copy.send_session_continue(&target)).await?;
    finish_success(id);
    info!(session_id = id, agent = agent.name(), previous_account = %original, account_id = %selected, resume_id = %resume.resume_id, "Agent account recovery completed");
    toast(
        manager,
        id,
        &format!(
            "已切换到最近未使用且余额/配额查询通过的 {} 账号，恢复原会话并发送“继续”。",
            agent.name()
        ),
        "ok",
    );
    Ok(json!({"recovered":true,"account_id":selected,"resume_id":resume.resume_id}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn account_rotation_matches_real_wrapped_quota_error_but_not_working_or_generic_429() {
        let real = "● REPL\n  └ 429 您的使用量已超出频率限制，将在 2026-10-26\n    08:23:26 UTC+8\n    重置，您也可以切换其他模型继续使用。\n────────────────────\n> \n────────────────────";
        assert!(exhaustion(real.as_bytes(), true).is_some());
        let addon_exhausted = "● REPL\n  └ 429 额度已用尽，请访问以下链接，购买加量包以获取更多额度：https://www.codebuddy.cn/profile/usage  (01a1e9119e4d732ba30a79d961565965/01a1e60f-7883-7404-a954-c2df97965b2b)\n────────────────────\n> \n────────────────────";
        let matched = exhaustion(addon_exhausted.as_bytes(), true)
            .expect("CodeBuddy 429 额度已用尽 must trigger exhaustion");
        assert_eq!(matched.keyword, "额度已用尽");
        assert!(
            exhaustion(format!("{real}\n• Working (12s • esc to interrupt)").as_bytes(), true)
                .is_none()
        );
        assert!(exhaustion(b"429 Too Many Requests", true).is_none());
        assert!(exhaustion(format!("{real}\n> 继续").as_bytes(), true).is_none());
    }
    #[test]
    fn account_rotation_agy_requires_both_live_model_windows() {
        let bucket =
            |window: &str, remaining| json!({"window":window,"remainingFraction":remaining});
        let summary = |name: &str, weekly, five| json!({"ok":true,"quotaSummary":{"groups":[{"displayName":name,"buckets":[bucket("weekly",weekly),bucket("5h",five)]}]}});
        assert!(usable_agy_quota(
            &summary("Claude and GPT models", 0.5, 1.0),
            AgyModelFamily::Claude
        ));
        assert!(usable_agy_quota(&summary("Gemini models", 0.5, 1.0), AgyModelFamily::Gemini));
        for value in [
            summary("Claude models", 0.0, 1.0),
            summary("Claude models", 0.8, 0.0),
            summary("Gemini models", 1.0, 1.0),
            json!({"ok":true}),
            json!({"ok":false}),
        ] {
            assert!(!usable_agy_quota(&value, AgyModelFamily::Claude));
        }
        let mut value = summary("Claude models", 0.5, 1.0);
        value["quotaSummary"]["groups"][0]["buckets"][1]["disabled"] = json!(true);
        assert!(!usable_agy_quota(&value, AgyModelFamily::Claude));
        value["quotaSummary"]["groups"][0]["buckets"]
            .as_array_mut()
            .unwrap()
            .pop();
        assert!(!usable_agy_quota(&value, AgyModelFamily::Claude));
    }

    #[test]
    fn account_rotation_agy_gemini_models_quota_support() {
        let summary_with_models = json!({
            "ok": true,
            "models": {
                "gemini-3.8-flash-tiered": {
                    "quotaInfo": {
                        "remainingFraction": 1.0,
                        "resetTime": "2026-11-01T12:51:15Z"
                    }
                },
                "claude-opus-4-6-thinking": {
                    "quotaInfo": {
                        "remainingFraction": 1.0
                    }
                }
            },
            "quotaSummary": {
                "groups": [
                    {
                        "displayName": "Claude and GPT models",
                        "buckets": [
                            {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.0},
                            {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 1.0}
                        ]
                    }
                ]
            }
        });
        assert!(usable_agy_quota(&summary_with_models, AgyModelFamily::Gemini));
        assert!(usable_agy_quota(&summary_with_models, AgyModelFamily::Claude));

        let exhausted_gemini = json!({
            "ok": true,
            "models": {
                "gemini-3.8-flash-tiered": {
                    "quotaInfo": {
                        "remainingFraction": 0.0
                    }
                }
            },
            "quotaSummary": {
                "groups": [
                    {
                        "displayName": "Claude and GPT models",
                        "buckets": [
                            {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.0},
                            {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 1.0}
                        ]
                    }
                ]
            }
        });
        assert!(!usable_agy_quota(&exhausted_gemini, AgyModelFamily::Gemini));
        assert!(usable_agy_quota(&exhausted_gemini, AgyModelFamily::Claude));
    }

    #[test]
    fn account_rotation_agy_rejects_403_and_validation_required_errors() {
        assert!(agy_quota_error_is_auth_failure(&json!({
            "ok": false,
            "error": {
                "code": 403,
                "status": "PERMISSION_DENIED",
                "message": "Verify your account to continue."
            }
        })));
        assert!(agy_quota_error_is_auth_failure(&json!({
            "ok": false,
            "error": "VALIDATION_REQUIRED: Verify your account to continue."
        })));
        assert!(agy_quota_error_is_auth_failure(&json!({
            "ok": false,
            "error": "SUBSCRIPTION_REQUIRED"
        })));
        assert!(!agy_quota_error_is_auth_failure(&json!({
            "ok": false,
            "error": "请求 loadCodeAssist 超时（超过 90 秒）"
        })));
    }
    #[test]
    fn account_rotation_agy_real_error_footer_and_prose_guards() {
        let real = "⚠ Individual quota reached. Please upgrade your\nsubscription to increase your limits. Resets in\n4h54m8s.\nError ID: a0159324\n────────────────────\n>\n────────────────────\n? for shortcuts       Claude Opus 4.6 (Thinking)";
        assert!(exhaustion(real.as_bytes(), true).is_some());
        assert_eq!(agy_model_family(real), Some(AgyModelFamily::Claude));
        assert_eq!(
            agy_model_family(&real.replace("Claude Opus", "Gemini")),
            Some(AgyModelFamily::Gemini)
        );
        assert_eq!(agy_model_family("assistant: Claude Opus\n>"), None);
        assert!(
            exhaustion(format!("{real}\n⣻ Running command... esc to cancel").as_bytes(), true)
                .is_none()
        );
        assert!(
            exhaustion(b"assistant: Handle Individual quota reached by switching account", true)
                .is_none()
        );
        assert!(
            exhaustion(
                "用户说余额不足时如何处理\n────────────────────\n>\n────────────────────"
                    .as_bytes(),
                true
            )
            .is_none()
        );
    }
    #[test]
    fn account_rotation_extracts_fresh_native_exit_id_before_switch() {
        let id = "01a15e5f-93d6-70c9-acba-b299d4566e53";
        let exit =
            format!("To resume this session:\ncodebuddy --resume={id}\n[root@host project]#");
        let info = stopped_resume_info(b"original quota error", exit.as_bytes(), "codebuddy", None)
            .unwrap();
        assert_eq!(info.resume_id, id);
        assert!(stopped_resume_info(b"error", exit.as_bytes(), "codebuddy", Some(&info)).is_ok());
        assert!(stopped_resume_info(exit.as_bytes(), exit.as_bytes(), "codebuddy", None).is_err());
        assert!(
            stopped_resume_info(
                format!("{exit}\nold quota error").as_bytes(),
                format!("{exit}\nnew shell output").as_bytes(),
                "codebuddy",
                None
            )
            .is_err()
        );
        assert!(stopped_resume_info(b"error", b"[root@host project]#", "codebuddy", None).is_err());
        let mut wrong = info.clone();
        wrong.resume_id = "01a15e5f-93d6-70c9-acba-b299d4566e54".into();
        assert!(stopped_resume_info(b"error", exit.as_bytes(), "codebuddy", Some(&wrong)).is_err());
    }
    #[test]
    fn account_rotation_success_allows_next_quota_error_but_failures_back_off() {
        let id = "account-rotation-success-backoff-regression";
        let now = current_timestamp_millis();
        let guard = claim(id, Some("sig-a"), now).unwrap();
        crate::lock_or_recover!(ROTATIONS.lock()).attempted.insert(
            id.into(),
            AttemptedRecovery {
                at: now,
                signature: Some("sig-a".into()),
                kind: RecoveryCooldownKind::FailedSameSignature,
            },
        );
        assert!(claim(id, Some("sig-a"), now + 1).is_none());
        finish_success_at(id, now);
        assert!(
            claim(id, Some("sig-a"), now + 1).is_none(),
            "in-flight guard still owns the operation"
        );
        drop(guard);
        assert!(
            claim(id, Some("sig-a"), now + 1).is_none(),
            "same stale signature must stay in short post-success transition cooldown"
        );
        let next_diff = claim(id, Some("sig-b"), now + 1)
            .expect("a distinct new quota error must try the next account immediately");
        drop(next_diff);
        let next_after_cooldown = claim(id, Some("sig-a"), now + SUCCESS_COOLDOWN_MS)
            .expect("transition cooldown must expire after SUCCESS_COOLDOWN_MS");
        crate::lock_or_recover!(ROTATIONS.lock()).attempted.insert(
            id.into(),
            AttemptedRecovery {
                at: now,
                signature: Some("sig-a".into()),
                kind: RecoveryCooldownKind::FailedSameSignature,
            },
        );
        drop(next_after_cooldown);
        assert!(
            claim(id, Some("sig-a"), now + 2).is_none(),
            "failed recovery retains five-minute backoff"
        );
        assert!(
            claim(id, None, now + 2).is_none(),
            "manual recover without signature still sees backoff"
        );
        let changed = claim(id, Some("sig-b"), now + 2).expect(
            "a changed error signature must not be blocked by the previous failure's 5-min backoff",
        );
        drop(changed);

        // Content-changed abort ("终端错误已变化，取消换号") holds a 45s stabilization
        // cooldown even when error signatures shift from scrolling output.
        mark_content_changed_cooldown(id, Some("sig-a".into()), now);
        assert!(
            claim(id, Some("sig-a"), now + 3_000).is_none(),
            "content-changed cooldown blocks same signature"
        );
        assert!(
            claim(id, Some("sig-b"), now + 3_000).is_none(),
            "content-changed cooldown must also block shifted signatures within 45s"
        );
        let after_stabilize = claim(id, Some("sig-b"), now + CONTENT_CHANGED_COOLDOWN_MS)
            .expect("content-changed stabilization cooldown must expire after 45s");
        drop(after_stabilize);

        crate::lock_or_recover!(ROTATIONS.lock())
            .attempted
            .remove(id);
    }

    #[test]
    fn account_rotation_serializes_concurrent_claims_within_same_shared_pool() {
        let s1 = "account-rotation-pool-s1";
        let s2 = "account-rotation-pool-s2";
        let s3 = "account-rotation-pool-s3";
        let now = current_timestamp_millis();
        let agy_session_1 = make_agy_test_session(s1, "sig-1", "1h");
        let mut agy_session_2 = make_agy_test_session(s2, "sig-2", "1h");
        agy_session_2.user_name = agy_session_1.user_name.clone();
        let mut other_user_session = make_agy_test_session(s3, "sig-3", "1h");
        other_user_session.user_name = "other-user".to_string();

        let pool1 = session_pool_key(&agy_session_1);
        let pool2 = session_pool_key(&agy_session_2);
        let pool3 = session_pool_key(&other_user_session);
        assert_eq!(pool1, pool2);
        assert_ne!(pool1, pool3);

        let guard1 = claim_with_pool(s1, pool1.as_deref(), Some("sig-1"), now).unwrap();
        assert!(
            claim_with_pool(s2, pool2.as_deref(), Some("sig-2"), now + 1).is_none(),
            "same user/agent pool must serialize concurrent recovery"
        );
        assert!(
            attach_pool(s2, pool2.as_deref().unwrap()).is_err(),
            "manual attach must reject when sibling session holds pool lock"
        );
        let guard3 = claim_with_pool(s3, pool3.as_deref(), Some("sig-3"), now + 1)
            .expect("different Linux user has an isolated credential pool");
        drop(guard3);
        drop(guard1);

        let guard2 = claim_with_pool(s2, pool2.as_deref(), Some("sig-2"), now + 2)
            .expect("pool lock must release cleanly on drop");
        drop(guard2);
    }

    #[test]
    fn account_rotation_third_party_quota_error_is_recognized_and_owned() {
        let full = "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 4h59m3s.\nError ID: af777cf6-5f22-430a-9c9c-bdfa8e636f2a-619\n────────────────────\n>\n────────────────────\n? for shortcuts       auto · Claude Opus 5.5 · medium";
        assert!(exhaustion(full.as_bytes(), true).is_some());
        assert_eq!(agy_model_family(full), Some(AgyModelFamily::Claude));

        let head_only = "⚠ Third-party quota reached. Please switch to Gemini models.\n────────────────────\n>\n────────────────────\n? for shortcuts       auto · Claude Opus 5.5 · medium";
        let matched = exhaustion(head_only.as_bytes(), true)
            .expect("Third-party quota reached must match even without the trailing resets phrase");
        assert_eq!(matched.keyword, "Third-party quota reached");

        let mut session = make_agy_test_session("s21257-test", "sig-third-party", "4h59m3s");
        session.activity_agent = None;
        session.activity_error_keyword = Some("Third-party quota reached".to_string());
        assert!(is_agy_session(&session));
        assert!(owns_error(&session));
        assert!(owns_agy_error(&session));
    }
    #[test]
    fn account_rotation_credits_require_live_nonexpired_positive_resource() {
        let now = current_timestamp_millis();
        assert!(usable_credits(
            &json!({"ok":true,"resources":[{"remaining":4,"expireAt":now+1000}]}),
            now
        ));
        for value in [
            json!({"ok":true,"totalRemaining":100}),
            json!({"ok":false,"resources":[{"remaining":9}]}),
            json!({"ok":true,"resources":[{"remaining":0}]}),
            json!({"ok":true,"resources":[{"remaining":9,"expired":true}]}),
            json!({"ok":true,"resources":[{"remaining":9,"expireAt":now-1}]} ),
        ] {
            assert!(!usable_credits(&value, now));
        }
    }
    #[test]
    fn account_rotation_orders_unused_then_oldest_across_codebuddy_regions() {
        let a = |id: &str, active, at, variant: &str| json!({"id":id,"active":active,"lastSwitchAt":at,"variant":variant});
        let picked = candidates(
            vec![
                a("current", true, 7, "cn"),
                a("recent", false, 9, "cn"),
                a("old", false, 2, "cn"),
                a("unused", false, 0, "cn"),
                a("foreign", false, 0, "ai"),
                a("foreign_old", false, 1, "ai"),
                json!({"id":"bad","variant":"cn","needsRelogin":true}),
            ],
            current_timestamp_millis(),
            false,
        );
        assert_eq!(
            picked
                .iter()
                .map(|v| v["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["foreign", "unused", "foreign_old", "old", "recent"]
        );

        let picked = candidates(
            vec![
                a("current_intl", true, 7, "ai"),
                a("domestic_unused", false, 0, "cn"),
                a("intl_recent", false, 9, "ai"),
            ],
            current_timestamp_millis(),
            false,
        );
        assert_eq!(
            picked
                .iter()
                .map(|v| v["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["domestic_unused", "intl_recent"]
        );
    }

    #[test]
    fn account_rotation_cross_region_still_excludes_quarantine_and_unknown_current() {
        let now = current_timestamp_millis();
        let blocked = "cross-region-exhausted-intl-regression";
        crate::lock_or_recover!(ROTATIONS.lock())
            .exhausted_accounts
            .insert(blocked.into(), now + 1000);
        let accounts = vec![
            json!({"id":"cross-region-current","active":true,"variant":"cn"}),
            json!({"id":blocked,"variant":"ai"}),
            json!({"id":"cross-region-relogin","variant":"ai","needsRelogin":true}),
            json!({"id":"cross-region-available","variant":"ai"}),
        ];
        let picked = candidates(accounts.clone(), now, false);
        assert_eq!(
            picked
                .iter()
                .map(|v| v["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["cross-region-available"]
        );
        let picked = candidates(accounts.clone(), now + 1001, false);
        assert!(picked.iter().any(|v| v["id"] == blocked));
        assert!(candidates(accounts.into_iter().skip(1).collect(), now, false).is_empty());
        crate::lock_or_recover!(ROTATIONS.lock())
            .exhausted_accounts
            .remove(blocked);
    }

    #[test]
    fn account_rotation_blocks_international_candidates_without_blocking_domestic_or_agy() {
        let now = current_timestamp_millis();
        let accounts = vec![
            json!({"id":"policy-current-intl","active":true,"variant":"ai"}),
            json!({"id":"policy-domestic-recent","variant":"cn","lastSwitchAt":9}),
            json!({"id":"policy-intl-unused","variant":"ai"}),
            json!({"id":"policy-domestic-old","variant":"cn","lastSwitchAt":2}),
            json!({"id":"policy-domestic-relogin","variant":"cn","needsRelogin":true}),
        ];
        let picked = candidates(accounts.clone(), now, true);
        assert_eq!(
            picked
                .iter()
                .map(|v| v["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["policy-domestic-old", "policy-domestic-recent"]
        );
        assert_eq!(candidates(accounts.clone(), now, false)[0]["id"], "policy-intl-unused");
        assert!(candidates(vec![accounts[0].clone(), accounts[2].clone()], now, true).is_empty());
        let agy = vec![
            json!({"id":"policy-agy-current","active":true,"variant":"agy"}),
            json!({"id":"policy-agy-unused","variant":"agy"}),
        ];
        assert_eq!(candidates(agy, now, false)[0]["id"], "policy-agy-unused");
    }

    #[test]
    fn account_rotation_rechecks_international_policy_after_candidate_query() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-rotation-policy-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let manager =
            crate::codebuddy::CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        let agent = AccountAgent::CodeBuddy(&manager);
        let international = json!({"id":"policy-intl","variant":"ai"});
        let domestic = json!({"id":"policy-cn","variant":"cn"});
        assert!(agent.block_international());
        assert!(agent.check_candidate_policy(&international).is_err());
        assert!(agent.check_candidate_policy(&domestic).is_ok());
        manager.set_auto_config(None, None, Some(false)).unwrap();
        assert!(!agent.block_international());
        assert!(agent.check_candidate_policy(&international).is_ok());
        // Enabling the switch during a quota query invalidates a selected
        // international candidate before interrupting or applying credentials.
        manager.set_auto_config(None, None, Some(true)).unwrap();
        assert!(agent.check_candidate_policy(&international).is_err());
        assert!(agent.check_candidate_policy(&domestic).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn account_rotation_agy_native_exit_extracts_resume_and_recovers_after_bogus_shell_continue() {
        let conversation_id = "7197a95e-156b-4e2e-a02f-bc117e7c66b6";
        let real_terminal = format!(
            "⚠ Individual quota reached. Please upgrade your\nsubscription to increase your limits. Resets in\n2h37m22s.\nError ID: 87f7abc6-a079-4596-abf3-ce445caae598-2231\n\n How's the CLI experience so far? Help us improv\n [1] Good  [2] Fine  [3] Bad  [0] Skip\n\n\nResume with -c (or command below):\nagy --conversation={conversation_id}\n[root@openeuler webClx]# 继续\nbash: 继续: 未找到命令\n[root@openeuler webClx]# "
        );
        assert!(exhaustion(real_terminal.as_bytes(), false).is_some());
        let info = stopped_resume_info(b"old error", real_terminal.as_bytes(), "agy", None)
            .expect("should extract agy resume command from native exit output");
        assert_eq!(info.program, "agy");
        assert_eq!(info.resume_id, conversation_id);
        assert_eq!(info.command, format!("agy --conversation={conversation_id}"));
    }

    #[test]
    fn account_rotation_owns_error_recognizes_agy_quota_when_process_exited() {
        let mut session = TerminalSessionInfo {
            id: "s13934".into(),
            name: "agy_term".into(),
            previous_names: Vec::new(),
            title: None,
            user_name: "root".into(),
            codex_api_preset_name: String::new(),
            codex_api_base_url: String::new(),
            origin: TerminalSessionOrigin::Normal,
            owner_key: String::new(),
            path: "/home/codes/tools/webClx".into(),
            icon_project_path: String::new(),
            display_path: "/home/codes/tools/webClx".into(),
            alive: true,
            connected: true,
            busy: false,
            activity_state: "error".into(),
            activity_label: "Individual quota reached".into(),
            activity_agent: None,
            model_family: String::new(),
            activity_error_keyword: Some("Individual quota reached".into()),
            activity_error_signature: Some("sig123".into()),
            activity_error_continue_sent: false,
            activity_error_input_queued: false,
            activity_error_auto_continue_at: None,
            last_output_at: 1000,
            idle: true,
            hidden: false,
            auto_compact_disabled: false,
            created_at: 1000,
            last_opened_at: 1000,
            group_token: String::new(),
            group_color: String::new(),
            group_name: String::new(),
            group_role: String::new(),
            group_order: 0,
            group_fixed_order: false,
        };
        assert!(owns_error(&session));
        session.activity_error_keyword = Some("You have exhausted your quota on this model".into());
        assert!(owns_error(&session));
        session.activity_error_keyword = Some("您的使用量已超出频率限制".into());
        assert!(owns_error(&session));
        session.activity_error_keyword = Some("额度已用尽".into());
        assert!(owns_error(&session));
        session.activity_error_keyword = Some("503 Service Unavailable".into());
        assert!(!owns_error(&session));
    }

    #[test]
    fn account_rotation_agy_model_family_resolves_from_home_settings_when_footer_absent() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-agy-model-family-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let agy_dir = dir.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&agy_dir).unwrap();
        std::fs::write(
            agy_dir.join("settings.json"),
            json!({"model": "Gemini 3.8 Flash (High)"}).to_string(),
        )
        .unwrap();
        let pane_no_footer = "How's the CLI experience so far?\nResume with -c:\nagy --conversation=7197a95e-156b-4e2e-a02f-bc117e7c66b6\n[root@host]# ";
        assert_eq!(
            agy_model_family_with_home(pane_no_footer, Some(&dir)),
            Some(AgyModelFamily::Gemini)
        );
        std::fs::write(
            agy_dir.join("settings.json"),
            json!({"model": "Claude 3.7 Sonnet (Thinking)"}).to_string(),
        )
        .unwrap();
        assert_eq!(
            agy_model_family_with_home(pane_no_footer, Some(&dir)),
            Some(AgyModelFamily::Claude)
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn account_rotation_qoder_native_exit_extracts_resume() {
        let session_id = "659eb8ea-01ea-444d-a86a-daf22d21a565";
        let pane = format!(
            "Error: Usage limit reached. Upgrade your plan.\nTo resume this session:\nqodercli --resume {session_id}\n[root@host webClx]# "
        );
        let info = stopped_resume_info(b"old error", pane.as_bytes(), "qoder", None)
            .expect("should extract qoder resume command");
        assert_eq!(info.program, "qoder");
        assert_eq!(info.resume_id, session_id);
        assert_eq!(info.command, format!("qodercli --resume {session_id}"));
    }

    #[test]
    fn account_rotation_owns_error_recognizes_qoder() {
        let mut session = TerminalSessionInfo {
            id: "s_qoder".into(),
            name: "qoder_term".into(),
            previous_names: Vec::new(),
            title: None,
            user_name: "root".into(),
            codex_api_preset_name: String::new(),
            codex_api_base_url: String::new(),
            origin: TerminalSessionOrigin::Normal,
            owner_key: String::new(),
            path: "/home/codes/tools/webClx".into(),
            icon_project_path: String::new(),
            display_path: "/home/codes/tools/webClx".into(),
            alive: true,
            connected: true,
            busy: false,
            activity_state: "error".into(),
            activity_label: "Usage limit reached".into(),
            activity_agent: Some("Qoder".into()),
            model_family: String::new(),
            activity_error_keyword: Some("Usage limit reached".into()),
            activity_error_signature: Some("sig_qoder".into()),
            activity_error_continue_sent: false,
            activity_error_input_queued: false,
            activity_error_auto_continue_at: None,
            last_output_at: 1000,
            idle: true,
            hidden: false,
            auto_compact_disabled: false,
            created_at: 1000,
            last_opened_at: 1000,
            group_token: String::new(),
            group_color: String::new(),
            group_name: String::new(),
            group_role: String::new(),
            group_order: 0,
            group_fixed_order: false,
        };
        assert!(owns_error(&session));

        // When exited and activity_agent is None, keyword still recognizes Qoder quota error
        session.activity_agent = None;
        session.activity_error_keyword = Some("配额超限".into());
        assert!(owns_error(&session));
        session.activity_error_keyword = Some("Quota exceeded".into());
        assert!(owns_error(&session));
    }

    #[test]
    fn account_rotation_excludes_disabled_candidates() {
        let accounts = vec![
            json!({"id": "acc-active", "active": true, "variant": "cn", "lastSwitchAt": 100}),
            json!({"id": "acc-disabled", "active": false, "disabled": true, "variant": "cn", "lastSwitchAt": 10}),
            json!({"id": "acc-enabled", "active": false, "disabled": false, "variant": "cn", "lastSwitchAt": 200}),
        ];
        let selected = candidates(accounts, 1000, true);
        let ids: Vec<&str> = selected.iter().filter_map(|a| a["id"].as_str()).collect();
        assert_eq!(ids, vec!["acc-enabled"]);
    }

    #[test]
    fn account_rotation_agy_auth_expired_matches_real_and_wrapped_but_rejects_prose_and_prompts() {
        let real = "⚠ Authentication expired. Please log back in.\nError ID: 918e5833-df60-4c27-9ca9-07261647d23a-\n260\n────────────────────\n>\n────────────────────\n? for shortcuts       auto · Gemini 4 Argon · medium";
        let matched = exhaustion(real.as_bytes(), true)
            .expect("real AGY auth expired banner must trigger exhaustion");
        assert_eq!(matched.keyword, "Authentication expired. Please log back in.");
        assert_eq!(agy_model_family(real), Some(AgyModelFamily::Gemini));

        let wrapped_word = "⚠ Authentication expired. Please log\nback in.\nError ID: 918e5833-df60-4c27-9ca9-07261647d23a-\n260\n────────────────────\n>\n────────────────────";
        assert_eq!(
            exhaustion(wrapped_word.as_bytes(), true).map(|m| m.keyword),
            Some("Authentication expired. Please log back in.".to_string())
        );

        let wrapped_mid_word = "⚠ Authentication expired. Please lo\ng back in.\nError ID: 918e5833\n────────────────────\n>\n────────────────────";
        assert_eq!(
            exhaustion(wrapped_mid_word.as_bytes(), true).map(|m| m.keyword),
            Some("Authentication expired. Please log back in.".to_string())
        );

        let conversation_id = "7197a95e-156b-4e2e-a02f-bc117e7c66b6";
        let native_exit = format!(
            "⚠ Authentication expired. Please log back in.\nError ID: 918e5833-df60-4c27-9ca9-07261647d23a-\n260\nResume with -c (or command below):\nagy --conversation={conversation_id}\n[root@openeuler webClx]# 继续\nbash: 继续: 未找到命令\n[root@openeuler webClx]# "
        );
        assert!(exhaustion(native_exit.as_bytes(), false).is_some());
        let info = stopped_resume_info(b"old error", native_exit.as_bytes(), "agy", None)
            .expect("should extract agy resume command after auth expired exit");
        assert_eq!(info.resume_id, conversation_id);

        assert!(
            exhaustion(format!("{real}\n⣻ Running command... esc to cancel").as_bytes(), true)
                .is_none()
        );
        assert!(
            exhaustion(b"assistant: Handle Authentication expired. Please log back in.", true)
                .is_none()
        );
        let wrapped_prompt = "> 要能识别这个错误:\nAuthentication expired. Please log back in.\nError ID: 918e5833-df60-4c27-9ca9-07261647d23a-\n260\n────────────────────\n>\n────────────────────";
        assert!(exhaustion(wrapped_prompt.as_bytes(), true).is_none());

        let boundary_guard = "⚠ Something unrelated\n> Authentication expired. Please log back in.";
        assert!(exhaustion(boundary_guard.as_bytes(), true).is_none());
    }

    #[test]
    fn account_rotation_owns_error_recognizes_agy_auth_expired_without_hijacking_other_agents() {
        let mut session = TerminalSessionInfo {
            id: "s20695".into(),
            name: "agy_auth".into(),
            previous_names: Vec::new(),
            title: None,
            user_name: "root".into(),
            codex_api_preset_name: String::new(),
            codex_api_base_url: String::new(),
            origin: TerminalSessionOrigin::Normal,
            owner_key: String::new(),
            path: "/home/codes/tools/webClx".into(),
            icon_project_path: String::new(),
            display_path: "/home/codes/tools/webClx".into(),
            alive: true,
            connected: true,
            busy: false,
            activity_state: "error".into(),
            activity_label: "Authentication expired. Please log back in.".into(),
            activity_agent: Some("AGY".into()),
            model_family: String::new(),
            activity_error_keyword: Some("Authentication expired. Please log back in.".into()),
            activity_error_signature: Some("sig_auth".into()),
            activity_error_continue_sent: false,
            activity_error_input_queued: false,
            activity_error_auto_continue_at: None,
            last_output_at: 1000,
            idle: true,
            hidden: false,
            auto_compact_disabled: false,
            created_at: 1000,
            last_opened_at: 1000,
            group_token: String::new(),
            group_color: String::new(),
            group_name: String::new(),
            group_role: String::new(),
            group_order: 0,
            group_fixed_order: false,
        };
        assert!(owns_error(&session));

        session.activity_agent = None;
        assert!(owns_error(&session));

        session.activity_agent = Some("Codex".into());
        assert!(!owns_error(&session));
    }

    #[test]
    fn account_rotation_agy_quota_auth_failure_skips_stale_cache() {
        for auth_error in [
            json!({"ok": false, "error": "OAuth 刷新失败 (400 Bad Request): {\"error\":\"invalid_grant\"}"}),
            json!({"ok": false, "error": "账号缺少 OAuth refresh_token"}),
            json!({"ok": false, "error": {"code": 401, "status": "UNAUTHENTICATED"}}),
            json!({"ok": false, "error": {"code": 403, "status": "PERMISSION_DENIED"}}),
        ] {
            assert!(
                agy_quota_error_is_auth_failure(&auth_error),
                "expected auth failure for {auth_error}"
            );
        }

        for non_auth in [
            json!({"ok": true}),
            json!({"ok": false, "error": "OAuth 刷新请求失败: connection reset"}),
            json!({"ok": false, "error": "请求 loadCodeAssist 失败"}),
            json!({"ok": false, "error": {"code": 503, "status": "UNAVAILABLE"}}),
        ] {
            assert!(
                !agy_quota_error_is_auth_failure(&non_auth),
                "expected non-auth failure for {non_auth}"
            );
        }
    }

    #[test]
    fn account_rotation_agy_repeated_individual_quota_with_auto_mode_placeholder_is_recoverable() {
        let plain_pane = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h58m3s.\n\
Error ID: 84828f28-51ad-4ca2-a15a-b5d0eea1f810-495\n\
\n\
────────────────────────────────────────────────────────────\n\
> 继续\n\
\n\
⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h57m27s.\n\
Error ID: 84828f28-51ad-4ca2-a15a-b5d0eea1f810-498\n\
────────────────────────────────────────────────────────────────────────────────\n\
> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)\n\
────────────────────────────────────────────────────────────────────────────────\n\
? for shortcuts                                          auto · Orchestrator · Gemini 4 Neon · high";
        let matched = exhaustion(plain_pane.as_bytes(), true)
            .expect("repeated Individual quota reached after > 继续 must trigger exhaustion");
        assert_eq!(matched.keyword, "to increase your limits. Resets in");
        assert!(exhaustion_keyword(&matched.keyword));
        assert!(!matched.continue_sent);
        assert_eq!(agy_model_family(plain_pane), Some(AgyModelFamily::Gemini));

        let rule = format!("\x1b[90m{}", "─".repeat(80));
        let styled_pane = format!(
            "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h58m3s.\n\
Error ID: 84828f28-51ad-4ca2-a15a-b5d0eea1f810-495\n\
\x1b[90m────────────────────────────────────────────────────────────\x1b[39m\n\
\x1b[1m\x1b[34m> 继续\x1b[0m\n\
\x1b[31m⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h57m27s.\x1b[39m\n\
Error ID: 84828f28-51ad-4ca2-a15a-b5d0eea1f810-498\n\
{rule}\n\
\x1b[94m>\x1b[39m \x1b[90mAuto mode: edits & safe commands auto-approved (shift+tab to cycle)\x1b[39m\n\
{rule}\n\
? for shortcuts\x1b[39m       \x1b[33mauto\x1b[2m\x1b[39m · Orchestrator · Gemini 4 Neon · high\n"
        );
        assert_eq!(
            composer_draft::scan_composer_draft(ComposerAgent::Agy, &styled_pane),
            ComposerScan::Empty
        );
    }

    #[test]
    fn account_rotation_agy_usable_quota_checks_all_non_argon_gemini_groups() {
        let make_summary = |primary_weekly: f64,
                            primary_5h: f64,
                            secondary_weekly: f64,
                            secondary_5h: f64,
                            argon_weekly: Option<f64>| {
            let mut groups = vec![
                json!({
                    "displayName": "Gemini Models",
                    "description": "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash",
                    "buckets": [
                        {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": primary_weekly},
                        {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": primary_5h}
                    ]
                }),
                json!({
                    "displayName": "Claude and GPT models",
                    "description": "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5, GPT-OSS 120B",
                    "buckets": [
                        {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.0},
                        {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 1.0}
                    ]
                }),
                json!({
                    "displayName": "Gemini Models",
                    "description": "Models within this group: Gemini 2.5 Pro, Gemini 3 Flash, Gemini 3.5 Flash Lite",
                    "buckets": [
                        {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": secondary_weekly},
                        {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": secondary_5h}
                    ]
                }),
            ];
            if let Some(argon) = argon_weekly {
                groups.push(json!({
                    "displayName": "Gemini 4 Argon",
                    "description": "Argon quota",
                    "buckets": [
                        {"bucketId": "argon-weekly", "window": "weekly", "remainingFraction": argon}
                    ]
                }));
            }
            json!({
                "ok": true,
                "models": {
                    "gemini-4-neon-high": {"quotaInfo": {"remainingFraction": 1.0}}
                },
                "quotaSummary": {"groups": groups}
            })
        };

        assert!(!usable_agy_quota(
            &make_summary(0.0, 0.9, 1.0, 1.0, None),
            AgyModelFamily::Gemini
        ));
        assert!(!usable_agy_quota(
            &make_summary(0.6, 0.0, 1.0, 1.0, None),
            AgyModelFamily::Gemini
        ));
        assert!(usable_agy_quota(
            &make_summary(0.6, 0.9, 1.0, 0.9, Some(0.0)),
            AgyModelFamily::Gemini
        ));
    }

    #[test]
    fn agy_rotation_candidates_prefer_paid_over_free_accounts() {
        let accounts = vec![
            json!({"id": "agy-cur", "active": true, "lastSwitchAt": 100, "variant": "agy", "isPaid": false}),
            json!({"id": "agy-free-older", "active": false, "lastSwitchAt": 10, "variant": "agy", "isPaid": false}),
            json!({"id": "agy-paid-newer", "active": false, "lastSwitchAt": 500, "variant": "agy", "isPaid": true}),
            json!({"id": "agy-paid-older", "active": false, "lastSwitchAt": 200, "variant": "agy", "isPaid": true}),
        ];
        let picked: Vec<String> = candidates(accounts, 1000, false)
            .into_iter()
            .map(|a| a["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(picked, vec!["agy-paid-older", "agy-paid-newer", "agy-free-older"]);
    }

    #[test]
    fn agy_rotation_falls_back_to_free_after_paid_accounts_exhausted() {
        let paid_id = "agy-paid-test-quarantine-1";
        let free_id = "agy-free-test-fallback-1";
        {
            let mut state = crate::lock_or_recover!(ROTATIONS.lock());
            state.exhausted_accounts.insert(paid_id.to_string(), 5_000);
        }
        let accounts = vec![
            json!({"id": "agy-cur-test-1", "active": true, "lastSwitchAt": 100, "variant": "agy", "isPaid": true}),
            json!({"id": paid_id, "active": false, "lastSwitchAt": 10, "variant": "agy", "isPaid": true}),
            json!({"id": free_id, "active": false, "lastSwitchAt": 50, "variant": "agy", "isPaid": false}),
        ];
        let picked: Vec<String> = candidates(accounts, 1000, false)
            .into_iter()
            .map(|a| a["id"].as_str().unwrap().to_string())
            .collect();
        {
            let mut state = crate::lock_or_recover!(ROTATIONS.lock());
            state.exhausted_accounts.remove(paid_id);
        }
        assert_eq!(picked, vec![free_id]);
    }

    fn make_agy_test_session(id: &str, signature: &str, reset_at: &str) -> TerminalSessionInfo {
        TerminalSessionInfo {
            id: id.to_string(),
            name: id.to_string(),
            previous_names: Vec::new(),
            title: None,
            user_name: default_terminal_user_name(),
            codex_api_preset_name: String::new(),
            codex_api_base_url: String::new(),
            origin: TerminalSessionOrigin::Normal,
            owner_key: String::new(),
            path: "/tmp/workspace".to_string(),
            icon_project_path: "/tmp/workspace".to_string(),
            display_path: "/tmp/workspace".to_string(),
            alive: true,
            connected: true,
            busy: false,
            activity_state: "error".to_string(),
            activity_label: "错误".to_string(),
            activity_agent: Some("AGY".to_string()),
            model_family: String::new(),
            activity_error_keyword: Some("Individual quota reached".to_string()),
            activity_error_signature: Some(signature.to_string()),
            activity_error_continue_sent: false,
            activity_error_input_queued: false,
            activity_error_auto_continue_at: Some(reset_at.to_string()),
            last_output_at: 1,
            idle: false,
            auto_compact_disabled: false,
            created_at: 1,
            last_opened_at: 1,
            group_token: String::new(),
            group_color: String::new(),
            group_name: String::new(),
            group_role: String::new(),
            group_order: 0,
            group_fixed_order: false,
            hidden: false,
        }
    }

    #[test]
    fn agy_reset_schedule_deferred_until_all_accounts_exhausted_or_auto_switch_disabled() {
        let pane = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 53m5s.\n\
Error ID: dc4a7e22-2e1f-4134-ae56-217463650ddf-914\n\
────────────────────\n>\n────────────────────\n? for shortcuts       Claude Opus 4.6 (Thinking)";
        let matched = exhaustion(pane.as_bytes(), true)
            .expect("exact AGY Individual quota reached message must match exhaustion");
        assert_eq!(matched.auto_continue_at.as_deref(), Some("53m5s"));

        let session_id = "s-agy-defer-reset-test";
        let sig = "sig-53m5s-1";
        clear_all_exhausted(session_id);

        let now = 1_700_000_000_000u64;
        // 1. Auto-switch enabled & not all exhausted -> reset_at suppressed, no schedule created.
        let mut sessions = vec![make_agy_test_session(session_id, sig, "53m5s")];
        assert!(owns_agy_error(&sessions[0]));
        assert!(should_defer_reset_schedule(&sessions[0], true));
        suppress_deferred_reset_times(&mut sessions, true);
        assert_eq!(sessions[0].activity_error_auto_continue_at, None);
        assert!(collect_terminal_auto_continue_schedules(&sessions, now).is_empty());

        // 2. Auto-switch disabled -> reset_at NOT suppressed, schedules immediately.
        let mut disabled_sessions = vec![make_agy_test_session(session_id, sig, "53m5s")];
        assert!(!should_defer_reset_schedule(&disabled_sessions[0], false));
        suppress_deferred_reset_times(&mut disabled_sessions, false);
        assert_eq!(
            disabled_sessions[0]
                .activity_error_auto_continue_at
                .as_deref(),
            Some("53m5s")
        );
        let immediate_schedules = collect_terminal_auto_continue_schedules(&disabled_sessions, now);
        assert_eq!(immediate_schedules.len(), 1);
        assert_eq!(immediate_schedules[0].1.due_at_millis, now + (53 * 60 + 5) * 1000 + 60_000);

        // 3. Auto-switch enabled & all accounts exhausted -> reset_at preserved and scheduled.
        mark_all_exhausted(session_id, vec![sig.to_string()]);
        let mut exhausted_sessions = vec![make_agy_test_session(session_id, sig, "53m5s")];
        assert!(!should_defer_reset_schedule(&exhausted_sessions[0], true));
        suppress_deferred_reset_times(&mut exhausted_sessions, true);
        assert_eq!(
            exhausted_sessions[0]
                .activity_error_auto_continue_at
                .as_deref(),
            Some("53m5s")
        );
        let fallback_schedules = collect_terminal_auto_continue_schedules(&exhausted_sessions, now);
        assert_eq!(fallback_schedules.len(), 1);
        assert_eq!(fallback_schedules[0].1.due_at_millis, now + (53 * 60 + 5) * 1000 + 60_000);

        // 4. Error signature changes or session recovers -> pruned so next error defers again.
        let new_sig_sessions = vec![make_agy_test_session(session_id, "sig-next-error", "12m0s")];
        prune_exhausted_sessions(&new_sig_sessions);
        assert!(!is_all_exhausted(session_id, sig));
        assert!(should_defer_reset_schedule(&new_sig_sessions[0], true));

        mark_all_exhausted(session_id, vec!["sig-next-error".to_string()]);
        let mut working_session = make_agy_test_session(session_id, "sig-next-error", "12m0s");
        working_session.activity_state = "working".to_string();
        prune_exhausted_sessions(&[working_session]);
        assert!(!is_all_exhausted(session_id, "sig-next-error"));
    }

    #[test]
    fn account_rotation_agy_feedback_survey_after_quota_error_is_safe_to_interrupt() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-agy-survey-interrupt-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let agy_mgr = crate::agy::Manager::load(dir.clone(), dir.join("home"));
        let codebuddy_mgr =
            crate::codebuddy::CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();

        let plain_rule = "─".repeat(80);
        let plain_survey_pane = format!(
            "{plain_rule}\n\
             > 先提交部署 其它地方可能会更改\n\
             ⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h42m46s.\n\
             Error ID: 9c81bac9-e022-4fdb-a9f6-efe824a530d5-431\n\
             \n\
              How's the CLI experience so far? Help us improve:\n\
              [1] Good  [2] Fine  [3] Bad  [0] Skip\n\
             \n\
             ? for shortcuts                                          auto · Orchestrator · Gemini 4 Neon · medium\n"
        );
        assert!(exhaustion(plain_survey_pane.as_bytes(), true).is_some());
        assert_eq!(agy_model_family(&plain_survey_pane), Some(AgyModelFamily::Gemini));

        let rule = format!("\x1b[90m{}", "─".repeat(80));
        let survey_pane = format!(
            "{rule}\n\
             \x1b[94m>\x1b[39m 先提交部署 其它地方可能会更改\n\
             \x1b[31m⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 127h42m46s.\x1b[39m\n\
             \x1b[90mError ID: 9c81bac9-e022-4fdb-a9f6-efe824a530d5-431\x1b[39m\n\
             \n\
             \x1b[39m \x1b[1mHow's the CLI experience so far? Help us improve:\x1b[39m\n\
             \x1b[0m \x1b[94m[1] Good  [2] Fine  [3] Bad  [0] Skip\x1b[39m\n\
             \n\
             \x1b[90m? for shortcuts\x1b[39m                                          \x1b[33mauto\x1b[2m\x1b[39m · Orchestrator · Gemini 4 Neon · medium\n"
        );
        assert!(composer_draft_safe_to_interrupt(AccountAgent::Agy(&agy_mgr), &survey_pane));
        assert!(!composer_draft_safe_to_interrupt(
            AccountAgent::CodeBuddy(&codebuddy_mgr),
            &survey_pane
        ));

        let with_draft = format!(
            "⚠ Individual quota reached. Resets in 1h.\n\
             {rule}\n\
             \x1b[94m>\x1b[39m 用户草稿\n\
             {rule}\n\
             ? for shortcuts       auto · Orchestrator · Gemini 4 Neon · medium\n"
        );
        assert!(!composer_draft_safe_to_interrupt(AccountAgent::Agy(&agy_mgr), &with_draft));

        let unrecognized = "⚠ Individual quota reached. Resets in 1h.\nunknown prompt";
        assert!(!composer_draft_safe_to_interrupt(AccountAgent::Agy(&agy_mgr), unrecognized));

        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn account_rotation_agy_rejects_near_empty_quota_below_threshold() {
        let summary_with_group = |five_h| {
            json!({
                "ok": true,
                "quotaSummary": {
                    "groups": [{
                        "displayName": "Gemini Models",
                        "buckets": [
                            {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.71},
                            {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": five_h}
                        ]
                    }]
                }
            })
        };
        assert!(!usable_agy_quota(&summary_with_group(0.0118), AgyModelFamily::Gemini));
        assert!(!usable_agy_quota(&summary_with_group(0.049), AgyModelFamily::Gemini));
        assert!(usable_agy_quota(&summary_with_group(0.05), AgyModelFamily::Gemini));
        assert!(usable_agy_quota(&summary_with_group(0.5), AgyModelFamily::Gemini));

        let summary_with_models = |frac| {
            json!({
                "ok": true,
                "models": {
                    "gemini-4-neon-high": {"quotaInfo": {"remainingFraction": frac}}
                }
            })
        };
        assert!(!usable_agy_quota(&summary_with_models(0.0118), AgyModelFamily::Gemini));
        assert!(!usable_agy_quota(&summary_with_models(0.049), AgyModelFamily::Gemini));
        assert!(usable_agy_quota(&summary_with_models(0.05), AgyModelFamily::Gemini));
        assert!(usable_agy_quota(&summary_with_models(0.5), AgyModelFamily::Gemini));
    }

    #[test]
    fn account_rotation_agy_ignores_live_token_overwrite_without_switch_timestamp_change() {
        let initial = [
            json!({"id": "agy-a", "active": true, "lastSwitchAt": 1000}),
            json!({"id": "agy-b", "active": false, "lastSwitchAt": 900}),
        ];
        let initial_max = agy_max_last_switch_at(&initial);
        assert_eq!(initial_max, Some(1000));

        // Token file overwritten by another agy process: active flipped, lastSwitchAt unchanged
        let token_overwritten = [
            json!({"id": "agy-a", "active": false, "lastSwitchAt": 1000}),
            json!({"id": "agy-b", "active": true, "lastSwitchAt": 900}),
        ];
        assert!(!account_changed_externally(true, &token_overwritten, "agy-a", initial_max));

        // Real external webClx switch: lastSwitchAt advances
        let real_switch = [
            json!({"id": "agy-a", "active": false, "lastSwitchAt": 1000}),
            json!({"id": "agy-b", "active": true, "lastSwitchAt": 2000}),
        ];
        assert!(account_changed_externally(true, &real_switch, "agy-a", initial_max));

        // Non-AGY agents still flag active account flips
        assert!(account_changed_externally(false, &token_overwritten, "agy-a", initial_max));
    }

    #[test]
    fn account_rotation_quarantines_recorded_session_account_for_agy() {
        assert_eq!(
            exhausted_account_to_quarantine(true, Some("agy-5efc86dbc2e7"), "agy-other"),
            "agy-5efc86dbc2e7"
        );
        assert_eq!(exhausted_account_to_quarantine(true, None, "agy-original"), "agy-original");
        assert_eq!(exhausted_account_to_quarantine(true, Some(""), "agy-original"), "agy-original");
        assert_eq!(
            exhausted_account_to_quarantine(false, Some("cb-recorded"), "cb-original"),
            "cb-original"
        );
    }

    #[test]
    fn account_rotation_agy_quarantine_uses_real_reset_time_with_cap() {
        let now = parse_rfc3339_millis("2026-12-02T01:00:00Z").unwrap();
        // Blocking 5h window resets in 12 minutes -> quarantine until reset + 5s grace
        let short_reset = json!({
            "ok": true,
            "quotaSummary": {
                "groups": [{
                    "displayName": "Gemini Models",
                    "buckets": [
                        {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.71, "resetTime": "2026-12-09T01:00:00Z"},
                        {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.01, "resetTime": "2026-12-02T01:12:00Z"}
                    ]
                }]
            }
        });
        assert_eq!(
            agy_quarantine_until_ms(&short_reset, AgyModelFamily::Gemini, now),
            now + 12 * 60_000 + RESET_TIME_GRACE_MS
        );

        // Blocking reset > 1h in the future -> capped at DEFAULT_EXHAUSTED_QUARANTINE_MS (1h)
        let long_reset = json!({
            "ok": true,
            "models": {
                "gemini-4-neon-high": {
                    "quotaInfo": {"remainingFraction": 0.0, "resetTime": "2026-12-02T04:00:00Z"}
                }
            }
        });
        assert_eq!(
            agy_quarantine_until_ms(&long_reset, AgyModelFamily::Gemini, now),
            now + DEFAULT_EXHAUSTED_QUARANTINE_MS
        );

        // Missing or already-past resetTime -> fallback to 1h
        let missing_reset = json!({"ok": false});
        assert_eq!(
            agy_quarantine_until_ms(&missing_reset, AgyModelFamily::Gemini, now),
            now + DEFAULT_EXHAUSTED_QUARANTINE_MS
        );
    }

    #[test]
    fn account_rotation_recovery_reset_clears_quarantine_all_exhausted_and_failed_backoff() {
        let mut state = RotationState::default();
        state
            .exhausted_accounts
            .insert("agy-recovered".to_string(), 9_999_999);
        state
            .exhausted_accounts
            .insert("agy-other".to_string(), 9_999_999);
        state
            .all_exhausted
            .insert("s1".to_string(), vec!["sig-1".to_string()]);
        state.attempted.insert(
            "s1".to_string(),
            AttemptedRecovery {
                at: 1000,
                signature: Some("sig-1".to_string()),
                kind: RecoveryCooldownKind::FailedSameSignature,
            },
        );
        state.attempted.insert(
            "s2".to_string(),
            AttemptedRecovery {
                at: 1000,
                signature: Some("sig-2".to_string()),
                kind: RecoveryCooldownKind::SucceededTransition,
            },
        );

        assert!(clear_account_quarantine_in_state(&mut state, "agy-recovered"));
        assert!(!state.exhausted_accounts.contains_key("agy-recovered"));
        assert!(state.exhausted_accounts.contains_key("agy-other"));
        assert!(state.all_exhausted.is_empty());
        assert!(!state.attempted.contains_key("s1"));
        assert!(state.attempted.contains_key("s2"));
    }

    #[test]
    fn account_rotation_expired_quarantine_unlocks_all_exhausted_sessions() {
        let mut state = RotationState::default();
        state
            .exhausted_accounts
            .insert("agy-expired".to_string(), 2_000);
        state
            .exhausted_accounts
            .insert("agy-still-blocked".to_string(), 5_000);
        state
            .all_exhausted
            .insert("s1".to_string(), vec!["sig-1".to_string()]);
        state.attempted.insert(
            "s1".to_string(),
            AttemptedRecovery {
                at: 1_000,
                signature: Some("sig-1".to_string()),
                kind: RecoveryCooldownKind::FailedSameSignature,
            },
        );

        // Before expiry: nothing unlocked
        assert!(!prune_expired_quarantines_locked(&mut state, 1_500));
        assert_eq!(state.exhausted_accounts.len(), 2);
        assert!(state.all_exhausted.contains_key("s1"));

        // After agy-expired reaches its resetTime: quarantine pruned and blocked rotations unlocked
        assert!(prune_expired_quarantines_locked(&mut state, 2_000));
        assert!(!state.exhausted_accounts.contains_key("agy-expired"));
        assert!(state.exhausted_accounts.contains_key("agy-still-blocked"));
        assert!(state.all_exhausted.is_empty());
        assert!(!state.attempted.contains_key("s1"));
    }

    #[test]
    fn account_rotation_strip_ansi_escapes_handles_sgr_osc_and_plain() {
        let styled = "\x1b[90m────\x1b[39m\n\x1b[94m>\x1b[39m \x1b]0;AGY\x07继续\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\\n\x1bM? for shortcuts";
        assert_eq!(
            strip_ansi_escapes(styled),
            "────\n> 继续link\n? for shortcuts"
        );
        assert_eq!(strip_ansi_escapes("plain text"), "plain text");
    }

    #[test]
    fn account_rotation_post_resume_wait_confirms_ready_or_falls_back_after_default_wait() {
        let ready_obs = PostResumePaneObservation {
            composer: ComposerScan::Empty,
            has_fresh_prompt: true,
            working: false,
            shell_ready: false,
        };
        assert_eq!(
            evaluate_post_resume_wait(
                Duration::from_secs(1),
                Duration::from_millis(500),
                Some(true),
                Some(&ready_obs),
            ),
            PostResumeWaitDecision::ContinueWaiting
        );
        assert_eq!(
            evaluate_post_resume_wait(
                Duration::from_secs(1),
                POST_RESUME_STABLE_GRACE,
                Some(true),
                Some(&ready_obs),
            ),
            PostResumeWaitDecision::ReadyConfirmed
        );

        // Snapshot unavailable: keep waiting before default fallback deadline, then proceed.
        assert_eq!(
            evaluate_post_resume_wait(
                Duration::from_secs(3),
                Duration::from_secs(3),
                Some(true),
                None,
            ),
            PostResumeWaitDecision::ContinueWaiting
        );
        assert_eq!(
            evaluate_post_resume_wait(
                POST_RESUME_FALLBACK_WAIT,
                POST_RESUME_FALLBACK_WAIT,
                Some(true),
                None,
            ),
            PostResumeWaitDecision::ReadyByFallback
        );

        // Unrecognized composer after default fallback wait proceeds instead of failing.
        let unrecognized_obs = PostResumePaneObservation {
            composer: ComposerScan::Unrecognized,
            has_fresh_prompt: false,
            working: false,
            shell_ready: false,
        };
        assert_eq!(
            evaluate_post_resume_wait(
                POST_RESUME_FALLBACK_WAIT,
                POST_RESUME_FALLBACK_WAIT,
                None,
                Some(&unrecognized_obs),
            ),
            PostResumeWaitDecision::ReadyByFallback
        );

        // User draft aborts immediately, even before fallback deadline.
        let draft_obs = PostResumePaneObservation {
            composer: ComposerScan::Draft(vec!["user draft".to_string()]),
            has_fresh_prompt: true,
            working: false,
            shell_ready: false,
        };
        assert_eq!(
            evaluate_post_resume_wait(
                Duration::from_secs(1),
                Duration::from_secs(1),
                Some(true),
                Some(&draft_obs),
            ),
            PostResumeWaitDecision::AbortUserDraft
        );

        // Back to shell after fallback deadline aborts instead of sending "继续" to bash.
        let shell_obs = PostResumePaneObservation {
            composer: ComposerScan::Unrecognized,
            has_fresh_prompt: false,
            working: false,
            shell_ready: true,
        };
        assert_eq!(
            evaluate_post_resume_wait(
                POST_RESUME_FALLBACK_WAIT,
                POST_RESUME_FALLBACK_WAIT,
                Some(false),
                Some(&shell_obs),
            ),
            PostResumeWaitDecision::AbortBackToShell
        );

        // Working state waits until POST_RESUME_MAX_WAIT, then aborts without duplicate continue.
        let working_obs = PostResumePaneObservation {
            composer: ComposerScan::Empty,
            has_fresh_prompt: true,
            working: true,
            shell_ready: false,
        };
        assert_eq!(
            evaluate_post_resume_wait(
                POST_RESUME_FALLBACK_WAIT,
                Duration::from_secs(1),
                Some(true),
                Some(&working_obs),
            ),
            PostResumeWaitDecision::ContinueWaiting
        );
        assert_eq!(
            evaluate_post_resume_wait(
                POST_RESUME_MAX_WAIT,
                Duration::from_secs(1),
                Some(true),
                Some(&working_obs),
            ),
            PostResumeWaitDecision::AbortWorkingTimeout
        );
    }

    #[test]
    fn account_rotation_verify_resumed_session_id_allows_unavailable_but_rejects_mismatch() {
        let expected = terminal_core::ResumeCommandInfo {
            program: "agy".to_string(),
            resume_id: "93b0d99e-cc97-4ae0-8b55-140648b4d8ec".to_string(),
            command: "agy --conversation=93b0d99e-cc97-4ae0-8b55-140648b4d8ec".to_string(),
        };
        assert!(verify_resumed_session_id(&expected, None).is_ok());

        let matching = DetectedResumeSession {
            info: expected.clone(),
            source: "native_presence",
        };
        assert!(verify_resumed_session_id(&expected, Some(&matching)).is_ok());

        let wrong_id = DetectedResumeSession {
            info: terminal_core::ResumeCommandInfo {
                program: "agy".to_string(),
                resume_id: "00000000-0000-0000-0000-000000000000".to_string(),
                command: "agy --conversation=00000000-0000-0000-0000-000000000000".to_string(),
            },
            source: "native_presence",
        };
        assert!(verify_resumed_session_id(&expected, Some(&wrong_id)).is_err());

        let wrong_program = DetectedResumeSession {
            info: terminal_core::ResumeCommandInfo {
                program: "codebuddy".to_string(),
                resume_id: expected.resume_id.clone(),
                command: format!("codebuddy --resume={}", expected.resume_id),
            },
            source: "process_fd",
        };
        assert!(verify_resumed_session_id(&expected, Some(&wrong_program)).is_err());
    }

    #[test]
    fn account_rotation_stopped_resume_info_falls_back_to_known_id_when_snapshot_fails() {
        let known = terminal_core::ResumeCommandInfo {
            program: "agy".to_string(),
            resume_id: "93b0d99e-cc97-4ae0-8b55-140648b4d8ec".to_string(),
            command: "agy --conversation=93b0d99e-cc97-4ae0-8b55-140648b4d8ec".to_string(),
        };
        let fallback = resolve_stopped_resume_info(
            b"before",
            Err(anyhow::anyhow!("读取 tmux 终端历史失败: 命令执行超时")),
            "agy",
            Some(&known),
        )
        .expect("known resume id should act as fallback when stopped snapshot fails");
        assert_eq!(fallback, known);

        assert!(
            resolve_stopped_resume_info(
                b"before",
                Err(anyhow::anyhow!("读取 tmux 终端历史失败: 命令执行超时")),
                "agy",
                None,
            )
            .is_err()
        );
    }
}
