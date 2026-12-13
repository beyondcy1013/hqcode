use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock, RwLock},
};

// ===== Antigravity OAuth（对齐 CLIProxyAPI internal/auth/antigravity 的实现）=====
const AGY_CLIENT_ID: &str =
    "";
const AGY_CLIENT_SECRET: &str = "";

fn agy_oauth_client_credentials_from_token(
    token: Option<&Value>,
) -> Result<(String, String), String> {
    let token_str = |key: &str| {
        token.and_then(|value| {
            value
                .get(key)
                .or_else(|| value.get("token").and_then(|inner| inner.get(key)))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        })
    };
    let client_id = std::env::var("HQCODE_AGY_CLIENT_ID")
        .ok()
        .or_else(|| std::env::var("AGY_OAUTH_CLIENT_ID").ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| token_str("client_id"))
        .unwrap_or_else(|| AGY_CLIENT_ID.trim().to_string());
    let client_secret = std::env::var("HQCODE_AGY_CLIENT_SECRET")
        .ok()
        .or_else(|| std::env::var("AGY_OAUTH_CLIENT_SECRET").ok())
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| token_str("client_secret"))
        .unwrap_or_else(|| AGY_CLIENT_SECRET.trim().to_string());
    if client_id.is_empty() || client_secret.is_empty() {
        return Err(
            "未配置 AGY OAuth Client ID/Secret，请设置 AGY_OAUTH_CLIENT_ID 与 AGY_OAUTH_CLIENT_SECRET 环境变量"
                .into(),
        );
    }
    Ok((client_id, client_secret))
}
const AGY_AUTH_ENDPOINT: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const AGY_TOKEN_ENDPOINT: &str = "https://oauth2.googleapis.com/token";
const AGY_USERINFO_ENDPOINT: &str = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
/// 与 CLIProxyAPI 一致的本机回跳地址；浏览器端没有监听时页面打不开，
/// 但地址栏仍带 code，由用户粘贴回来兑换。
const AGY_REDIRECT_URI: &str = "http://localhost:51121/oauth-callback";
const AGY_SCOPES: &str = "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs";
/// 与 CLIProxyAPI misc.AntigravityRequestUserAgent 一致的短 UA（使用其 fallback 版本号）。
const AGY_USER_AGENT: &str = "antigravity/hub/2.9.1 darwin/arm64";
/// 与当前 agy CLI (1.5.10) 一致的 User-Agent，确保 retrieveUserQuotaSummary 返回完整的
/// Gemini Models 与 Gemini 4 Argon 分组。
const AGY_CLI_USER_AGENT: &str = "antigravity/cli/1.5.10 (os_type=linux; arch=amd64)";
const AGY_CODE_ASSIST_BASE_URL: &str = "https://daily-cloudcode-pa.googleapis.com";
const AGY_OAUTH_SESSION_TTL_SECS: i64 = 600;
const AGY_HTTP_TIMEOUT_SECS: u64 = 90;
const AGY_ACTIVATE_PROMPT_TIMEOUT_SECS: u64 = 60;

#[derive(Clone)]
struct AgyOAuthSession {
    state: String,
    target_id: Option<String>,
    expires_at: i64,
}

fn agy_oauth_sessions() -> &'static RwLock<HashMap<String, AgyOAuthSession>> {
    static SESSIONS: OnceLock<RwLock<HashMap<String, AgyOAuthSession>>> = OnceLock::new();
    SESSIONS.get_or_init(|| RwLock::new(HashMap::new()))
}

fn random_hex_string() -> String {
    use rand::RngCore;
    let mut bytes = [0_u8; 16];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn agy_oauth_auth_url(state: &str) -> Result<String, String> {
    let (client_id, _) = agy_oauth_client_credentials_from_token(None)?;
    let url = reqwest::Url::parse_with_params(
        AGY_AUTH_ENDPOINT,
        &[
            ("access_type", "offline"),
            ("client_id", client_id.as_str()),
            ("prompt", "consent"),
            ("redirect_uri", AGY_REDIRECT_URI),
            ("response_type", "code"),
            ("scope", AGY_SCOPES),
            ("state", state),
        ],
    )
    .map_err(|error| format!("构造 Antigravity 授权链接失败: {error}"))?;
    Ok(url.to_string())
}

fn agy_oauth_insert_session(target_id: Option<String>) -> Result<(String, String), String> {
    let now = now();
    let mut sessions = agy_oauth_sessions().write().unwrap();
    sessions.retain(|_, session| session.expires_at > now);
    let state = random_hex_string();
    let session_id = loop {
        let candidate = random_hex_string();
        if !sessions.contains_key(&candidate) {
            break candidate;
        }
    };
    sessions.insert(
        session_id.clone(),
        AgyOAuthSession {
            state: state.clone(),
            target_id,
            expires_at: now + AGY_OAUTH_SESSION_TTL_SECS,
        },
    );
    Ok((session_id, state))
}

fn agy_oauth_take_session(session_id: &str) -> Result<AgyOAuthSession, String> {
    let mut sessions = agy_oauth_sessions().write().unwrap();
    match sessions.remove(session_id) {
        Some(session) if session.expires_at > now() => Ok(session),
        Some(_) => Err("AGY 登录会话已过期，请重新发起登录。".into()),
        None => Err("找不到 AGY 登录会话，请重新发起登录。".into()),
    }
}

/// 解析 Google 登录回调文本：完整 URL 时取 query，否则视为裸 code。
fn agy_oauth_parse_callback(raw: &str) -> (String, String) {
    let text = raw.trim();
    if text.is_empty() {
        return (String::new(), String::new());
    }
    if let Ok(url) = reqwest::Url::parse(text) {
        let mut code = String::new();
        let mut state = String::new();
        for (key, value) in url.query_pairs() {
            match key.to_string().as_str() {
                "code" => code = value.to_string(),
                "state" => state = value.to_string(),
                _ => {}
            }
        }
        if !code.is_empty() || !state.is_empty() {
            return (code, state);
        }
    }
    (text.to_string(), String::new())
}

fn agy_oauth_client() -> Result<Client, String> {
    Client::builder()
        .timeout(std::time::Duration::from_secs(AGY_HTTP_TIMEOUT_SECS))
        .build()
        .map_err(|error| format!("构造 HTTP 客户端失败: {error}"))
}

#[derive(Default)]
pub(crate) struct AgyOAuthTokens {
    access_token: String,
    refresh_token: Option<String>,
    expires_in: Option<i64>,
    token_type: Option<String>,
    id_token: Option<String>,
}

async fn agy_oauth_exchange_code(client: &Client, code: &str) -> Result<AgyOAuthTokens, String> {
    let (client_id, client_secret) = agy_oauth_client_credentials_from_token(None)?;
    let response = client
        .post(AGY_TOKEN_ENDPOINT)
        .form(&[
            ("code", code),
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("redirect_uri", AGY_REDIRECT_URI),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await
        .map_err(|error| {
            auth_core::format_reqwest_error("请求 Google token 端点", &error, AGY_HTTP_TIMEOUT_SECS)
        })?;
    let status = response.status();
    let body: Value = response.json().await.map_err(|error| {
        auth_core::format_reqwest_error("读取 Google token 响应", &error, AGY_HTTP_TIMEOUT_SECS)
    })?;
    if !status.is_success() {
        let detail = body
            .get("error_description")
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| body.to_string());
        return Err(format!("Google token 兑换失败 (HTTP {status}): {detail}"));
    }
    let access_token = body
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
        .ok_or_else(|| "Google token 响应缺少 access_token".to_string())?
        .to_string();
    Ok(AgyOAuthTokens {
        access_token,
        refresh_token: body
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string),
        expires_in: body.get("expires_in").and_then(Value::as_i64),
        token_type: body
            .get("token_type")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string),
        id_token: body
            .get("id_token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|token| !token.is_empty())
            .map(str::to_string),
    })
}

async fn agy_oauth_fetch_email(client: &Client, tokens: &AgyOAuthTokens) -> String {
    if let Ok(response) = client
        .get(AGY_USERINFO_ENDPOINT)
        .bearer_auth(&tokens.access_token)
        .header("user-agent", AGY_USER_AGENT)
        .send()
        .await
    {
        if response.status().is_success() {
            if let Ok(body) = response.json::<Value>().await {
                if let Some(email) = body
                    .get("email")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|email| !email.is_empty())
                {
                    return email.to_string();
                }
            }
        }
    }
    // 回退：从 id_token 的 JWT payload 里解 email（与 detect_current 相同做法）。
    if let Some(jwt) = tokens.id_token.as_deref() {
        let parts: Vec<&str> = jwt.split('.').collect();
        if parts.len() >= 2 {
            use base64::Engine;
            if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(parts[1])
                .or_else(|_| base64::engine::general_purpose::STANDARD.decode(parts[1]))
            {
                if let Ok(payload) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(email) = payload
                        .get("email")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|email| !email.is_empty())
                    {
                        return email.to_string();
                    }
                }
            }
        }
    }
    String::new()
}

fn agy_oauth_token_expiry(expires_in: Option<i64>) -> Value {
    let Some(expires_in) = expires_in.filter(|seconds| *seconds > 0) else {
        return Value::Null;
    };
    let now = runtime_paths_core::local_time::now_local_offset_datetime()
        + time::Duration::seconds(expires_in);
    now.format(&time::format_description::well_known::Rfc3339)
        .map(Value::String)
        .unwrap_or(Value::Null)
}

/// 纯逻辑：把一次 OAuth 登录结果写入账号库。
/// - target 有值：重新登录，只更新该账号；未返回新 refresh token 时保留旧的。
/// - target 无值：新登录，按 email upsert。
/// 返回 (账号下标, 是否当前生效, 是否保留了旧 refresh token, 是否新建账号)。
fn apply_oauth_login(
    accounts: &mut Vec<Account>,
    target: Option<&str>,
    email: &str,
    tokens: &AgyOAuthTokens,
    now_secs: i64,
) -> Result<(usize, bool, bool, bool), String> {
    let expiry = agy_oauth_token_expiry(tokens.expires_in);
    let write_login = |account: &mut Account| {
        if !account.token.is_object() {
            account.token = json!({"auth_method": "consumer", "token": {}});
        }
        if account
            .token
            .get("auth_method")
            .and_then(Value::as_str)
            .is_none()
        {
            account.token["auth_method"] = json!("consumer");
        }
        if !account
            .token
            .get("token")
            .map(Value::is_object)
            .unwrap_or(false)
        {
            account.token["token"] = json!({});
        }
        let old_refresh = account.token["token"]
            .get("refresh_token")
            .and_then(Value::as_str)
            .map(str::to_string);
        account.token["token"]["access_token"] = json!(tokens.access_token);
        if let Some(refresh) = tokens.refresh_token.as_deref() {
            account.token["token"]["refresh_token"] = json!(refresh);
        } else if old_refresh.is_none() {
            object_remove(&mut account.token["token"], "refresh_token");
        }
        account.token["token"]["token_type"] =
            json!(tokens.token_type.clone().unwrap_or_else(|| "Bearer".into()));
        if let Some(expires_in) = tokens.expires_in {
            account.token["token"]["expires_in"] = json!(expires_in);
        } else {
            object_remove(&mut account.token["token"], "expires_in");
        }
        match expiry {
            Value::Null => object_remove(&mut account.token["token"], "expiry"),
            ref value => account.token["token"]["expiry"] = value.clone(),
        }
        match tokens.id_token.as_deref() {
            Some(id_token) => account.token["id_token"] = json!(id_token),
            None => object_remove(&mut account.token, "id_token"),
        }
        if !email.is_empty() {
            account.email = email.to_string();
        }
        account.saved_at = now_secs;
        account.quota_cache = Value::Null;
        account.quota_cached_at = 0;
    };

    if let Some(target_id) = target {
        let index = accounts
            .iter()
            .position(|account| account.id == target_id)
            .ok_or_else(|| "找不到 AGY 账号".to_string())?;
        let is_current = accounts[index].current;
        let refresh_kept = tokens.refresh_token.is_none()
            && accounts[index].token["token"]
                .get("refresh_token")
                .and_then(Value::as_str)
                .is_some();
        write_login(&mut accounts[index]);
        return Ok((index, is_current, refresh_kept, false));
    }

    if !email.is_empty() {
        if let Some(index) = accounts
            .iter()
            .position(|account| account.email.eq_ignore_ascii_case(email))
        {
            write_login(&mut accounts[index]);
            return Ok((index, accounts[index].current, false, false));
        }
    }
    let name = if email.is_empty() {
        "AGY 账号".to_string()
    } else {
        default_account_name(email)
    };
    let mut account = Account {
        switch_count: 0,
        switch_history: Vec::new(),
        id: fresh_account_id(accounts, email),
        name,
        email: email.to_string(),
        token: Value::Null,
        settings: Value::Null,
        current: false,
        disabled: false,
        note: None,
        saved_at: now_secs,
        last_switch_at: None,
        quota_cache: Value::Null,
        quota_cached_at: 0,
    };
    write_login(&mut account);
    accounts.push(account);
    Ok((accounts.len() - 1, false, false, true))
}

fn object_remove(value: &mut Value, key: &str) {
    if let Some(object) = value.as_object_mut() {
        object.remove(key);
    }
}

#[derive(Clone, Serialize, Deserialize, Default)]
struct Account {
    id: String,
    name: String,
    email: String,
    token: Value,
    settings: Value,
    current: bool,
    #[serde(default)]
    disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    note: Option<String>,
    saved_at: i64,
    #[serde(default)]
    switch_count: u64,
    /// 最近一次切换到该账号的时间（毫秒）；旧数据没有记录时为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_switch_at: Option<i64>,
    /// 每次切换到该账号的时间戳（毫秒），用于按时间窗口统计使用次数。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    switch_history: Vec<i64>,
    #[serde(default)]
    quota_cache: Value,
    #[serde(default)]
    quota_cached_at: i64,
}
#[derive(Clone, Serialize)]
struct AgyApplyResult {
    id: String,
    name: String,
    ok: bool,
    error: Option<String>,
    finished_at_ms: i64,
}

#[derive(Clone, Serialize)]
struct AgyQuotaErrorRecord {
    message: String,
    at_ms: i64,
}

#[derive(Clone, Default, Serialize)]
struct AgyQuotaAllTaskState {
    running: bool,
    total: usize,
    completed: usize,
    succeeded: usize,
    failed: usize,
    skipped_in_flight: usize,
    current_id: Option<String>,
    current_name: Option<String>,
    errors: Vec<String>,
    #[serde(default)]
    weekly_activations: Vec<crate::workflow_scheduler::AgyWeeklyActivationSyncResult>,
    started_at_ms: i64,
    finished_at_ms: Option<i64>,
}

#[derive(Clone, Serialize)]
struct AgyActivateTimerAccountResult {
    id: String,
    name: String,
    email: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_preview: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    duration_ms: u64,
}

#[derive(Clone, Default, Serialize)]
struct AgyActivateTimersTaskState {
    running: bool,
    total: usize,
    completed: usize,
    succeeded: usize,
    failed: usize,
    current_id: Option<String>,
    current_name: Option<String>,
    prompt: String,
    restored_original: bool,
    results: Vec<AgyActivateTimerAccountResult>,
    errors: Vec<String>,
    started_at_ms: i64,
    finished_at_ms: Option<i64>,
}

#[derive(Default)]
struct AgyTaskState {
    apply_seq: u64,
    applying_id: Option<String>,
    last_apply: Option<AgyApplyResult>,
    quoting_ids: HashSet<String>,
    inflight_quota: HashMap<String, tokio::sync::broadcast::Sender<Value>>,
    quota_errors: HashMap<String, AgyQuotaErrorRecord>,
    quota_all: AgyQuotaAllTaskState,
    activate_timers: AgyActivateTimersTaskState,
}

#[derive(Clone)]
pub(crate) struct Manager {
    file: PathBuf,
    home: PathBuf,
    accounts: Arc<RwLock<Vec<Account>>>,
    tasks: Arc<RwLock<AgyTaskState>>,
    workflow_scheduler: Arc<OnceLock<crate::workflow_scheduler::WorkflowScheduler>>,
}
fn group_identity_label(g: &Value) -> String {
    let name = g
        .get("displayName")
        .or_else(|| g.get("name"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let mut label = String::from(name);
    if let Some(buckets) = g.get("buckets").and_then(Value::as_array) {
        for bucket in buckets {
            label.push(' ');
            label.push_str(
                bucket
                    .get("bucketId")
                    .or_else(|| bucket.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
            label.push(' ');
            label.push_str(
                bucket
                    .get("displayName")
                    .or_else(|| bucket.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or(""),
            );
        }
    }
    label.to_ascii_lowercase()
}

fn is_argon_group(g: &Value) -> bool {
    // 仅根据组名和 bucket 标识判定 Argon 专属组；不能看 description，因为付费 PRO 的
    // "Gemini Models" 组 description 中会列出 "Gemini 4 Argon" 作为共享池模型之一。
    group_identity_label(g).contains("argon")
}

fn is_gemini_group(g: &Value) -> bool {
    if is_argon_group(g) {
        return false;
    }
    let identity = group_identity_label(g);
    if identity.contains("gemini") {
        return true;
    }
    g.get("description")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase()
        .contains("gemini")
}

fn has_argon_group(summary: &Value) -> bool {
    summary
        .get("groups")
        .and_then(Value::as_array)
        .map(|groups| groups.iter().any(is_argon_group))
        .unwrap_or(false)
}

fn has_gemini_group(summary: &Value) -> bool {
    summary
        .get("groups")
        .and_then(Value::as_array)
        .map(|groups| groups.iter().any(is_gemini_group))
        .unwrap_or(false)
}

/// 判断 AGY quota_cache 是否属于付费 Pro 账号（与前端 `isPaidAgyQuotaCache` 一致：
/// 仅当已启用 Gemini 4 Neon/Carbon/Argon 模型，或 quotaSummary 分组中包含对应模型时为 true）。
pub(crate) fn is_paid_quota_cache(quota_cache: &Value) -> bool {
    if quota_cache.get("ok") != Some(&Value::Bool(true)) {
        return false;
    }
    let is_paid_model_key = |key: &str| {
        let lower = key.to_ascii_lowercase();
        ["gemini-4-neon", "gemini-4-carbon", "gemini-4-argon"]
            .iter()
            .any(|prefix| {
                lower == *prefix
                    || lower
                        .strip_prefix(prefix)
                        .is_some_and(|rest| rest.starts_with('-'))
            })
    };
    if let Some(models) = quota_cache.get("models").and_then(Value::as_object) {
        let has_paid_enabled = models.iter().any(|(key, val)| {
            let lower = key.to_ascii_lowercase();
            !lower.contains("disabled")
                && val.get("disabled") != Some(&Value::Bool(true))
                && is_paid_model_key(key)
        });
        if has_paid_enabled {
            return true;
        }
    }
    if let Some(groups) = quota_cache
        .get("quotaSummary")
        .and_then(|s| s.get("groups"))
        .and_then(Value::as_array)
    {
        return groups.iter().any(|g| {
            let text = [
                g.get("displayName").and_then(Value::as_str).unwrap_or(""),
                g.get("name").and_then(Value::as_str).unwrap_or(""),
                g.get("description").and_then(Value::as_str).unwrap_or(""),
            ]
            .join(" ")
            .to_ascii_lowercase();
            text.contains("gemini 4 neon")
                || text.contains("gemini 4 carbon")
                || text.contains("gemini 4 argon")
        });
    }
    false
}

fn extract_model_family_quota(
    models: &Value,
    match_name: impl Fn(&str) -> bool,
) -> Option<(f64, String)> {
    let models_obj = models.as_object()?;
    let mut min_fraction: Option<f64> = None;
    let mut reset_time: Option<String> = None;

    for (name, model) in models_obj {
        let lower = name.to_ascii_lowercase();
        if !match_name(&lower) || lower.contains("disabled") {
            continue;
        }
        if model.get("disabled") == Some(&Value::Bool(true)) {
            continue;
        }
        if let Some(qi) = model.get("quotaInfo").or_else(|| model.get("quota_info")) {
            let rt_str = qi
                .get("resetTime")
                .or_else(|| qi.get("reset_time"))
                .and_then(Value::as_str)
                .unwrap_or("");
            // Google Proto3 JSON omits remainingFraction when exhausted (0.0) while keeping resetTime.
            let frac_opt = qi
                .get("remainingFraction")
                .or_else(|| qi.get("remaining_fraction"))
                .and_then(Value::as_f64)
                .filter(|frac| frac.is_finite() && *frac >= 0.0)
                .or_else(|| (!rt_str.is_empty()).then_some(0.0));
            if let Some(frac) = frac_opt {
                min_fraction = Some(match min_fraction {
                    Some(cur) => cur.min(frac),
                    None => frac,
                });
            }
            if !rt_str.is_empty() && reset_time.is_none() {
                reset_time = Some(rt_str.to_string());
            }
        }
    }

    min_fraction.map(|frac| (frac, reset_time.unwrap_or_default()))
}

fn extract_gemini_quota(models: &Value) -> Option<(f64, String)> {
    extract_model_family_quota(models, |lower| lower.contains("gemini") && !lower.contains("argon"))
}

fn extract_argon_quota(models: &Value) -> Option<(f64, String)> {
    extract_model_family_quota(models, |lower| lower.contains("argon"))
}

fn parse_rfc3339_millis(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let dt = time::OffsetDateTime::parse(trimmed, &time::format_description::well_known::Rfc3339)
        .ok()?;
    let millis = dt.unix_timestamp_nanos() / 1_000_000;
    u64::try_from(millis).ok()
}

pub(crate) fn extract_weekly_reset_time_millis(quota_summary: &Value, now_ms: u64) -> Option<u64> {
    let groups = quota_summary.get("groups").and_then(Value::as_array)?;
    let mut gemini_earliest: Option<u64> = None;
    let mut any_earliest: Option<u64> = None;
    for group in groups {
        let is_gemini = is_gemini_group(group);
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let window = bucket.get("window").and_then(Value::as_str).unwrap_or("");
            let bucket_id = bucket
                .get("bucketId")
                .or_else(|| bucket.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if window != "weekly" && !bucket_id.to_ascii_lowercase().contains("weekly") {
                continue;
            }
            let Some(rt) = bucket
                .get("resetTime")
                .or_else(|| bucket.get("reset_time"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            let Some(ms) = parse_rfc3339_millis(rt).filter(|&ms| ms > now_ms) else {
                continue;
            };
            if is_gemini {
                gemini_earliest = Some(gemini_earliest.map_or(ms, |cur| cur.min(ms)));
            }
            any_earliest = Some(any_earliest.map_or(ms, |cur| cur.min(ms)));
        }
    }
    gemini_earliest.or(any_earliest)
}

pub(crate) fn extract_weekly_remaining_fraction(quota_cache: &Value) -> Option<f64> {
    let summary = quota_cache
        .get("quotaSummary")
        .filter(|v| v.is_object())
        .unwrap_or(quota_cache);
    let groups = summary.get("groups").and_then(Value::as_array)?;
    let mut gemini_min: Option<f64> = None;
    let mut any_min: Option<f64> = None;
    for group in groups {
        let is_gemini = is_gemini_group(group);
        let Some(buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };
        for bucket in buckets {
            let window = bucket.get("window").and_then(Value::as_str).unwrap_or("");
            let bucket_id = bucket
                .get("bucketId")
                .or_else(|| bucket.get("id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            if window != "weekly" && !bucket_id.to_ascii_lowercase().contains("weekly") {
                continue;
            }
            let Some(frac) = bucket
                .get("remainingFraction")
                .and_then(Value::as_f64)
                .filter(|f| f.is_finite())
            else {
                continue;
            };
            if is_gemini {
                gemini_min = Some(gemini_min.map_or(frac, |cur| cur.min(frac)));
            }
            any_min = Some(any_min.map_or(frac, |cur| cur.min(frac)));
        }
    }
    gemini_min.or(any_min)
}

fn find_weekly_reset_time(quota_summary: &Value) -> Option<String> {
    let groups = quota_summary.get("groups").and_then(Value::as_array)?;
    for group in groups {
        if let Some(buckets) = group.get("buckets").and_then(Value::as_array) {
            for bucket in buckets {
                let window = bucket.get("window").and_then(Value::as_str).unwrap_or("");
                let bucket_id = bucket
                    .get("bucketId")
                    .or_else(|| bucket.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if window == "weekly" || bucket_id.contains("weekly") {
                    if let Some(rt) = bucket
                        .get("resetTime")
                        .or_else(|| bucket.get("reset_time"))
                        .and_then(Value::as_str)
                    {
                        if !rt.is_empty() {
                            return Some(rt.to_string());
                        }
                    }
                }
            }
        }
    }
    None
}

/// 从 quotaSummary 现有 Gemini group 的 weekly bucket 中读取真实 remainingFraction。
/// 仅在需要合成/补全 weekly bucket 时调用，以避免写死 1.0。
/// 返回 Some(frac) 表示 API 已有真实数据；None 表示无法从 summary 获取，调用方决定如何兜底。
fn find_weekly_gemini_fraction(quota_summary: &Value) -> Option<f64> {
    let groups = quota_summary.get("groups").and_then(Value::as_array)?;
    for group in groups {
        if !is_gemini_group(group) {
            continue;
        }
        if let Some(buckets) = group.get("buckets").and_then(Value::as_array) {
            for bucket in buckets {
                let window = bucket.get("window").and_then(Value::as_str).unwrap_or("");
                let bucket_id = bucket
                    .get("bucketId")
                    .or_else(|| bucket.get("id"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if window == "weekly" || bucket_id.contains("weekly") {
                    // Proto3 JSON omits remainingFraction when exhausted (0.0).
                    let has_reset = bucket
                        .get("resetTime")
                        .or_else(|| bucket.get("reset_time"))
                        .and_then(Value::as_str)
                        .map(|s| !s.is_empty())
                        .unwrap_or(false);
                    let frac = bucket
                        .get("remainingFraction")
                        .or_else(|| bucket.get("remaining_fraction"))
                        .and_then(Value::as_f64)
                        .filter(|f| f.is_finite() && *f >= 0.0)
                        .or_else(|| has_reset.then_some(0.0));
                    if let Some(f) = frac {
                        return Some(f);
                    }
                }
            }
        }
    }
    None
}

pub(crate) fn synthesize_gemini_quota_summary(quota_summary: &mut Value, models: &Value) -> bool {
    let mut modified = false;

    if quota_summary.is_null() {
        *quota_summary = json!({
            "description": "Within each group, models share limits.",
            "groups": [],
        });
        modified = true;
    }

    // 自愈：旧逻辑会把 description 含 "Gemini 4 Argon" 的真实 Gemini Models 组误判为 Argon，
    // 从而追加一个重复的合成 Gemini Models 组。当检测到已有多个 Gemini 组且其中一个为真实组时，
    // 移除多余的合成假组。
    if let Some(groups) = quota_summary
        .get_mut("groups")
        .and_then(Value::as_array_mut)
    {
        let synth_desc =
            "Models within this group: Gemini 2.5 Pro, Gemini 3 Flash, Gemini 3.5 Flash Lite";
        let has_real_gemini = groups.iter().any(|g| {
            is_gemini_group(g) && g.get("description").and_then(Value::as_str) != Some(synth_desc)
        });
        if has_real_gemini {
            let before = groups.len();
            groups.retain(|g| {
                !(is_gemini_group(g)
                    && g.get("description").and_then(Value::as_str) == Some(synth_desc))
            });
            if groups.len() != before {
                modified = true;
            }
        }
    }

    let weekly_reset_time = find_weekly_reset_time(quota_summary);

    // 1. Gemini Models synthesis
    if !has_gemini_group(quota_summary) {
        if let Some((frac, reset_time)) = extract_gemini_quota(models) {
            let weekly_rt = weekly_reset_time
                .clone()
                .unwrap_or_else(|| reset_time.clone());
            // 优先从 quotaSummary 现有数据中读取真实周额度；
            // 若 API 未返回（如纯合成场景），取 None 表示无数据（前端显示"-"）。
            let weekly_frac = find_weekly_gemini_fraction(quota_summary);
            let gemini_group = json!({
                "displayName": "Gemini Models",
                "description": "Models within this group: Gemini 2.5 Pro, Gemini 3 Flash, Gemini 3.5 Flash Lite",
                "buckets": [
                    {
                        "bucketId": "gemini-weekly",
                        "window": "weekly",
                        "displayName": "Weekly Limit Remaining",
                        "remainingFraction": weekly_frac,
                        "resetTime": weekly_rt,
                    },
                    {
                        "bucketId": "gemini-5h",
                        "window": "5h",
                        "displayName": "Five Hour Limit Remaining",
                        "remainingFraction": frac,
                        "resetTime": reset_time,
                    }
                ],
            });
            if let Some(obj) = quota_summary.as_object_mut() {
                let groups_entry = obj.entry("groups").or_insert_with(|| json!([]));
                if let Some(arr) = groups_entry.as_array_mut() {
                    arr.push(gemini_group);
                    modified = true;
                }
            }
        }
    }
    // 注意：当 Gemini group 已存在（has_gemini_group 为 true）且缺少 weekly bucket 时，
    // 说明 retrieveUserQuotaSummary API 本身未返回 weekly 数据。
    // 此时不再合成假的 weekly bucket（原来写死 1.0），前端将显示 "-"，避免误导用户。

    // 2. Gemini 4 Argon synthesis from real model quotaInfo when summary lacks Argon
    if !has_argon_group(quota_summary) {
        if let Some((argon_frac, argon_rt)) = extract_argon_quota(models) {
            let weekly_rt = if !argon_rt.is_empty() {
                argon_rt
            } else {
                weekly_reset_time.unwrap_or_default()
            };
            let argon_group = json!({
                "displayName": "Gemini 4 Argon",
                "description": "For paid Pro plans, Argon quota is separate. Higher Argon quota (included as part of the larger Gemini quota bucket) is available on Ultra plans.",
                "buckets": [
                    {
                        "bucketId": "argon-weekly",
                        "window": "weekly",
                        "displayName": "Gemini 4 Argon Weekly Limit",
                        "remainingFraction": argon_frac,
                        "resetTime": weekly_rt,
                    }
                ],
            });
            if let Some(obj) = quota_summary.as_object_mut() {
                let groups_entry = obj.entry("groups").or_insert_with(|| json!([]));
                if let Some(arr) = groups_entry.as_array_mut() {
                    arr.push(argon_group);
                    modified = true;
                }
            }
        }
    }

    modified
}

#[derive(Clone, Debug)]
pub(crate) struct AgyAccountWarmupTarget {
    pub id: String,
    pub name: String,
    pub quota_cache: Value,
}

impl Manager {
    pub(crate) fn load(app_dir: PathBuf, home: PathBuf) -> Self {
        let file = app_dir.join("webclx-agy-accounts.json");
        crate::private_file::tighten_if_existing_regular(
            &home.join(".gemini/antigravity-cli/antigravity-oauth-token"),
        );
        let accounts = crate::private_file::read_json_tightened(&file).unwrap_or_default();
        Self {
            file,
            home,
            accounts: Arc::new(RwLock::new(accounts)),
            tasks: Arc::new(RwLock::new(AgyTaskState::default())),
            workflow_scheduler: Arc::new(OnceLock::new()),
        }
    }
    pub(crate) fn set_workflow_scheduler(
        &self,
        scheduler: crate::workflow_scheduler::WorkflowScheduler,
    ) {
        let _ = self.workflow_scheduler.set(scheduler);
    }
    pub(crate) fn has_enabled_account(&self, id: &str) -> bool {
        let accounts = self.read_accounts();
        accounts
            .iter()
            .any(|acc| acc.id == id && !acc.disabled && !acc.token.is_null())
    }
    pub(crate) fn enabled_account_snapshots(
        &self,
        ids: Option<&[String]>,
    ) -> Vec<AgyAccountWarmupTarget> {
        let accounts = self.read_accounts();
        let enabled: Vec<&Account> = accounts
            .iter()
            .filter(|acc| !acc.disabled && !acc.token.is_null())
            .collect();
        let to_target = |acc: &Account| AgyAccountWarmupTarget {
            id: acc.id.clone(),
            name: if !acc.name.trim().is_empty() {
                acc.name.trim().to_string()
            } else if !acc.email.trim().is_empty() {
                acc.email.trim().to_string()
            } else {
                acc.id.clone()
            },
            quota_cache: acc.quota_cache.clone(),
        };
        if let Some(requested_ids) = ids.filter(|slice| !slice.is_empty()) {
            let mut seen = HashSet::new();
            let mut ordered = Vec::new();
            for req_id in requested_ids {
                let trimmed = req_id.trim();
                if trimmed.is_empty() || !seen.insert(trimmed.to_string()) {
                    continue;
                }
                if let Some(acc) = enabled.iter().find(|acc| acc.id == trimmed) {
                    ordered.push(to_target(acc));
                }
            }
            ordered
        } else {
            enabled.into_iter().map(to_target).collect()
        }
    }
    fn read_accounts(&self) -> std::sync::RwLockReadGuard<'_, Vec<Account>> {
        crate::lock_or_recover!(self.accounts.read())
    }
    fn write_accounts(&self) -> std::sync::RwLockWriteGuard<'_, Vec<Account>> {
        crate::lock_or_recover!(self.accounts.write())
    }
    fn persist(&self, a: &[Account]) -> Result<(), String> {
        crate::private_file::write_json_atomic(&self.file, a).map_err(|e| e.to_string())
    }
    pub(crate) fn manages_home(&self, home: &Path) -> bool {
        self.home == home
    }

    pub(crate) fn list(&self) -> Vec<Value> {
        let token_path = self
            .home
            .join(".gemini/antigravity-cli/antigravity-oauth-token");
        if token_path.exists() {
            self.detect_current();
        }
        self.read_accounts()
            .iter()
            .map(|a| {
                let mut quota_cache = a.quota_cache.clone();
                if let Some(qc_obj) = quota_cache.as_object_mut() {
                    if qc_obj.get("ok").and_then(Value::as_bool) != Some(false) {
                        let models = qc_obj.get("models").cloned().unwrap_or(Value::Null);
                        let mut qs = qc_obj.get("quotaSummary").cloned().unwrap_or(Value::Null);
                        if synthesize_gemini_quota_summary(&mut qs, &models) {
                            qc_obj.insert("quotaSummary".to_string(), qs);
                        }
                    }
                }
                json!({
                    "id": a.id,
                    "name": a.name,
                    "email": a.email,
                    "current": a.current,
                    "valid": !a.token.is_null(),
                    "saved_at": a.saved_at,
                    "disabled": a.disabled,
                    "note": a.note,
                    "switch_count": a.switch_count,
                    "last_switch_at": a.last_switch_at,
                    "switch_history": auth_core::effective_switch_history(&a.switch_history, a.last_switch_at),
                    "quota_cache": quota_cache,
                    "quota_cached_at": a.quota_cached_at,
                })
            })
            .collect()
    }
    pub(crate) fn detect_current(&self) -> Value {
        let token_path = self
            .home
            .join(".gemini/antigravity-cli/antigravity-oauth-token");
        let token_val: Option<Value> = fs::read(&token_path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok());

        let mut a = self.write_accounts();
        if let Some(disk_accounts) = fs::read(&self.file)
            .ok()
            .and_then(|b| serde_json::from_slice::<Vec<Account>>(&b).ok())
        {
            *a = disk_accounts;
        }

        let Some(token_json) = token_val else {
            for y in a.iter_mut() {
                y.current = false;
            }
            let _ = self.persist(&a);
            return json!({ "ok": true, "matched": false, "logged_in": false });
        };

        let Ok((idx, imported)) = upsert_token_into_accounts(&mut a, &token_json, None, true)
        else {
            for y in a.iter_mut() {
                y.current = false;
            }
            let _ = self.persist(&a);
            return json!({ "ok": true, "matched": false, "logged_in": false });
        };
        let _ = self.persist(&a);

        let matched = &a[idx];
        json!({
            "ok": true,
            "matched": true,
            "imported": imported,
            "logged_in": true,
            "id": matched.id,
            "name": matched.name,
            "email": matched.email,
        })
    }
    pub(crate) fn import_current(&self) -> Result<Value, String> {
        let res = self.detect_current();
        if res.get("logged_in").and_then(Value::as_bool) != Some(true) {
            return Err("未检测到本机 AGY 登录凭据，请先在原生客户端登录".into());
        }
        Ok(res)
    }
    pub(crate) fn save_preset(&self, body: &Value) -> Result<Value, String> {
        let custom_name = body.get("name").and_then(Value::as_str);
        let token = body.get("token").unwrap_or(body);
        let mut a = self.write_accounts();
        let (idx, imported) = upsert_token_into_accounts(&mut a, token, custom_name, false)?;
        a[idx].saved_at = now();
        self.persist(&a)?;
        let saved = &a[idx];
        Ok(json!({
            "ok": true,
            "imported": imported,
            "id": saved.id,
            "name": saved.name,
            "email": saved.email,
        }))
    }
    pub(crate) fn import_snapshots(&self) -> (usize, usize) {
        let root = self.home.join(".gemini/account_backups");
        let mut a = self.write_accounts();
        let (mut i, mut s) = (0, 0);
        let Ok(es) = fs::read_dir(root) else {
            return (0, 0);
        };
        for e in es.flatten() {
            let d = e.path();
            if !d.is_dir() || e.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let Ok(tb) = fs::read(d.join("data/agy_oauth_token")) else {
                s += 1;
                continue;
            };
            let Ok(t) = serde_json::from_slice::<Value>(&tb) else {
                s += 1;
                continue;
            };
            let set = fs::read(d.join("data/agy_settings"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or(Value::Null);
            let m = fs::read(d.join("manifest.json"))
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .unwrap_or(Value::Null);
            let n = m
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("agy 账号")
                .to_string();
            let email = m
                .get("identity")
                .and_then(Value::as_str)
                .unwrap_or("")
                .split(' ')
                .next()
                .unwrap_or("")
                .to_string();
            let id = format!("agy-{}", m.get("fingerprint").and_then(Value::as_str).unwrap_or(&n));
            if a.iter().any(|x| x.id == id) {
                continue;
            }
            a.push(Account {
                switch_count: 0,
                switch_history: Vec::new(),
                id,
                name: n,
                email,
                token: t,
                settings: set,
                current: false,
                disabled: false,
        note: None,
                saved_at: now(),
                last_switch_at: None,
                quota_cache: Value::Null,
                quota_cached_at: 0,
            });
            i += 1
        }
        let _ = self.persist(&a);
        (i, s)
    }
    pub(crate) async fn refresh_account_token(&self, id: &str) -> Result<String, String> {
        self.refresh_account_token_with_endpoint(id, AGY_TOKEN_ENDPOINT)
            .await
    }
    async fn refresh_account_token_with_endpoint(
        &self,
        id: &str,
        token_endpoint: &str,
    ) -> Result<String, String> {
        self.refresh_account_token_with_endpoint_and_timeout(
            id,
            token_endpoint,
            std::time::Duration::from_secs(AGY_HTTP_TIMEOUT_SECS),
        )
        .await
    }
    async fn refresh_account_token_with_endpoint_and_timeout(
        &self,
        id: &str,
        token_endpoint: &str,
        timeout: std::time::Duration,
    ) -> Result<String, String> {
        let (refresh_token, client_id, client_secret) = {
            let a = self.read_accounts();
            let Some(account) = a.iter().find(|x| x.id == id) else {
                return Err("找不到 AGY 账号".into());
            };
            let (_, refresh) = oauth_material(&account.token);
            let Some(refresh) = refresh else {
                return Err("账号缺少 OAuth refresh_token".into());
            };
            let (client_id, client_secret) =
                agy_oauth_client_credentials_from_token(Some(&account.token))?;
            (refresh, client_id, client_secret)
        };
        let timeout_secs = timeout.as_secs().max(1);
        let mut client_builder = Client::builder().timeout(timeout);
        if token_endpoint.starts_with("http://127.0.0.1")
            || token_endpoint.starts_with("http://localhost")
        {
            client_builder = client_builder.no_proxy();
        }
        let c = client_builder.build().unwrap_or_else(|_| Client::new());
        let mut last_err = None;
        let mut resp_opt = None;
        for attempt in 0..3 {
            match c
                .post(token_endpoint)
                .form(&[
                    ("client_id", client_id.as_str()),
                    ("client_secret", client_secret.as_str()),
                    ("grant_type", "refresh_token"),
                    ("refresh_token", refresh_token.as_str()),
                ])
                .send()
                .await
            {
                Ok(resp) => {
                    resp_opt = Some(resp);
                    break;
                }
                Err(e) => {
                    let timed_out = auth_core::is_reqwest_timeout(&e);
                    last_err = Some(e);
                    if timed_out || attempt >= 2 {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(
                        250 * (attempt as u64 + 1),
                    ))
                    .await;
                }
            }
        }
        let resp = match resp_opt {
            Some(resp) => resp,
            None => {
                let e = last_err.expect("at least one attempt");
                return Err(auth_core::format_reqwest_error("OAuth 刷新请求", &e, timeout_secs));
            }
        };

        if !resp.status().is_success() {
            let status = resp.status();
            let body = resp.text().await.unwrap_or_default();
            return Err(format!("OAuth 刷新失败 ({status}): {body}"));
        }

        let body: Value = resp.json().await.map_err(|e| {
            auth_core::format_reqwest_error("读取 OAuth 刷新响应", &e, timeout_secs)
        })?;
        let access = body
            .get("access_token")
            .and_then(Value::as_str)
            .ok_or_else(|| "OAuth 刷新响应缺少 access_token".to_string())?;

        let mut accounts = self.write_accounts();
        let Some(account) = accounts.iter_mut().find(|x| x.id == id) else {
            return Err("找不到 AGY 账号".into());
        };
        store_access_token(account, access, &body);
        self.persist(&accounts)?;
        Ok(access.to_string())
    }
    pub(crate) async fn apply(&self, id: &str) -> Result<(), String> {
        self.apply_with_token_endpoint_and_seq(id, AGY_TOKEN_ENDPOINT, None, true)
            .await
    }
    async fn apply_for_activation(&self, id: &str) -> Result<(), String> {
        self.apply_with_token_endpoint_and_seq(id, AGY_TOKEN_ENDPOINT, None, false)
            .await
    }
    async fn apply_with_token_endpoint_and_seq(
        &self,
        id: &str,
        token_endpoint: &str,
        expected_seq: Option<u64>,
        record_switch: bool,
    ) -> Result<(), String> {
        let needs_refresh = {
            let a = self.read_accounts();
            let Some(account) = a.iter().find(|x| x.id == id) else {
                return Err("找不到 AGY 账号".into());
            };
            let (_, refresh) = oauth_material(&account.token);
            is_token_expired_or_expiring(&account.token)
                && refresh.as_deref().map(valid_refresh_token).unwrap_or(false)
        };

        if needs_refresh {
            if let Err(err) = self
                .refresh_account_token_with_endpoint(id, token_endpoint)
                .await
            {
                // needs_refresh means the access token is expired or expiring, so a
                // leftover access_token cannot rescue this switch. Fail loudly
                // instead of writing a stale credential into the live token file.
                return Err(format!("AGY 账号 token 已过期且自动刷新失败: {err}"));
            }
        }

        let mut a = self.write_accounts();
        if let Some(seq) = expected_seq {
            let tasks = crate::lock_or_recover!(self.tasks.read());
            if tasks.apply_seq != seq {
                return Ok(());
            }
        }
        let Some(x) = a.iter().find(|x| x.id == id).cloned() else {
            return Err("找不到 AGY 账号".into());
        };
        let token_bytes = serde_json::to_vec_pretty(&x.token).map_err(|e| e.to_string())?;
        write_live_oauth_token(&self.home, &token_bytes)?;
        // Settings (including trusted workspaces) belong to the user, not the account.
        let switched_at = now_ms();
        for y in a.iter_mut() {
            y.current = y.id == id;
            if y.current && record_switch {
                y.switch_count = y.switch_count.saturating_add(1);
                let previous = y.last_switch_at;
                auth_core::push_switch_event(&mut y.switch_history, previous, switched_at);
                y.last_switch_at = Some(switched_at);
            }
        }
        self.persist(&a)
    }
    pub(crate) async fn apply_detached(&self, id: String) -> Result<(), String> {
        self.apply_detached_with_token_endpoint(id, None).await
    }
    async fn apply_detached_with_token_endpoint(
        &self,
        id: String,
        token_endpoint: Option<String>,
    ) -> Result<(), String> {
        let account_name = {
            let a = self.read_accounts();
            a.iter()
                .find(|x| x.id == id)
                .map(|x| x.name.clone())
                .unwrap_or_else(|| id.clone())
        };
        let my_seq = {
            let mut tasks = crate::lock_or_recover!(self.tasks.write());
            tasks.apply_seq = tasks.apply_seq.saturating_add(1);
            tasks.applying_id = Some(id.clone());
            tasks.apply_seq
        };
        let manager = self.clone();
        let handle = tokio::spawn(async move {
            let endpoint = token_endpoint.as_deref().unwrap_or(AGY_TOKEN_ENDPOINT);
            let res = manager
                .apply_with_token_endpoint_and_seq(&id, endpoint, Some(my_seq), true)
                .await;
            let mut tasks = crate::lock_or_recover!(manager.tasks.write());
            if tasks.apply_seq == my_seq {
                tasks.applying_id = None;
                tasks.last_apply = Some(AgyApplyResult {
                    id,
                    name: account_name,
                    ok: res.is_ok(),
                    error: res.as_ref().err().cloned(),
                    finished_at_ms: now_ms(),
                });
            }
            res
        });
        handle
            .await
            .map_err(|err| format!("后台切换任务异常退出: {err}"))?
    }
    pub(crate) fn delete(&self, id: &str) -> Result<(), String> {
        {
            let mut a = self.write_accounts();
            let len_before = a.len();
            a.retain(|x| x.id != id);
            if a.len() == len_before {
                return Err("找不到 AGY 账号".into());
            }
            self.persist(&a)?;
        }
        if let Some(scheduler) = self.workflow_scheduler.get() {
            scheduler.remove_agy_weekly_activation(id);
        }
        Ok(())
    }
    pub(crate) fn set_disabled(&self, id: &str, disabled: Option<bool>) -> Result<Value, String> {
        let next = {
            let mut a = self.write_accounts();
            let Some(acc) = a.iter_mut().find(|x| x.id == id) else {
                return Err("找不到 AGY 账号".into());
            };
            let next = disabled.unwrap_or(!acc.disabled);
            acc.disabled = next;
            self.persist(&a)?;
            next
        };
        if !next {
            crate::terminal::clear_account_quarantine(id);
        } else if let Some(scheduler) = self.workflow_scheduler.get() {
            scheduler.sync_agy_weekly_activation(id, "", None, false);
        }
        Ok(json!({"ok": true, "id": id, "disabled": next}))
    }
    pub(crate) fn set_note(&self, id: &str, note: Option<String>) -> Result<Value, String> {
        let mut a = self.write_accounts();
        let Some(acc) = a.iter_mut().find(|x| x.id == id) else {
            return Err("找不到 AGY 账号".into());
        };
        let next = auth_core::sanitize_optional_text(note);
        acc.note = next.clone();
        self.persist(&a)?;
        Ok(json!({"ok": true, "id": id, "note": next}))
    }
    pub(crate) fn test_structure(&self, id: &str) -> Result<Value, String> {
        let a = self.read_accounts();
        let Some(acc) = a.iter().find(|x| x.id == id) else {
            return Err("找不到 AGY 账号".into());
        };
        let (access, refresh) = oauth_material(&acc.token);
        if refresh.is_none() && access.is_none() {
            return Err("账号缺少有效 token 或 refresh_token".into());
        }
        Ok(json!({"ok": true, "id": acc.id, "email": acc.email}))
    }
    pub(crate) fn cached_quota(&self, id: &str) -> Value {
        self.read_accounts()
            .iter()
            .find(|account| account.id == id)
            .map(|account| {
                if account.quota_cache.get("ok").and_then(Value::as_bool) == Some(false) {
                    return json!({
                        "ok": false,
                        "cached": true,
                        "updatedAt": account.quota_cached_at,
                        "error": account
                            .quota_cache
                            .get("error")
                            .cloned()
                            .unwrap_or_else(|| json!("配额查询失败")),
                    });
                }
                let models = account
                    .quota_cache
                    .get("models")
                    .cloned()
                    .unwrap_or(Value::Null);
                let mut quota_summary = account
                    .quota_cache
                    .get("quotaSummary")
                    .cloned()
                    .unwrap_or(Value::Null);
                synthesize_gemini_quota_summary(&mut quota_summary, &models);
                json!({
                    "ok": true,
                    "cached": true,
                    "updatedAt": account.quota_cached_at,
                    "models": models,
                    "quotaSummary": quota_summary,
                })
            })
            .unwrap_or(json!({"ok": false, "error": "找不到 AGY 账号"}))
    }
    pub(crate) fn import_refresh_accounts(&self, body: &Value) -> Result<Value, String> {
        let items = collect_import_items(body)?;
        self.import_refresh_items(&items, &HashMap::new())
    }
    pub(crate) async fn import_refresh_accounts_async(&self, body: &Value) -> Result<Value, String> {
        self.import_refresh_accounts_with_endpoints(body, AGY_TOKEN_ENDPOINT, AGY_USERINFO_ENDPOINT)
            .await
    }
    async fn import_refresh_accounts_with_endpoints(
        &self,
        body: &Value,
        token_endpoint: &str,
        userinfo_endpoint: &str,
    ) -> Result<Value, String> {
        let mut items = collect_import_items(body)?;
        if items.is_empty() {
            return Err("没有可导入的账号".into());
        }
        let mut resolve_errors = HashMap::new();
        for (index, item) in items.iter_mut().enumerate() {
            if !item.is_object() {
                continue;
            }
            let has_explicit_email = non_empty_str(item, &["email", "id_token_email"]).is_some()
                || !extract_token_email(item).is_empty();
            if has_explicit_email {
                continue;
            }
            let Some(refresh) = non_empty_str(item, &["refresh_token", "refreshToken"])
                .or_else(|| oauth_material(item).1)
            else {
                continue;
            };
            if !valid_refresh_token(&refresh) {
                continue;
            }
            let existing_email = {
                let accounts = self.read_accounts();
                accounts.iter().find_map(|account| {
                    if oauth_material(&account.token).1.as_deref() == Some(refresh.as_str()) {
                        normalize_email(&account.email).ok()
                    } else {
                        None
                    }
                })
            };
            if let Some(email) = existing_email {
                if let Some(map) = item.as_object_mut() {
                    map.insert("email".to_string(), Value::String(email));
                }
                continue;
            }
            match resolve_email_from_refresh_token(
                &refresh,
                Some(&*item),
                token_endpoint,
                userinfo_endpoint,
            )
            .await
            {
                Ok((email, rotated_refresh)) => {
                    if let Some(map) = item.as_object_mut() {
                        map.insert("email".to_string(), Value::String(email));
                        if let Some(rot) = rotated_refresh {
                            if valid_refresh_token(&rot) {
                                map.insert("refresh_token".to_string(), Value::String(rot));
                            }
                        }
                    }
                }
                Err(err) => {
                    resolve_errors.insert(
                        index,
                        format!("缺少 email，且通过 OAuth 解析邮箱失败: {err}"),
                    );
                }
            }
        }
        self.import_refresh_items(&items, &resolve_errors)
    }
    fn import_refresh_items(
        &self,
        items: &[Value],
        resolve_errors: &HashMap<usize, String>,
    ) -> Result<Value, String> {
        if items.is_empty() {
            return Err("没有可导入的账号".into());
        }
        let mut accounts = self.write_accounts();
        let mut imported = 0usize;
        let mut updated = 0usize;
        let mut skipped = 0usize;
        let mut errors = Vec::new();
        let mut seen = HashSet::new();
        for (index, item) in items.iter().enumerate() {
            let label = format!("第 {} 条", index + 1);
            if !item.is_object() {
                skipped += 1;
                errors.push(format!("{label}不是对象"));
                continue;
            }
            let note = auth_core::sanitize_optional_text(non_empty_str(
                item,
                &["note", "remark", "two_fa", "totp_secret"],
            ));
            let email_candidate = non_empty_str(item, &["email", "id_token_email"])
                .unwrap_or_else(|| extract_token_email(item));
            let email =
                match (!email_candidate.is_empty()).then(|| normalize_email(&email_candidate)) {
                    Some(Ok(email)) => email,
                    _ => {
                        skipped += 1;
                        if let Some(err) = resolve_errors.get(&index) {
                            errors.push(format!("{label}{err}"));
                        } else {
                            errors.push(format!("{label}缺少有效 email"));
                        }
                        continue;
                    }
                };
            let refresh = match non_empty_str(item, &["refresh_token", "refreshToken"])
                .or_else(|| oauth_material(item).1)
            {
                Some(token) if valid_refresh_token(&token) => token,
                Some(_) => {
                    skipped += 1;
                    errors.push(format!("{label}的 refresh_token 无效"));
                    continue;
                }
                None => {
                    skipped += 1;
                    errors.push(format!("{label}缺少 refresh_token"));
                    continue;
                }
            };
            let key = email.to_ascii_lowercase();
            if !seen.insert(key) {
                if let Some(found) = find_import_target(&accounts, &email, &refresh) {
                    write_refresh_token(&mut accounts[found], &refresh);
                    accounts[found].email = email;
                    if let Some(next_note) = note.clone() {
                        accounts[found].note = Some(next_note);
                    }
                    accounts[found].saved_at = now();
                }
                continue;
            }
            if let Some(found) = find_import_target(&accounts, &email, &refresh) {
                write_refresh_token(&mut accounts[found], &refresh);
                accounts[found].email = email.clone();
                if accounts[found].name.trim().is_empty() {
                    accounts[found].name = default_account_name(&email);
                }
                if let Some(next_note) = note.clone() {
                    accounts[found].note = Some(next_note);
                }
                accounts[found].saved_at = now();
                updated += 1;
            } else {
                let mut account = Account {
                    switch_count: 0,
                    switch_history: Vec::new(),
                    id: fresh_account_id(&accounts, &email),
                    name: default_account_name(&email),
                    email: email.clone(),
                    token: Value::Null,
                    settings: Value::Null,
                    current: false,
                    disabled: false,
                    note: note.clone(),
                    saved_at: now(),
                    last_switch_at: None,
                    quota_cache: Value::Null,
                    quota_cached_at: 0,
                };
                write_refresh_token(&mut account, &refresh);
                accounts.push(account);
                imported += 1;
            }
        }
        if imported == 0 && updated == 0 {
            return Err(if errors.is_empty() {
                "没有可导入的账号".to_string()
            } else {
                errors.join("；")
            });
        }
        self.persist(&accounts)?;
        Ok(json!({
            "ok": true,
            "imported": imported,
            "updated": updated,
            "skipped": skipped,
            "errors": errors,
        }))
    }
    /// 导出 Antigravity Manager 使用的账号数组，每项只有 email 和 refresh_token。
    /// 响应放在 accounts 里；下载文件和剪贴板只写这个数组，不包含 access token。
    pub(crate) fn export_refresh_accounts(&self, body: &Value) -> Result<Value, String> {
        let ids = export_id_filter(body);
        let accounts = self.read_accounts();
        let mut exported = Vec::new();
        let mut skipped = 0usize;
        for account in accounts.iter() {
            if let Some(ids) = &ids {
                if !ids.contains(&account.id) {
                    continue;
                }
            }
            let Some(refresh) = oauth_material(&account.token).1 else {
                skipped += 1;
                continue;
            };
            if !valid_refresh_token(&refresh) || normalize_email(account.email.trim()).is_err() {
                skipped += 1;
                continue;
            }
            exported.push(json!({
                "email": account.email.trim(),
                "refresh_token": refresh,
            }));
        }
        if exported.is_empty() {
            return Err("没有可导出的账号".into());
        }
        Ok(json!({
            "ok": true,
            "accounts": exported,
            "skipped": skipped,
        }))
    }
    /// 写入一次 Antigravity OAuth 登录结果：
    /// - target 有值：重新登录该账号；若它是当前生效账号，同步刷新 live token 文件。
    /// - target 无值：新登录，按 email upsert（同邮箱更新，否则新建）。
    pub(crate) async fn save_oauth_login(
        &self,
        target: Option<&str>,
        email: &str,
        tokens: &AgyOAuthTokens,
    ) -> Result<Value, String> {
        let (summary, live_snapshot) = {
            let mut accounts = self.write_accounts();
            let (index, is_current, refresh_kept, created) =
                apply_oauth_login(&mut accounts, target, email, tokens, now())?;
            let account = &accounts[index];
            let summary = json!({
                "ok": true,
                "relogin": target.is_some(),
                "created": created,
                "id": account.id,
                "name": account.name,
                "email": account.email,
                "current": account.current,
                "refresh_kept": refresh_kept,
            });
            let live_snapshot = if is_current {
                Some(account.token.clone())
            } else {
                None
            };
            self.persist(&accounts)?;
            (summary, live_snapshot)
        };
        if let Some(token) = live_snapshot {
            let token_bytes = serde_json::to_vec_pretty(&token).map_err(|e| e.to_string())?;
            write_live_oauth_token(&self.home, &token_bytes)?;
        }
        if let Some(account_id) = summary["id"].as_str() {
            crate::terminal::clear_account_quarantine(account_id);
        }
        Ok(summary)
    }
    pub(crate) fn require_account(&self, id: &str) -> Result<(), String> {
        if self.read_accounts().iter().any(|a| a.id == id) {
            Ok(())
        } else {
            Err("找不到 AGY 账号".into())
        }
    }
    /// 读取 AGY CLI 选项：
    /// - dangerous：permissions.allow 是否包含 "*"（危险也不问，真正 full pass）；
    ///   同时检查 toolPermission 是否为 always-proceed，这是 AGY 1.3+ 的实际
    ///   全通执行策略。两者都要满足，否则只配 allow 规则但命令仍走 request-review。
    /// - autoEdits：executionMode 是否为 accept-edits（自动批准文件编辑）。
    /// 注意 AGY 的文件编辑确认由执行模式控制，与 allow 规则是两层。
    pub(crate) fn options(&self) -> Value {
        json!({
            "dangerous": self.read_settings_full_pass(),
            "autoEdits": self.read_execution_mode() == Some("accept-edits"),
        })
    }
    /// 写入 AGY CLI 选项：
    /// - dangerous：只增删 permissions.allow 里的 "*" 这一条（开启时同时把 deny/ask
    ///   里的 "*" 移除以保证 full pass）。用户手工维护的其余 allow 条目一律保留。
    /// - autoEdits：把 executionMode 设为 accept-edits；关闭时仅在该键当前值就是
    ///   accept-edits 时移除（用户手设的 plan 等其他模式不被覆盖）。
    pub(crate) fn set_options(&self, dangerous: bool, auto_edits: bool) -> Result<Value, String> {
        self.write_settings_full_pass(dangerous)?;
        self.write_execution_mode(auto_edits)?;
        Ok(json!({
            "ok": true,
            "dangerous": dangerous,
            "autoEdits": auto_edits,
        }))
    }
    fn settings_file(&self) -> PathBuf {
        self.home
            .join(".gemini/antigravity-cli")
            .join("settings.json")
    }
    fn read_settings_full_pass(&self) -> bool {
        let Ok(content) = fs::read_to_string(self.settings_file()) else {
            return false;
        };
        let Ok(value) = serde_json::from_str::<Value>(&content) else {
            return false;
        };
        value
            .get("permissions")
            .and_then(|permissions| permissions.get("allow"))
            .and_then(Value::as_array)
            .map(|allow| allow.iter().any(|item| item.as_str() == Some("*")))
            .unwrap_or(false)
            && value.get("toolPermission").and_then(Value::as_str) == Some("always-proceed")
    }

    /// AGY 1.3+ 的 always-proceed 是命令免提示的实际开关；
    /// 即使 allow 里有 "*"，如果 toolPermission 还是 request-review，仍会询问。
    fn ensure_tool_permission_always_proceed(&self, value: &mut Value) -> Result<(), String> {
        let object = value
            .as_object_mut()
            .ok_or("AGY settings.json 顶层不是对象")?;
        object.insert("toolPermission".to_string(), json!("always-proceed"));
        Ok(())
    }
    fn write_settings_full_pass(&self, dangerous: bool) -> Result<(), String> {
        let path = self.settings_file();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut value: Value = fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_else(|| json!({}));
        if !value.is_object() {
            value = json!({});
        }
        let object = value
            .as_object_mut()
            .ok_or("AGY settings.json 顶层不是对象")?;
        if !object
            .get("permissions")
            .map(Value::is_object)
            .unwrap_or(false)
        {
            object.insert("permissions".to_string(), json!({}));
        }
        let permissions = object
            .get_mut("permissions")
            .and_then(Value::as_object_mut)
            .ok_or("AGY settings.json 的 permissions 字段不是对象")?;
        for key in ["allow", "deny", "ask"] {
            if !permissions.get(key).map(Value::is_array).unwrap_or(false) {
                continue;
            }
            let items = permissions
                .get_mut(key)
                .and_then(Value::as_array_mut)
                .unwrap();
            items.retain(|item| item.as_str() != Some("*"));
        }
        if dangerous {
            let allow = permissions.entry("allow").or_insert_with(|| json!([]));
            if let Some(items) = allow.as_array_mut() {
                items.push(json!("*"));
            }
            self.ensure_tool_permission_always_proceed(&mut value)?;
        } else if let Some(object) = value.as_object_mut() {
            object.remove("toolPermission");
        }
        let content = serde_json::to_string_pretty(&value).map_err(|error| error.to_string())?;
        fs::write(&path, content).map_err(|error| error.to_string())
    }
    fn read_execution_mode(&self) -> Option<&'static str> {
        let Ok(content) = fs::read_to_string(self.settings_file()) else {
            return None;
        };
        let Ok(value) = serde_json::from_str::<Value>(&content) else {
            return None;
        };
        match value.get("executionMode").and_then(Value::as_str) {
            Some("accept-edits") => Some("accept-edits"),
            Some("default") => Some("default"),
            Some("plan") => Some("plan"),
            _ => None,
        }
    }
    fn write_execution_mode(&self, auto_edits: bool) -> Result<(), String> {
        let path = self.settings_file();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let mut value: Value = fs::read_to_string(&path)
            .ok()
            .and_then(|content| serde_json::from_str(&content).ok())
            .unwrap_or_else(|| json!({}));
        if !value.is_object() {
            value = json!({});
        }
        let object = value
            .as_object_mut()
            .ok_or("AGY settings.json 顶层不是对象")?;
        let current = object.get("executionMode").and_then(Value::as_str);
        if auto_edits {
            object.insert("executionMode".to_string(), json!("accept-edits"));
        } else if current == Some("accept-edits") {
            object.remove("executionMode");
        }
        let content = serde_json::to_string_pretty(&value).map_err(|error| error.to_string())?;
        fs::write(&path, content).map_err(|error| error.to_string())
    }
    fn record_quota_error(&self, id: &str, error: Value) -> Value {
        let ts = now();
        let res = json!({
            "ok": false,
            "updatedAt": ts,
            "error": error,
        });
        {
            let mut accounts = self.write_accounts();
            if let Some(account) = accounts.iter_mut().find(|account| account.id == id) {
                account.quota_cache = res.clone();
                account.quota_cached_at = ts;
                let _ = self.persist(&accounts);
            }
        }
        res
    }

    pub(crate) async fn quota(&self, id: &str) -> Value {
        self.quota_with_code_assist_base(id, AGY_CODE_ASSIST_BASE_URL)
            .await
    }

    pub(crate) async fn quota_with_code_assist_base(&self, id: &str, base_url: &str) -> Value {
        let (mut token, refresh_token) = {
            let a = self.read_accounts();
            let Some(account) = a.iter().find(|x| x.id == id) else {
                return json!({"ok":false,"error":"找不到 AGY 账号"});
            };
            let (access, refresh) = oauth_material(&account.token);
            if access.is_none() && refresh.is_none() {
                return self.record_quota_error(id, json!("账号缺少 OAuth refresh_token"));
            }
            (access.unwrap_or_default(), refresh)
        };
        if let Some(refresh_token) = refresh_token {
            if valid_refresh_token(&refresh_token) {
                match self.refresh_account_token(id).await {
                    Ok(access) => token = access,
                    Err(err) => return self.record_quota_error(id, json!(err)),
                }
            }
        }
        let base = base_url.trim_end_matches('/');
        let mut client_builder =
            Client::builder().timeout(std::time::Duration::from_secs(AGY_HTTP_TIMEOUT_SECS));
        if base.starts_with("http://127.0.0.1") || base.starts_with("http://localhost") {
            client_builder = client_builder.no_proxy();
        }
        let c = client_builder.build().unwrap_or_else(|_| Client::new());
        if token.is_empty() {
            return self.record_quota_error(id, json!("账号缺少 OAuth access_token"));
        }
        let load_payload = json!({"metadata":{"ideName":"antigravity","ideType":"ANTIGRAVITY","ideVersion":"1.5.10","pluginVersion":"1.5.10","platform":"LINUX_AMD64","updateChannel":"stable","pluginType":"GEMINI"},"mode":"FULL_ELIGIBILITY_CHECK"});
        let resp = match send_agy_post_with_retry(
            &c,
            &format!("{base}/v1internal:loadCodeAssist"),
            &token,
            AGY_CLI_USER_AGENT,
            &load_payload,
        )
        .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return self.record_quota_error(
                    id,
                    json!(auth_core::format_reqwest_error("请求 loadCodeAssist", &err, AGY_HTTP_TIMEOUT_SECS)),
                );
            }
        };
        let load_status = resp.status();
        let load: Value = match resp.json().await {
            Ok(val) => val,
            Err(err) => {
                return self.record_quota_error(
                    id,
                    json!(auth_core::format_reqwest_error("读取 loadCodeAssist 响应", &err, AGY_HTTP_TIMEOUT_SECS)),
                );
            }
        };
        if !load_status.is_success() || load.get("error").is_some() {
            let error = load.get("error").cloned().unwrap_or_else(|| load.clone());
            return self.record_quota_error(id, error);
        }
        let project = load
            .get("cloudaicompanionProject")
            .or_else(|| load.get("project"))
            .cloned()
            .unwrap_or(Value::Null);
        let project_id = project.as_str().map(str::to_string).or_else(|| {
            project
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_string)
        });
        let models_payload = if project.is_null() {
            json!({})
        } else {
            json!({"project":project})
        };
        let resp = match send_agy_post_with_retry(
            &c,
            &format!("{base}/v1internal:fetchAvailableModels"),
            &token,
            AGY_CLI_USER_AGENT,
            &models_payload,
        )
        .await
        {
            Ok(resp) => resp,
            Err(err) => {
                return self.record_quota_error(
                    id,
                    json!(auth_core::format_reqwest_error("请求 fetchAvailableModels", &err, AGY_HTTP_TIMEOUT_SECS)),
                );
            }
        };
        let models_status = resp.status();
        let body: Value = match resp.json().await {
            Ok(val) => val,
            Err(err) => {
                return self.record_quota_error(
                    id,
                    json!(auth_core::format_reqwest_error("读取 fetchAvailableModels 响应", &err, AGY_HTTP_TIMEOUT_SECS)),
                );
            }
        };
        if !models_status.is_success() || body.get("error").is_some() {
            let error = body.get("error").cloned().unwrap_or_else(|| body.clone());
            return self.record_quota_error(id, error);
        }
        let payload = match project_id.as_deref() {
            Some(project) => json!({"project": project}),
            None => json!({}),
        };
        let summary_response = send_agy_post_with_retry(
            &c,
            &format!("{base}/v1internal:retrieveUserQuotaSummary"),
            &token,
            AGY_CLI_USER_AGENT,
            &payload,
        )
        .await;
        let summary_resp = match summary_response {
            Ok(resp) => resp,
            Err(err) => {
                return self.record_quota_error(
                    id,
                    json!(auth_core::format_reqwest_error("请求 retrieveUserQuotaSummary", &err, AGY_HTTP_TIMEOUT_SECS)),
                );
            }
        };
        let summary_status = summary_resp.status();
        let mut quota_summary: Value = match summary_resp.json().await {
            Ok(val) => val,
            Err(err) => {
                if !summary_status.is_success() {
                    return self.record_quota_error(
                        id,
                        json!({
                            "code": summary_status.as_u16(),
                            "message": format!("retrieveUserQuotaSummary 返回 HTTP {}", summary_status),
                        }),
                    );
                }
                return self.record_quota_error(
                    id,
                    json!(auth_core::format_reqwest_error("读取 retrieveUserQuotaSummary 响应", &err, AGY_HTTP_TIMEOUT_SECS)),
                );
            }
        };
        if !summary_status.is_success() || quota_summary.get("error").is_some() {
            let error = quota_summary
                .get("error")
                .cloned()
                .filter(|v| !v.is_null())
                .unwrap_or_else(|| {
                    json!({
                        "code": summary_status.as_u16(),
                        "message": format!("retrieveUserQuotaSummary 返回 HTTP {}", summary_status),
                    })
                });
            return self.record_quota_error(id, error);
        }
        if let Some(ineligible_error) = extract_load_ineligible_error(&load) {
            return self.record_quota_error(id, ineligible_error);
        }
        let models_val = body.get("models").cloned().unwrap_or(body);
        synthesize_gemini_quota_summary(&mut quota_summary, &models_val);
        let mut result = json!({
            "ok":true,
            "updatedAt":now(),
            "models":models_val,
            "quotaSummary":quota_summary,
            "plan":load.get("planInfo").cloned()
        });
        let mut sync_target: Option<(String, bool)> = None;
        {
            let mut accounts = self.write_accounts();
            if let Some(account) = accounts.iter_mut().find(|account| account.id == id) {
                account.quota_cache = json!({
                    "ok": true,
                    "updatedAt": result.get("updatedAt").cloned().unwrap_or(Value::Null),
                    "models": result.get("models").cloned().unwrap_or(Value::Null),
                    "quotaSummary": result.get("quotaSummary").cloned().unwrap_or(Value::Null),
                });
                account.quota_cached_at = result
                    .get("updatedAt")
                    .and_then(Value::as_i64)
                    .unwrap_or_else(now);
                let label = if !account.name.trim().is_empty() {
                    account.name.trim().to_string()
                } else if !account.email.trim().is_empty() {
                    account.email.trim().to_string()
                } else {
                    account.id.clone()
                };
                let enabled = !account.disabled && !account.token.is_null();
                if let Err(error) = self.persist(&accounts) {
                    return json!({
                        "ok": false,
                        "error": format!("保存配额缓存失败: {}", error),
                    });
                }
                sync_target = Some((label, enabled));
            }
        }
        crate::terminal::on_agy_quota_updated(id, &result);
        if let (Some((account_label, account_enabled)), Some(scheduler)) =
            (sync_target, self.workflow_scheduler.get())
        {
            let weekly_reset_ms = extract_weekly_reset_time_millis(
                &quota_summary,
                terminal_core::current_timestamp_millis(),
            );
            if let Some(sync_info) = scheduler.sync_agy_weekly_activation(
                id,
                &account_label,
                weekly_reset_ms,
                account_enabled,
            ) {
                result["weeklyActivation"] = serde_json::to_value(&sync_info).unwrap_or(Value::Null);
            }
        }
        result
    }

    pub(crate) async fn quota_detached(&self, id: &str) -> Value {
        self.quota_detached_with_base(id, AGY_CODE_ASSIST_BASE_URL)
            .await
    }

    pub(crate) async fn quota_detached_with_base(&self, id: &str, base_url: &str) -> Value {
        let mut rx = {
            let mut tasks = crate::lock_or_recover!(self.tasks.write());
            if let Some(tx) = tasks.inflight_quota.get(id) {
                tx.subscribe()
            } else {
                let (tx, rx) = tokio::sync::broadcast::channel(1);
                tasks.quoting_ids.insert(id.to_string());
                tasks.inflight_quota.insert(id.to_string(), tx.clone());
                let manager = self.clone();
                let id_owned = id.to_string();
                let base_owned = base_url.to_string();
                tokio::spawn(async move {
                    let res = manager
                        .quota_with_code_assist_base(&id_owned, &base_owned)
                        .await;
                    {
                        let mut tasks = crate::lock_or_recover!(manager.tasks.write());
                        if res.get("ok").and_then(Value::as_bool) == Some(true) {
                            tasks.quota_errors.remove(&id_owned);
                        } else {
                            tasks.quota_errors.insert(
                                id_owned.clone(),
                                AgyQuotaErrorRecord {
                                    message: format_agy_quota_error_message(&res),
                                    at_ms: now_ms(),
                                },
                            );
                        }
                        tasks.quoting_ids.remove(&id_owned);
                        tasks.inflight_quota.remove(&id_owned);
                    }
                    let _ = tx.send(res);
                });
                rx
            }
        };
        match rx.recv().await {
            Ok(val) => val,
            Err(_) => json!({"ok": false, "error": "后台额度查询任务已结束"}),
        }
    }

    pub(crate) fn start_quota_all(
        &self,
        ids: Option<Vec<String>>,
        base_url: Option<String>,
        pacing_ms: u64,
    ) -> Value {
        let mut tasks = crate::lock_or_recover!(self.tasks.write());
        if tasks.quota_all.running {
            return json!({
                "ok": true,
                "already_running": true,
                "task": tasks.quota_all.clone(),
            });
        }

        let accounts_snapshot = self.read_accounts().clone();
        let mut target_accounts: Vec<Account> = if let Some(requested_ids) = ids {
            let by_id: HashMap<String, Account> = accounts_snapshot
                .into_iter()
                .filter(|a| !a.disabled)
                .map(|a| (a.id.clone(), a))
                .collect();
            let mut seen = HashSet::new();
            let mut ordered = Vec::new();
            for req_id in requested_ids {
                if seen.insert(req_id.clone()) {
                    if let Some(acc) = by_id.get(&req_id) {
                        ordered.push(acc.clone());
                    }
                }
            }
            ordered
        } else {
            let mut enabled: Vec<Account> = accounts_snapshot
                .into_iter()
                .filter(|a| !a.disabled)
                .collect();
            enabled.sort_by_key(|a| {
                if is_paid_quota_cache(&a.quota_cache) {
                    0_u8
                } else {
                    1_u8
                }
            });
            enabled
        };

        let total = target_accounts.len();
        let started_at = now_ms();
        if total == 0 {
            tasks.quota_all = AgyQuotaAllTaskState {
                running: false,
                total: 0,
                completed: 0,
                succeeded: 0,
                failed: 0,
                skipped_in_flight: 0,
                current_id: None,
                current_name: None,
                errors: Vec::new(),
                weekly_activations: Vec::new(),
                started_at_ms: started_at,
                finished_at_ms: Some(started_at),
            };
            return json!({
                "ok": true,
                "started": false,
                "task": tasks.quota_all.clone(),
            });
        }

        tasks.quota_all = AgyQuotaAllTaskState {
            running: true,
            total,
            completed: 0,
            succeeded: 0,
            failed: 0,
            skipped_in_flight: 0,
            current_id: None,
            current_name: None,
            errors: Vec::new(),
            weekly_activations: Vec::new(),
            started_at_ms: started_at,
            finished_at_ms: None,
        };
        let initial_snapshot = tasks.quota_all.clone();
        drop(tasks);

        let manager = self.clone();
        let base = base_url.unwrap_or_else(|| AGY_CODE_ASSIST_BASE_URL.to_string());
        tokio::spawn(async move {
            let count = target_accounts.len();
            for (idx, acc) in target_accounts.drain(..).enumerate() {
                let already_quoting = {
                    let tasks = crate::lock_or_recover!(manager.tasks.read());
                    tasks.quoting_ids.contains(&acc.id)
                };
                if already_quoting {
                    let mut tasks = crate::lock_or_recover!(manager.tasks.write());
                    tasks.quota_all.skipped_in_flight += 1;
                    tasks.quota_all.completed += 1;
                    continue;
                }
                {
                    let mut tasks = crate::lock_or_recover!(manager.tasks.write());
                    tasks.quota_all.current_id = Some(acc.id.clone());
                    tasks.quota_all.current_name = Some(acc.name.clone());
                }
                let res = manager.quota_detached_with_base(&acc.id, &base).await;
                {
                    let mut tasks = crate::lock_or_recover!(manager.tasks.write());
                    tasks.quota_all.completed += 1;
                    if res.get("ok").and_then(Value::as_bool) == Some(true) {
                        tasks.quota_all.succeeded += 1;
                        if let Some(sync_val) = res.get("weeklyActivation").filter(|v| !v.is_null()) {
                            if let Ok(sync_info) = serde_json::from_value::<
                                crate::workflow_scheduler::AgyWeeklyActivationSyncResult,
                            >(sync_val.clone())
                            {
                                if sync_info.enabled {
                                    tasks.quota_all.weekly_activations.push(sync_info);
                                }
                            }
                        }
                    } else {
                        tasks.quota_all.failed += 1;
                        let msg = format_agy_quota_error_message(&res);
                        let label = if acc.name.is_empty() {
                            &acc.id
                        } else {
                            &acc.name
                        };
                        tasks.quota_all.errors.push(format!("{label}：{msg}"));
                    }
                }
                if idx + 1 < count && pacing_ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(pacing_ms)).await;
                }
            }
            let mut tasks = crate::lock_or_recover!(manager.tasks.write());
            tasks.quota_all.running = false;
            tasks.quota_all.current_id = None;
            tasks.quota_all.current_name = None;
            tasks.quota_all.finished_at_ms = Some(now_ms());
        });

        json!({
            "ok": true,
            "started": true,
            "task": initial_snapshot,
        })
    }

    pub(crate) fn start_activate_timers(
        &self,
        ids: Option<Vec<String>>,
        prompt: Option<String>,
        pacing_ms: u64,
    ) -> Value {
        let home = self.home.clone();
        self.start_activate_timers_with_runner(ids, prompt, pacing_ms, move |_acc, prompt| {
            let home = home.clone();
            async move {
                let agy_bin = resolve_agy_binary(&home);
                run_agy_single_prompt(&agy_bin, &prompt, AGY_ACTIVATE_PROMPT_TIMEOUT_SECS).await
            }
        })
    }

    fn start_activate_timers_with_runner<F, Fut>(
        &self,
        ids: Option<Vec<String>>,
        prompt: Option<String>,
        pacing_ms: u64,
        runner: F,
    ) -> Value
    where
        F: Fn(Account, String) -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = Result<String, String>> + Send,
    {
        {
            let tasks = crate::lock_or_recover!(self.tasks.read());
            if tasks.activate_timers.running {
                return json!({
                    "ok": true,
                    "already_running": true,
                    "task": tasks.activate_timers.clone(),
                });
            }
        }

        let token_path = self
            .home
            .join(".gemini/antigravity-cli/antigravity-oauth-token");
        if token_path.exists() {
            self.detect_current();
        }

        let accounts_snapshot = self.read_accounts().clone();
        let original_current_id = accounts_snapshot
            .iter()
            .find(|a| a.current)
            .map(|a| a.id.clone());

        let mut target_accounts: Vec<Account> = if let Some(requested_ids) = ids {
            let by_id: HashMap<String, Account> = accounts_snapshot
                .into_iter()
                .filter(|a| !a.disabled && !a.token.is_null())
                .map(|a| (a.id.clone(), a))
                .collect();
            let mut seen = HashSet::new();
            let mut ordered = Vec::new();
            for req_id in requested_ids {
                if seen.insert(req_id.clone()) {
                    if let Some(acc) = by_id.get(&req_id) {
                        ordered.push(acc.clone());
                    }
                }
            }
            ordered
        } else {
            accounts_snapshot
                .into_iter()
                .filter(|a| !a.disabled && !a.token.is_null())
                .collect()
        };

        let normalized_prompt = prompt
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(500).collect::<String>())
            .unwrap_or_else(|| "回复OK".to_string());

        let mut tasks = crate::lock_or_recover!(self.tasks.write());
        if tasks.activate_timers.running {
            return json!({
                "ok": true,
                "already_running": true,
                "task": tasks.activate_timers.clone(),
            });
        }

        let total = target_accounts.len();
        let started_at = now_ms();
        if total == 0 {
            tasks.activate_timers = AgyActivateTimersTaskState {
                running: false,
                total: 0,
                completed: 0,
                succeeded: 0,
                failed: 0,
                current_id: None,
                current_name: None,
                prompt: normalized_prompt,
                restored_original: true,
                results: Vec::new(),
                errors: Vec::new(),
                started_at_ms: started_at,
                finished_at_ms: Some(started_at),
            };
            return json!({
                "ok": true,
                "started": false,
                "task": tasks.activate_timers.clone(),
            });
        }

        tasks.activate_timers = AgyActivateTimersTaskState {
            running: true,
            total,
            completed: 0,
            succeeded: 0,
            failed: 0,
            current_id: None,
            current_name: None,
            prompt: normalized_prompt.clone(),
            restored_original: false,
            results: Vec::new(),
            errors: Vec::new(),
            started_at_ms: started_at,
            finished_at_ms: None,
        };
        let initial_snapshot = tasks.activate_timers.clone();
        drop(tasks);

        let manager = self.clone();
        tokio::spawn(async move {
            let count = target_accounts.len();
            for (idx, acc) in target_accounts.drain(..).enumerate() {
                {
                    let mut tasks = crate::lock_or_recover!(manager.tasks.write());
                    tasks.activate_timers.current_id = Some(acc.id.clone());
                    tasks.activate_timers.current_name = Some(acc.name.clone());
                }
                let started = std::time::Instant::now();
                let outcome = match manager.apply_for_activation(&acc.id).await {
                    Ok(()) => runner(acc.clone(), normalized_prompt.clone()).await,
                    Err(err) => Err(err),
                };
                let duration_ms = started.elapsed().as_millis() as u64;
                {
                    let mut tasks = crate::lock_or_recover!(manager.tasks.write());
                    tasks.activate_timers.completed += 1;
                    match outcome {
                        Ok(reply) => {
                            tasks.activate_timers.succeeded += 1;
                            tasks
                                .activate_timers
                                .results
                                .push(AgyActivateTimerAccountResult {
                                    id: acc.id.clone(),
                                    name: acc.name.clone(),
                                    email: acc.email.clone(),
                                    ok: true,
                                    reply_preview: Some(reply),
                                    error: None,
                                    duration_ms,
                                });
                        }
                        Err(err) => {
                            tasks.activate_timers.failed += 1;
                            let label = if acc.name.is_empty() {
                                if acc.email.is_empty() {
                                    &acc.id
                                } else {
                                    &acc.email
                                }
                            } else {
                                &acc.name
                            };
                            tasks.activate_timers.errors.push(format!("{label}：{err}"));
                            tasks
                                .activate_timers
                                .results
                                .push(AgyActivateTimerAccountResult {
                                    id: acc.id.clone(),
                                    name: acc.name.clone(),
                                    email: acc.email.clone(),
                                    ok: false,
                                    reply_preview: None,
                                    error: Some(err),
                                    duration_ms,
                                });
                        }
                    }
                }
                if idx + 1 < count && pacing_ms > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(pacing_ms)).await;
                }
            }

            let restored = match original_current_id.as_deref() {
                Some(orig_id) => manager.apply_for_activation(orig_id).await.is_ok(),
                None => true,
            };

            let mut tasks = crate::lock_or_recover!(manager.tasks.write());
            tasks.activate_timers.restored_original = restored;
            tasks.activate_timers.running = false;
            tasks.activate_timers.current_id = None;
            tasks.activate_timers.current_name = None;
            tasks.activate_timers.finished_at_ms = Some(now_ms());
        });

        json!({
            "ok": true,
            "started": true,
            "task": initial_snapshot,
        })
    }

    pub(crate) fn task_status(&self) -> Value {
        let tasks = crate::lock_or_recover!(self.tasks.read());
        let mut quoting_ids: Vec<String> = tasks.quoting_ids.iter().cloned().collect();
        quoting_ids.sort();
        json!({
            "ok": true,
            "applying_id": tasks.applying_id,
            "quoting_ids": quoting_ids,
            "last_apply": tasks.last_apply,
            "quota_errors": tasks.quota_errors,
            "quota_all": tasks.quota_all,
            "activate_timers": tasks.activate_timers,
        })
    }
}

fn resolve_agy_binary(home: &Path) -> PathBuf {
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join("agy");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    let local_bin = home.join(".local/bin/agy");
    if local_bin.is_file() {
        return local_bin;
    }
    PathBuf::from("agy")
}

fn build_agy_single_prompt_args(prompt: &str, timeout_secs: u64) -> Vec<String> {
    vec![
        "--disable-slash-commands".to_string(),
        "--print-timeout".to_string(),
        format!("{timeout_secs}s"),
        "-p".to_string(),
        prompt.to_string(),
    ]
}

async fn run_agy_single_prompt(
    agy_bin: &Path,
    prompt: &str,
    timeout_secs: u64,
) -> Result<String, String> {
    let mut last_err = String::new();
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        }
        let mut cmd = tokio::process::Command::new(agy_bin);
        cmd.args(build_agy_single_prompt_args(prompt, timeout_secs))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let child = match cmd.spawn() {
            Ok(child) => child,
            Err(err) => {
                return Err(format!("启动 agy 失败（{}）：{err}", agy_bin.display()));
            }
        };

        let output = match tokio::time::timeout(
            std::time::Duration::from_secs(timeout_secs.saturating_add(15)),
            child.wait_with_output(),
        )
        .await
        {
            Ok(Ok(output)) => output,
            Ok(Err(err)) => {
                last_err = format!("等待 agy 执行失败：{err}");
                continue;
            }
            Err(_) => {
                return Err(format!("agy 执行超时（>{} 秒）", timeout_secs.saturating_add(15)));
            }
        };

        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if output.status.success() {
            let preview: String = stdout.chars().take(120).collect();
            return Ok(if preview.is_empty() {
                "OK".to_string()
            } else {
                preview
            });
        }

        let combined = if !stderr.is_empty() && !stdout.is_empty() {
            format!("{stderr} | {stdout}")
        } else if !stderr.is_empty() {
            stderr
        } else {
            stdout
        };
        let transient = combined.contains("EOF")
            || combined.contains("connection reset")
            || combined.contains("loadCodeAssist");
        let summary: String = combined.chars().take(240).collect();
        last_err = if summary.is_empty() {
            format!("agy 退出码 {}", output.status.code().unwrap_or(-1))
        } else {
            summary
        };
        if !transient {
            break;
        }
    }
    Err(last_err)
}
fn extract_load_ineligible_error(load: &Value) -> Option<Value> {
    let tiers = load.get("ineligibleTiers").and_then(Value::as_array)?;
    if tiers.is_empty() {
        return None;
    }
    let has_current_tier = load
        .get("currentTier")
        .and_then(|v| v.get("id"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty());
    let blocking = tiers.iter().find(|tier| {
        let reason_code = tier
            .get("reasonCode")
            .and_then(Value::as_str)
            .unwrap_or("");
        reason_code == "VALIDATION_REQUIRED" || !has_current_tier
    })?;
    let reason_code = blocking
        .get("reasonCode")
        .and_then(Value::as_str)
        .unwrap_or("INELIGIBLE");
    let message = blocking
        .get("validationErrorMessage")
        .or_else(|| blocking.get("reasonMessage"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("Your current account is not eligible for Antigravity.");
    Some(json!({
        "code": 403,
        "status": "PERMISSION_DENIED",
        "reason": reason_code,
        "message": message,
    }))
}

fn format_agy_quota_error_message(res: &Value) -> String {
    match res.get("error") {
        Some(Value::String(s)) if !s.trim().is_empty() => s.trim().to_string(),
        Some(other) => other
            .get("message")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| other.to_string()),
        _ => "查询失败".to_string(),
    }
}
async fn send_agy_post_with_retry(
    client: &Client,
    url: &str,
    bearer: &str,
    user_agent: &str,
    payload: &Value,
) -> Result<reqwest::Response, reqwest::Error> {
    let mut last_err = None;
    for attempt in 0..3 {
        match client
            .post(url)
            .bearer_auth(bearer)
            .header("user-agent", user_agent)
            .json(payload)
            .send()
            .await
        {
            Ok(resp) => return Ok(resp),
            Err(err) => {
                let timed_out = auth_core::is_reqwest_timeout(&err);
                if timed_out || attempt >= 2 {
                    return Err(err);
                }
                last_err = Some(err);
                tokio::time::sleep(std::time::Duration::from_millis(250 * (attempt as u64 + 1)))
                    .await;
            }
        }
    }
    Err(last_err.expect("at least one attempt"))
}

fn write_live_oauth_token(home: &Path, bytes: &[u8]) -> Result<(), String> {
    let token_path = home.join(".gemini/antigravity-cli/antigravity-oauth-token");
    crate::private_file::write_atomic_with_parent(&token_path, bytes).map_err(|e| e.to_string())
}

fn non_empty_str(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    })
}

fn oauth_material(token: &Value) -> (Option<String>, Option<String>) {
    let nested = token.get("token").filter(|value| value.is_object());
    let primary = nested.unwrap_or(token);
    let mut access = non_empty_str(primary, &["access_token"]);
    let mut refresh = non_empty_str(primary, &["refresh_token", "refreshToken"]);
    if nested.is_some() {
        if access.is_none() {
            access = non_empty_str(token, &["access_token"]);
        }
        if refresh.is_none() {
            refresh = non_empty_str(token, &["refresh_token", "refreshToken"]);
        }
    }
    if access.is_none() {
        // Google 扁平 oauth_creds 格式把 access token 存在字符串字段 `token` 里
        access = token
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string);
    }
    (access, refresh)
}

fn is_token_expired_or_expiring(token: &Value) -> bool {
    let nested = token.get("token").filter(|value| value.is_object());
    let primary = nested.unwrap_or(token);
    let mut access = non_empty_str(primary, &["access_token"]);
    if nested.is_some() && access.is_none() {
        access = non_empty_str(token, &["access_token"]);
    }
    if access.is_none() {
        access = token
            .get("token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string);
    }
    if access.is_none() {
        return true;
    }
    let expiry_val = primary.get("expiry").or_else(|| token.get("expiry"));
    let Some(expiry_str) = expiry_val.and_then(Value::as_str) else {
        return true;
    };
    match time::OffsetDateTime::parse(expiry_str, &time::format_description::well_known::Rfc3339) {
        Ok(exp) => {
            let now = time::OffsetDateTime::now_utc();
            exp <= now + time::Duration::seconds(120)
        }
        Err(_) => true,
    }
}

fn normalize_email(raw: &str) -> Result<String, ()> {
    let email = raw.trim();
    let mut parts = email.split('@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    if local.is_empty()
        || domain.is_empty()
        || domain.contains('@')
        || parts.next().is_some()
        || email.chars().any(char::is_whitespace)
    {
        return Err(());
    }
    Ok(email.to_string())
}

fn valid_refresh_token(token: &str) -> bool {
    token.len() >= 16 && !token.chars().any(char::is_whitespace)
}

fn default_account_name(email: &str) -> String {
    email
        .split('@')
        .next()
        .filter(|part| !part.is_empty())
        .unwrap_or(email)
        .chars()
        .take(120)
        .collect()
}

fn email_account_id(email: &str) -> String {
    let digest = Sha256::digest(email.to_ascii_lowercase().as_bytes());
    let hex: String = digest
        .iter()
        .take(6)
        .map(|byte| format!("{byte:02x}"))
        .collect();
    format!("agy-{hex}")
}

fn fresh_account_id(accounts: &[Account], email: &str) -> String {
    let base = email_account_id(email);
    if accounts.iter().all(|account| account.id != base) {
        return base;
    }
    for suffix in 2..1000 {
        let candidate = format!("{base}-{suffix}");
        if accounts.iter().all(|account| account.id != candidate) {
            return candidate;
        }
    }
    format!("{base}-{}", now())
}

fn find_import_target(accounts: &[Account], email: &str, refresh: &str) -> Option<usize> {
    if let Some(index) = accounts
        .iter()
        .position(|account| account.email.eq_ignore_ascii_case(email))
    {
        return Some(index);
    }
    accounts
        .iter()
        .position(|account| oauth_material(&account.token).1.as_deref() == Some(refresh))
}

fn write_refresh_token(account: &mut Account, refresh: &str) {
    let changed = oauth_material(&account.token).1.as_deref() != Some(refresh);
    if !account.token.is_object() {
        account.token = json!({});
    }
    if account
        .token
        .get("auth_method")
        .and_then(Value::as_str)
        .is_none()
    {
        account.token["auth_method"] = Value::String("consumer".into());
    }
    if !account
        .token
        .get("token")
        .map(Value::is_object)
        .unwrap_or(false)
    {
        account.token["token"] = json!({});
    }
    account.token["token"]["refresh_token"] = Value::String(refresh.to_string());
    if account.token["token"]
        .get("token_type")
        .and_then(Value::as_str)
        .is_none()
    {
        account.token["token"]["token_type"] = json!("Bearer");
    }
    if changed {
        if let Some(object) = account.token["token"].as_object_mut() {
            object.remove("access_token");
            object.remove("expires_in");
            object.remove("expiry");
        }
    }
}

fn store_access_token(account: &mut Account, access: &str, body: &Value) {
    if !account.token.is_object() {
        account.token = json!({"auth_method": "consumer"});
    }
    if !account
        .token
        .get("token")
        .map(Value::is_object)
        .unwrap_or(false)
    {
        account.token["token"] = json!({});
    }
    account.token["token"]["access_token"] = Value::String(access.to_string());
    if let Some(expires) = body.get("expires_in") {
        account.token["token"]["expires_in"] = expires.clone();
        let expires_in_secs = expires
            .as_i64()
            .or_else(|| expires.as_str().and_then(|s| s.parse::<i64>().ok()));
        match agy_oauth_token_expiry(expires_in_secs) {
            Value::Null => object_remove(&mut account.token["token"], "expiry"),
            ref value => account.token["token"]["expiry"] = value.clone(),
        }
    }
    if let Some(expiry) = body.get("expiry").and_then(Value::as_str) {
        account.token["token"]["expiry"] = Value::String(expiry.to_string());
    }
    if let Some(token_type) = body.get("token_type").and_then(Value::as_str) {
        account.token["token"]["token_type"] = Value::String(token_type.to_string());
    }
    if let Some(id_token) = body.get("id_token").and_then(Value::as_str) {
        account.token["id_token"] = Value::String(id_token.to_string());
    }
    // Google OAuth rotates refresh tokens on use. Persist any rotated
    // refresh_token from the refresh response; keeping the old (now revoked)
    // token would break every subsequent refresh for this account.
    if let Some(refresh) = body.get("refresh_token").and_then(Value::as_str) {
        if valid_refresh_token(refresh) {
            account.token["token"]["refresh_token"] = Value::String(refresh.to_string());
        }
    }
}

fn export_id_filter(body: &Value) -> Option<HashSet<String>> {
    let ids = body.get("ids")?.as_array()?;
    let set = ids
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .collect::<HashSet<_>>();
    if set.is_empty() { None } else { Some(set) }
}

fn extract_token_email(token_json: &Value) -> String {
    let nested = token_json.get("token").filter(|v| v.is_object());
    if let Some(email) = non_empty_str(token_json, &["email", "id_token_email"])
        .or_else(|| nested.and_then(|t| non_empty_str(t, &["email", "id_token_email"])))
    {
        return email;
    }
    let jwt_opt = non_empty_str(token_json, &["id_token"])
        .or_else(|| nested.and_then(|t| non_empty_str(t, &["id_token"])));
    if let Some(jwt) = jwt_opt {
        let parts: Vec<&str> = jwt.split('.').collect();
        if parts.len() >= 2 {
            use base64::Engine;
            if let Ok(bytes) = base64::engine::general_purpose::URL_SAFE_NO_PAD
                .decode(parts[1])
                .or_else(|_| base64::engine::general_purpose::STANDARD.decode(parts[1]))
            {
                if let Ok(payload) = serde_json::from_slice::<Value>(&bytes) {
                    if let Some(em) = non_empty_str(&payload, &["email"]) {
                        return em;
                    }
                }
            }
        }
    }
    String::new()
}

fn normalize_token_for_storage(existing: Option<&Value>, token_json: &Value, email: &str) -> Value {
    let (access, refresh) = oauth_material(token_json);
    let (old_access, old_refresh) = existing.map(oauth_material).unwrap_or((None, None));
    let nested = token_json.get("token").filter(|v| v.is_object());
    let primary = nested.unwrap_or(token_json);

    let mut out = existing
        .filter(|v| v.is_object())
        .cloned()
        .or_else(|| token_json.is_object().then(|| token_json.clone()))
        .unwrap_or_else(|| json!({}));
    if !out.is_object() {
        out = json!({});
    }
    if out.get("auth_method").and_then(Value::as_str).is_none() {
        let method =
            non_empty_str(token_json, &["auth_method"]).unwrap_or_else(|| "consumer".into());
        out["auth_method"] = Value::String(method);
    }
    if !out.get("token").map(Value::is_object).unwrap_or(false) {
        out["token"] = json!({});
    }
    if let Some(at) = access.or(old_access) {
        out["token"]["access_token"] = Value::String(at);
    }
    if let Some(rt) = refresh.or(old_refresh) {
        out["token"]["refresh_token"] = Value::String(rt);
    }
    if let Some(token_type) = non_empty_str(primary, &["token_type"])
        .or_else(|| non_empty_str(token_json, &["token_type"]))
    {
        out["token"]["token_type"] = Value::String(token_type);
    } else if out["token"]
        .get("token_type")
        .and_then(Value::as_str)
        .is_none()
    {
        out["token"]["token_type"] = json!("Bearer");
    }
    if let Some(expiry) =
        non_empty_str(primary, &["expiry"]).or_else(|| non_empty_str(token_json, &["expiry"]))
    {
        out["token"]["expiry"] = Value::String(expiry);
    }
    if let Some(expires_in) = primary
        .get("expires_in")
        .or_else(|| token_json.get("expires_in"))
    {
        out["token"]["expires_in"] = expires_in.clone();
    }
    if let Some(id_token) = non_empty_str(token_json, &["id_token"])
        .or_else(|| nested.and_then(|t| non_empty_str(t, &["id_token"])))
    {
        out["id_token"] = Value::String(id_token);
    }
    if !email.is_empty() {
        out["id_token_email"] = Value::String(email.to_string());
    }
    out
}

fn upsert_token_into_accounts(
    accounts: &mut Vec<Account>,
    token_json: &Value,
    custom_name: Option<&str>,
    mark_current: bool,
) -> Result<(usize, bool), String> {
    let (access, refresh) = oauth_material(token_json);
    if access.is_none() && refresh.is_none() {
        return Err("缺少有效的 OAuth access_token 或 refresh_token".into());
    }
    let email = extract_token_email(token_json);
    let matched_idx = accounts.iter().position(|acc| {
        if !email.is_empty() && acc.email.eq_ignore_ascii_case(&email) {
            return true;
        }
        let (acc_at, acc_rt) = oauth_material(&acc.token);
        if let (Some(rt), Some(acc_rt)) = (refresh.as_deref(), acc_rt.as_deref()) {
            if !rt.is_empty() && rt == acc_rt {
                return true;
            }
        }
        if let (Some(at), Some(acc_at)) = (access.as_deref(), acc_at.as_deref()) {
            if !at.is_empty() && at == acc_at {
                return true;
            }
        }
        false
    });

    if let Some(idx) = matched_idx {
        let (old_access, old_refresh) = oauth_material(&accounts[idx].token);
        let effective_email = if !email.is_empty() {
            email.clone()
        } else {
            accounts[idx].email.clone()
        };
        let changed = (refresh.is_some() && refresh != old_refresh)
            || (access.is_some() && access != old_access)
            || (!email.is_empty() && !accounts[idx].email.eq_ignore_ascii_case(&email));
        accounts[idx].token =
            normalize_token_for_storage(Some(&accounts[idx].token), token_json, &effective_email);
        if !email.is_empty()
            && (accounts[idx].email.trim().is_empty()
                || !accounts[idx].email.eq_ignore_ascii_case(&email))
        {
            accounts[idx].email = email;
        }
        if let Some(name) = custom_name.map(str::trim).filter(|s| !s.is_empty()) {
            accounts[idx].name = name.to_string();
        } else if accounts[idx].name.trim().is_empty() && !accounts[idx].email.is_empty() {
            accounts[idx].name = default_account_name(&accounts[idx].email);
        }
        if changed {
            accounts[idx].saved_at = now();
        }
        if mark_current {
            for (i, y) in accounts.iter_mut().enumerate() {
                y.current = i == idx;
            }
        }
        return Ok((idx, false));
    }

    let name = custom_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if email.is_empty() {
                "AGY 本机账号".to_string()
            } else {
                default_account_name(&email)
            }
        });
    let id_seed = if !email.is_empty() {
        email.as_str()
    } else {
        refresh.as_deref().or(access.as_deref()).unwrap_or("local")
    };
    let id = fresh_account_id(accounts, id_seed);
    let token = normalize_token_for_storage(None, token_json, &email);
    if mark_current {
        for y in accounts.iter_mut() {
            y.current = false;
        }
    }
    accounts.push(Account {
        switch_count: 0,
        switch_history: Vec::new(),
        id,
        name,
        email,
        token,
        settings: Value::Null,
        current: mark_current,
        disabled: false,
        note: None,
        saved_at: now(),
        last_switch_at: None,
        quota_cache: Value::Null,
        quota_cached_at: 0,
    });
    Ok((accounts.len() - 1, true))
}

async fn resolve_email_from_refresh_token(
    refresh_token: &str,
    token_hint: Option<&Value>,
    token_endpoint: &str,
    userinfo_endpoint: &str,
) -> Result<(String, Option<String>), String> {
    let (client_id, client_secret) = agy_oauth_client_credentials_from_token(token_hint)?;
    let mut builder = Client::builder().timeout(std::time::Duration::from_secs(AGY_HTTP_TIMEOUT_SECS));
    if token_endpoint.starts_with("http://127.0.0.1")
        || token_endpoint.starts_with("http://localhost")
        || userinfo_endpoint.starts_with("http://127.0.0.1")
        || userinfo_endpoint.starts_with("http://localhost")
    {
        builder = builder.no_proxy();
    }
    let client = builder
        .build()
        .map_err(|error| format!("构造 HTTP 客户端失败: {error}"))?;
    let response = client
        .post(token_endpoint)
        .form(&[
            ("client_id", client_id.as_str()),
            ("client_secret", client_secret.as_str()),
            ("grant_type", "refresh_token"),
            ("refresh_token", refresh_token),
        ])
        .send()
        .await
        .map_err(|error| {
            auth_core::format_reqwest_error("OAuth 刷新解析邮箱请求", &error, AGY_HTTP_TIMEOUT_SECS)
        })?;
    let status = response.status();
    let body: Value = response.json().await.map_err(|error| {
        auth_core::format_reqwest_error("读取 OAuth 刷新响应", &error, AGY_HTTP_TIMEOUT_SECS)
    })?;
    if !status.is_success() {
        let detail = body
            .get("error_description")
            .or_else(|| body.get("error"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| body.to_string());
        return Err(format!("OAuth 刷新失败 ({status}): {detail}"));
    }
    let rotated_refresh = body
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_string);
    let mut email_candidate = extract_token_email(&body);
    if email_candidate.is_empty() {
        if let Some(access_token) = body
            .get("access_token")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|t| !t.is_empty())
        {
            if let Ok(userinfo_resp) = client
                .get(userinfo_endpoint)
                .bearer_auth(access_token)
                .header("user-agent", AGY_USER_AGENT)
                .send()
                .await
            {
                if userinfo_resp.status().is_success() {
                    if let Ok(userinfo) = userinfo_resp.json::<Value>().await {
                        if let Some(em) = non_empty_str(&userinfo, &["email"]) {
                            email_candidate = em;
                        }
                    }
                }
            }
        }
    }
    let email = normalize_email(&email_candidate)
        .map_err(|_| "OAuth 响应未包含有效邮箱".to_string())?;
    Ok((email, rotated_refresh))
}

const RECENT_IMPORT_WINDOW_SECS: u64 = 600;
const MAX_RECENT_IMPORT_FILE_BYTES: u64 = 2 * 1024 * 1024;

fn resolve_workspace_import_file(root: &Path, name: &str) -> Result<PathBuf, String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || !trimmed.to_ascii_lowercase().ends_with(".json")
    {
        return Err("无效的 JSON 文件名".to_string());
    }
    let components: Vec<_> = Path::new(trimmed).components().collect();
    if !matches!(components.as_slice(), [std::path::Component::Normal(_)]) {
        return Err("只允许导入工作区根目录下的直接 JSON 文件".to_string());
    }
    let path = root.join(trimmed);
    let meta = fs::metadata(&path).map_err(|_| "找不到指定 JSON 文件".to_string())?;
    if !meta.is_file() {
        return Err("目标路径不是普通文件".to_string());
    }
    if meta.len() > MAX_RECENT_IMPORT_FILE_BYTES {
        return Err("JSON 文件体积超过 2MB 限制".to_string());
    }
    Ok(path)
}

fn inspect_agy_import_json_file(path: &Path) -> Option<(usize, Vec<String>)> {
    let raw = fs::read_to_string(path).ok()?;
    let trimmed = raw.trim().trim_start_matches('\u{feff}');
    let parsed: Value = serde_json::from_str(trimmed).ok()?;
    let items = collect_import_items(&parsed).ok()?;
    let mut count = 0usize;
    let mut emails = Vec::new();
    let mut seen_emails = HashSet::new();
    for item in &items {
        if !item.is_object() {
            continue;
        }
        let has_valid_refresh = non_empty_str(item, &["refresh_token", "refreshToken"])
            .or_else(|| oauth_material(item).1)
            .is_some_and(|token| valid_refresh_token(&token));
        if !has_valid_refresh {
            continue;
        }
        count += 1;
        let email_candidate = non_empty_str(item, &["email", "id_token_email"])
            .unwrap_or_else(|| extract_token_email(item));
        if let Ok(email) = normalize_email(&email_candidate) {
            let key = email.to_ascii_lowercase();
            if seen_emails.insert(key) && emails.len() < 3 {
                emails.push(email);
            }
        }
    }
    (count > 0).then_some((count, emails))
}

fn scan_recent_workspace_import_files(
    root: &Path,
    display_root: &Path,
    window_secs: u64,
) -> Value {
    let now_sys = std::time::SystemTime::now();
    let mut candidates: Vec<(u64, String, Value)> = Vec::new();
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str().map(str::to_string) else {
                continue;
            };
            if name.starts_with('.') || !name.to_ascii_lowercase().ends_with(".json") {
                continue;
            }
            let path = entry.path();
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if !meta.is_file() || meta.len() > MAX_RECENT_IMPORT_FILE_BYTES {
                continue;
            }
            let Ok(modified) = meta.modified() else {
                continue;
            };
            let modified_ago_secs = match now_sys.duration_since(modified) {
                Ok(dur) => {
                    let secs = dur.as_secs();
                    if secs > window_secs {
                        continue;
                    }
                    secs
                }
                Err(err) => {
                    if err.duration().as_secs() > 60 {
                        continue;
                    }
                    0
                }
            };
            let Some((account_count, emails)) = inspect_agy_import_json_file(&path) else {
                continue;
            };
            let modified_at = modified
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let display_path = display_root.join(&name).display().to_string();
            candidates.push((
                modified_at,
                name.clone(),
                json!({
                    "name": name,
                    "path": display_path,
                    "modified_at": modified_at,
                    "modified_ago_secs": modified_ago_secs,
                    "size": meta.len(),
                    "account_count": account_count,
                    "emails": emails,
                }),
            ));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    candidates.truncate(10);
    let files: Vec<Value> = candidates.into_iter().map(|(_, _, val)| val).collect();
    json!({
        "ok": true,
        "workspace_root": display_root.display().to_string(),
        "window_minutes": window_secs / 60,
        "files": files,
    })
}

fn collect_import_items(body: &Value) -> Result<Vec<Value>, String> {
    if let Some(text) = body.as_str() {
        let trimmed = text.trim().trim_start_matches('\u{feff}');
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            return collect_import_items(&parsed);
        }
        if trimmed.starts_with("1//") && valid_refresh_token(trimmed) {
            return Ok(vec![json!({"refresh_token": trimmed})]);
        }
        return Err("文本不是合法 JSON".to_string());
    }
    if let Some(items) = body.as_array() {
        let mut out = Vec::with_capacity(items.len());
        for item in items {
            if item.get("format").and_then(Value::as_str) == Some("webclx-native-login") {
                out.extend(collect_import_items(item)?);
            } else {
                out.push(item.clone());
            }
        }
        return Ok(out);
    }
    if body.get("format").and_then(Value::as_str) == Some("webclx-native-login") {
        if let Some(encoded) = body
            .get("files")
            .and_then(|files| files.get(".gemini/antigravity-cli/antigravity-oauth-token"))
            .and_then(Value::as_str)
        {
            use base64::Engine;
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(encoded.trim())
                .map_err(|_| "登录备份文件 Base64 解码失败".to_string())?;
            let token_val: Value = serde_json::from_slice(&bytes)
                .map_err(|_| "登录备份中的 antigravity-oauth-token JSON 格式无效".to_string())?;
            return Ok(vec![token_val]);
        }
    }
    if body.get("email").is_some()
        || body.get("id_token_email").is_some()
        || body.get("refresh_token").is_some()
        || body.get("refreshToken").is_some()
        || body.get("token").map(Value::is_object).unwrap_or(false)
    {
        return Ok(vec![body.clone()]);
    }
    for key in ["accounts", "items", "data"] {
        if let Some(items) = body.get(key).and_then(Value::as_array) {
            return Ok(items.clone());
        }
    }
    Err("需要包含 email 和 refresh_token 的 JSON 数组".into())
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}
pub(crate) fn routes() -> axum::Router<crate::AppState> {
    use axum::{
        Json,
        extract::{Path, State},
        routing::{get, post, put},
    };
    axum::Router::new()
        .route(
            "/api/agy/presets",
            get(|State(s): State<crate::AppState>| async move { Json(s.agy_manager.list()) })
                .post(|State(s): State<crate::AppState>, Json(body): Json<Value>| async move {
                    match s.agy_manager.save_preset(&body) {
                        Ok(value) => (axum::http::StatusCode::OK, Json(value)),
                        Err(error) => (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": error})),
                        ),
                    }
                }),
        )
        .route(
            "/api/agy/current/import",
            post(|State(s): State<crate::AppState>| async move {
                match s.agy_manager.import_current() {
                    Ok(value) => (axum::http::StatusCode::OK, Json(value)),
                    Err(error) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": error})),
                    ),
                }
            }),
        )
        .route(
            "/api/agy/presets/detect-current",
            post(|State(s): State<crate::AppState>| async move {
                Json(s.agy_manager.detect_current())
            }),
        )
        .route(
            "/api/agy/presets/import",
            post(|State(s): State<crate::AppState>, Json(body): Json<Value>| async move {
                match s.agy_manager.import_refresh_accounts_async(&body).await {
                    Ok(value) => (axum::http::StatusCode::OK, Json(value)),
                    Err(error) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": error})),
                    ),
                }
            }),
        )
        .route(
            "/api/agy/presets/recent-import-files",
            get(|State(s): State<crate::AppState>| async move {
                Json(scan_recent_workspace_import_files(
                    &s.workspace_root(),
                    &s.workspace_display_root(),
                    RECENT_IMPORT_WINDOW_SECS,
                ))
            }),
        )
        .route(
            "/api/agy/presets/import-workspace-file",
            post(|State(s): State<crate::AppState>, Json(body): Json<Value>| async move {
                let name = body.get("name").and_then(Value::as_str).unwrap_or("");
                let path = match resolve_workspace_import_file(&s.workspace_root(), name) {
                    Ok(path) => path,
                    Err(error) => {
                        return (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": error})),
                        );
                    }
                };
                let raw = match fs::read_to_string(&path) {
                    Ok(raw) => raw,
                    Err(error) => {
                        return (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": format!("读取 JSON 文件失败: {error}")})),
                        );
                    }
                };
                let parsed: Value = match serde_json::from_str(raw.trim().trim_start_matches('\u{feff}')) {
                    Ok(parsed) => parsed,
                    Err(_) => {
                        return (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": "文件内容不是合法 JSON"})),
                        );
                    }
                };
                match s.agy_manager.import_refresh_accounts_async(&parsed).await {
                    Ok(mut value) => {
                        if let Some(obj) = value.as_object_mut() {
                            obj.insert("file".to_string(), json!(name.trim()));
                        }
                        (axum::http::StatusCode::OK, Json(value))
                    }
                    Err(error) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": error})),
                    ),
                }
            }),
        )
        .route(
            "/api/agy/presets/export",
            post(|State(s): State<crate::AppState>, Json(body): Json<Value>| async move {
                match s.agy_manager.export_refresh_accounts(&body) {
                    Ok(value) => (axum::http::StatusCode::OK, Json(value)),
                    Err(error) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": error})),
                    ),
                }
            }),
        )
        .route(
            "/api/agy/presets/{id}",
            axum::routing::delete(
                |State(s): State<crate::AppState>, Path(id): Path<String>| async move {
                    match s.agy_manager.delete(&id) {
                        Ok(()) => (axum::http::StatusCode::OK, Json(json!({"ok": true}))),
                        Err(e) => (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": e})),
                        ),
                    }
                },
            ),
        )
        .route(
            "/api/agy/presets/{id}/test",
            post(|State(s): State<crate::AppState>, Path(id): Path<String>| async move {
                match s.agy_manager.test_structure(&id) {
                    Ok(val) => (axum::http::StatusCode::OK, Json(val)),
                    Err(e) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": e})),
                    ),
                }
            }),
        )
        .route(
            "/api/agy/presets/{id}/apply",
            put(|State(s): State<crate::AppState>, Path(id): Path<String>| async move {
                match s.agy_manager.apply_detached(id).await {
                    Ok(()) => (axum::http::StatusCode::OK, Json(json!({"ok": true}))),
                    Err(e) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": e})),
                    ),
                }
            })
            .post(|State(s): State<crate::AppState>, Path(id): Path<String>| async move {
                match s.agy_manager.apply_detached(id).await {
                    Ok(()) => (axum::http::StatusCode::OK, Json(json!({"ok": true}))),
                    Err(e) => (
                        axum::http::StatusCode::BAD_REQUEST,
                        Json(json!({"ok": false, "error": e})),
                    ),
                }
            }),
        )
        .route(
            "/api/agy/presets/{id}/disabled",
            put(
                |State(s): State<crate::AppState>,
                 Path(id): Path<String>,
                 body: Option<Json<crate::auth::SetPresetDisabledRequest>>| async move {
                    let disabled = body.and_then(|b| b.0.disabled);
                    match s.agy_manager.set_disabled(&id, disabled) {
                        Ok(val) => (axum::http::StatusCode::OK, Json(val)),
                        Err(e) => (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": e})),
                        ),
                    }
                },
            ),
        )
        .route(
            "/api/agy/presets/{id}/note",
            put(
                |State(s): State<crate::AppState>,
                 Path(id): Path<String>,
                 body: Option<Json<crate::auth::SetPresetNoteRequest>>| async move {
                    let note = body.and_then(|b| b.0.note);
                    match s.agy_manager.set_note(&id, note) {
                        Ok(val) => (axum::http::StatusCode::OK, Json(val)),
                        Err(e) => (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": e})),
                        ),
                    }
                },
            ),
        )
        .route(
            "/api/agy/oauth/start",
            post(
                |State(s): State<crate::AppState>, body: String| async move {
                    let target_id = serde_json::from_str::<Value>(body.trim())
                        .ok()
                        .and_then(|value| {
                            value
                                .get("target_id")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|id| !id.is_empty())
                                .map(str::to_string)
                        });
                    if let Some(target) = target_id.as_deref() {
                        if let Err(e) = s.agy_manager.require_account(target) {
                            return (
                                axum::http::StatusCode::BAD_REQUEST,
                                Json(json!({"ok": false, "error": e})),
                            );
                        }
                    }
                    match agy_oauth_insert_session(target_id.clone()) {
                        Ok((session_id, state)) => {
                            match agy_oauth_auth_url(&state) {
                                Ok(auth_url) => (
                                    axum::http::StatusCode::OK,
                                    Json(json!({
                                        "ok": true,
                                        "session_id": session_id,
                                        "auth_url": auth_url,
                                        "state": state,
                                        "target_id": target_id,
                                    })),
                                ),
                                Err(e) => (
                                    axum::http::StatusCode::BAD_REQUEST,
                                    Json(json!({"ok": false, "error": e})),
                                ),
                            }
                        }
                        Err(e) => (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": e})),
                        ),
                    }
                },
            ),
        )
        .route(
            "/api/agy/oauth/exchange",
            post(
                |State(s): State<crate::AppState>, Json(body): Json<Value>| async move {
                    let bad_request = |message: String| {
                        (
                            axum::http::StatusCode::BAD_REQUEST,
                            Json(json!({"ok": false, "error": message})),
                        )
                    };
                    let session_id = body
                        .get("session_id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .unwrap_or_default();
                    if session_id.is_empty() {
                        return bad_request("缺少 session_id，请重新发起登录。".into());
                    }
                    let session = match agy_oauth_take_session(session_id) {
                        Ok(session) => session,
                        Err(e) => return bad_request(e),
                    };
                    let (code, callback_state) = {
                        let raw_code = body
                            .get("code")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or_default()
                            .to_string();
                        let callback = body
                            .get("callback")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or_default();
                        if !raw_code.is_empty() {
                            (raw_code, String::new())
                        } else if !callback.is_empty() {
                            agy_oauth_parse_callback(callback)
                        } else {
                            (String::new(), String::new())
                        }
                    };
                    if code.is_empty() {
                        return bad_request("缺少授权码，请粘贴登录回调 URL 或其中的 code。".into());
                    }
                    let supplied_state = [
                        body.get("state").and_then(Value::as_str).map(str::trim),
                        (!callback_state.is_empty()).then_some(callback_state.as_str()),
                    ]
                    .into_iter()
                    .flatten()
                    .find(|state| !state.is_empty())
                    .unwrap_or_default();
                    if supplied_state != session.state {
                        return bad_request("state 校验失败，请重新发起登录。".into());
                    }
                    let client = match agy_oauth_client() {
                        Ok(client) => client,
                        Err(e) => return bad_request(e),
                    };
                    let tokens = match agy_oauth_exchange_code(&client, &code).await {
                        Ok(tokens) => tokens,
                        Err(e) => return bad_request(e),
                    };
                    let email = agy_oauth_fetch_email(&client, &tokens).await;
                    if email.is_empty() {
                        return bad_request(
                            "未能获取账号邮箱（userinfo 与 id_token 均无 email）。".into(),
                        );
                    }
                    match s
                        .agy_manager
                        .save_oauth_login(session.target_id.as_deref(), &email, &tokens)
                        .await
                    {
                        Ok(value) => (axum::http::StatusCode::OK, Json(value)),
                        Err(e) => bad_request(e),
                    }
                },
            ),
        )
        .route(
            "/api/agy/presets/{id}/quota",
            get(|State(s): State<crate::AppState>, Path(id): Path<String>| async move {
                Json(s.agy_manager.quota_detached(&id).await)
            }),
        )
        .route(
            "/api/agy/presets/quota-all",
            post(
                |State(s): State<crate::AppState>, body: Option<Json<Value>>| async move {
                    let ids = body.and_then(|Json(val)| {
                        val.get("ids").and_then(Value::as_array).map(|arr| {
                            arr.iter()
                                .filter_map(|item| item.as_str().map(str::to_string))
                                .collect::<Vec<String>>()
                        })
                    });
                    Json(s.agy_manager.start_quota_all(ids, None, 800))
                },
            ),
        )
        .route(
            "/api/agy/presets/activate-timers",
            post(
                |State(s): State<crate::AppState>, body: Option<Json<Value>>| async move {
                    let (ids, prompt) = match body {
                        Some(Json(val)) => {
                            let ids = val.get("ids").and_then(Value::as_array).map(|arr| {
                                arr.iter()
                                    .filter_map(|item| item.as_str().map(str::to_string))
                                    .collect::<Vec<String>>()
                            });
                            let prompt = val
                                .get("prompt")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            (ids, prompt)
                        }
                        None => (None, None),
                    };
                    Json(s.agy_manager.start_activate_timers(ids, prompt, 500))
                },
            ),
        )
        .route(
            "/api/agy/tasks/status",
            get(|State(s): State<crate::AppState>| async move {
                Json(s.agy_manager.task_status())
            }),
        )
        .route(
            "/api/agy/options",
            get(|State(s): State<crate::AppState>| async move { Json(s.agy_manager.options()) })
                .put(
                    |State(s): State<crate::AppState>, Json(body): Json<Value>| async move {
                        let dangerous = body.get("dangerous").and_then(Value::as_bool).unwrap_or(false);
                        let auto_edits = body.get("auto_edits").and_then(Value::as_bool).unwrap_or(false);
                        match s.agy_manager.set_options(dangerous, auto_edits) {
                            Ok(value) => (axum::http::StatusCode::OK, Json(value)),
                            Err(error) => (
                                axum::http::StatusCode::BAD_REQUEST,
                                Json(json!({"ok": false, "error": error})),
                            ),
                        }
                    },
                ),
        )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_app_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "webclx-agy-quota-cache-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn account_switch_preserves_live_settings() {
        let dir = temp_app_dir("switch-settings");
        let manager = Manager::load(dir.clone(), dir.join("home"));
        let live = manager.home.join(".gemini/antigravity-cli");
        fs::create_dir_all(&live).unwrap();
        let original = br#"{"trustedWorkspaces":["/work/one"],"model":"live","custom":true}"#;
        fs::write(live.join("settings.json"), original).unwrap();
        for id in ["one", "two"] {
            manager.accounts.write().unwrap().push(Account {
                id: id.into(),
                token: json!({"token": {"refresh_token": id}}),
                settings: json!({"trustedWorkspaces": [], "model": "stale"}),
                ..Account::default()
            });
        }
        for id in ["one", "two", "one"] {
            manager.apply(id).await.unwrap();
            assert_eq!(fs::read(live.join("settings.json")).unwrap(), original);
            let token: Value =
                serde_json::from_slice(&fs::read(live.join("antigravity-oauth-token")).unwrap())
                    .unwrap();
            assert_eq!(token["token"]["refresh_token"], id);
        }
        fs::remove_file(live.join("settings.json")).unwrap();
        manager.apply("two").await.unwrap();
        assert!(!live.join("settings.json").exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn dangerous_option_writes_always_proceed_and_reads_back() {
        let dir = temp_app_dir("dangerous-always-proceed");
        let manager = Manager::load(dir.clone(), dir.join("home"));
        let live = manager.home.join(".gemini/antigravity-cli");
        fs::create_dir_all(&live).unwrap();

        manager.set_options(true, false).unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(live.join("settings.json")).unwrap()).unwrap();
        assert_eq!(
            settings["toolPermission"],
            json!("always-proceed"),
            "AGY 1.3+ 需要 toolPermission 才能免命令提示"
        );
        assert_eq!(manager.options()["dangerous"], json!(true));

        manager.set_options(false, false).unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(live.join("settings.json")).unwrap()).unwrap();
        assert_ne!(settings["toolPermission"], json!("always-proceed"));
        assert_eq!(manager.options()["dangerous"], json!(false));

        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn current_account_relogin_preserves_live_settings() {
        let dir = temp_app_dir("relogin-settings");
        let manager = Manager::load(dir.clone(), dir.join("home"));
        manager.accounts.write().unwrap().push(Account {
            id: "current".into(),
            current: true,
            settings: json!({"trustedWorkspaces": []}),
            ..Account::default()
        });
        let live = manager.home.join(".gemini/antigravity-cli");
        fs::create_dir_all(&live).unwrap();
        let original =
            br#"{"trustedWorkspaces":["/work/one","/work/two"],"permissions":{"custom":true}}"#;
        fs::write(live.join("settings.json"), original).unwrap();
        let tokens = AgyOAuthTokens {
            access_token: "new-access".into(),
            refresh_token: Some("1//new-refresh".into()),
            expires_in: Some(3600),
            token_type: Some("Bearer".into()),
            id_token: None,
        };
        manager
            .save_oauth_login(Some("current"), "user@example.com", &tokens)
            .await
            .unwrap();
        assert_eq!(fs::read(live.join("settings.json")).unwrap(), original);
        let token: Value =
            serde_json::from_slice(&fs::read(live.join("antigravity-oauth-token")).unwrap())
                .unwrap();
        assert_eq!(token["token"]["access_token"], "new-access");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn oauth_login_creates_updates_and_relogs_accounts() {
        let mut accounts: Vec<Account> = vec![Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-existing".to_string(),
            name: "已有".to_string(),
            email: "kept@example.com".to_string(),
            token: json!({
                "auth_method": "consumer",
                "token": {"access_token": "old", "refresh_token": "1//old-refresh", "token_type": "Bearer"}
            }),
            settings: json!({"model": "gemini"}),
            current: true,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: json!({"ok": true}),
            quota_cached_at: 9,
        }];
        let tokens = AgyOAuthTokens {
            access_token: "ya29.new".to_string(),
            refresh_token: Some("1//new-refresh".to_string()),
            expires_in: Some(3600),
            token_type: Some("Bearer".to_string()),
            id_token: Some("header.eyJlbWFpbCI6Im5ld0BleGFtcGxlLmNvbSJ9.sig".to_string()),
        };

        // 新登录：同邮箱更新，不重复建号
        let (index, is_current, refresh_kept, created) =
            apply_oauth_login(&mut accounts, None, "kept@example.com", &tokens, 42).unwrap();
        assert_eq!(index, 0);
        assert_eq!(accounts.len(), 1);
        assert!(is_current);
        assert!(!refresh_kept);
        assert!(!created);
        assert_eq!(accounts[0].token["token"]["refresh_token"], "1//new-refresh");
        assert_eq!(accounts[0].token["token"]["access_token"], "ya29.new");
        assert_eq!(accounts[0].token["id_token"], tokens.id_token.clone().unwrap());
        assert!(accounts[0].token["token"]["expiry"].is_string());
        assert_eq!(accounts[0].saved_at, 42);
        assert_eq!(accounts[0].quota_cached_at, 0);
        assert_eq!(accounts[0].settings["model"], "gemini");

        // 新登录：新邮箱建号
        let (index, _, _, created) =
            apply_oauth_login(&mut accounts, None, "new.user@gmail.com", &tokens, 43).unwrap();
        assert_eq!(index, 1);
        assert!(created);
        assert_eq!(accounts[1].email, "new.user@gmail.com");
        assert_eq!(accounts[1].name, "new.user");
        assert_eq!(accounts[1].token["token"]["refresh_token"], "1//new-refresh");

        // 重新登录：未返回新 refresh token 时保留旧的
        let mut kept_tokens = AgyOAuthTokens {
            access_token: "ya29.refreshed".to_string(),
            refresh_token: None,
            expires_in: None,
            token_type: None,
            id_token: None,
        };
        let (index, is_current, refresh_kept, created) = apply_oauth_login(
            &mut accounts,
            Some("agy-existing"),
            "kept@example.com",
            &kept_tokens,
            44,
        )
        .unwrap();
        assert_eq!(index, 0);
        assert!(is_current);
        assert!(refresh_kept);
        assert!(!created);
        assert_eq!(accounts[0].token["token"]["refresh_token"], "1//new-refresh");
        assert_eq!(accounts[0].token["token"]["access_token"], "ya29.refreshed");
        assert!(accounts[0].token["token"].get("expires_in").is_none());
        assert!(accounts[0].token.get("id_token").is_none());
        assert_eq!(accounts[0].quota_cache, Value::Null);

        // 重新登录：换绑不同邮箱时以新邮箱覆盖
        kept_tokens.access_token = "ya29.other".to_string();
        let (_, _, _, _) = apply_oauth_login(
            &mut accounts,
            Some("agy-existing"),
            "moved@example.com",
            &kept_tokens,
            45,
        )
        .unwrap();
        assert_eq!(accounts[0].email, "moved@example.com");

        // 重新登录：目标不存在报错
        assert!(
            apply_oauth_login(&mut accounts, Some("agy-missing"), "a@b.com", &tokens, 46).is_err()
        );
    }

    #[test]
    fn oauth_callback_parsing_accepts_url_and_bare_code() {
        assert_eq!(
            agy_oauth_parse_callback("http://localhost:51121/oauth-callback?code=4%2F0x&state=abc"),
            ("4/0x".to_string(), "abc".to_string())
        );
        assert_eq!(agy_oauth_parse_callback("4/0bare"), ("4/0bare".to_string(), String::new()));
        assert_eq!(agy_oauth_parse_callback("  "), (String::new(), String::new()));
    }

    #[test]
    fn oauth_sessions_are_single_use_and_bound_to_state() {
        let (session_id, state) = agy_oauth_insert_session(Some("agy-target".into())).unwrap();
        let session = agy_oauth_take_session(&session_id).unwrap();
        assert_eq!(session.state, state);
        assert_eq!(session.target_id.as_deref(), Some("agy-target"));
        // 会话取出后立即失效
        assert!(agy_oauth_take_session(&session_id).is_err());
    }

    #[tokio::test]
    async fn save_oauth_login_relogin_of_current_account_refreshes_live_token_file() {
        let app_dir = temp_app_dir("oauth-live-app");
        let home_dir = temp_app_dir("oauth-live-home");
        let token_dir = home_dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(&token_dir).unwrap();
        let manager = Manager::load(app_dir, home_dir.clone());
        let body = json!([{"email": "live@example.com", "refresh_token": "1//live-refresh-tok"}]);
        manager.import_refresh_accounts(&body).unwrap();
        {
            let mut accounts = manager.accounts.write().unwrap();
            accounts[0].current = true;
        }
        let tokens = AgyOAuthTokens {
            access_token: "ya29.live".to_string(),
            refresh_token: Some("1//live-refresh-2".to_string()),
            expires_in: Some(3600),
            token_type: Some("Bearer".to_string()),
            id_token: None,
        };
        let summary = manager
            .save_oauth_login(
                Some(accounts_first_id(&manager).as_str()),
                "live@example.com",
                &tokens,
            )
            .await
            .unwrap();
        assert_eq!(summary["relogin"], true);
        assert_eq!(summary["refresh_kept"], false);
        let live: Value =
            serde_json::from_slice(&fs::read(token_dir.join("antigravity-oauth-token")).unwrap())
                .unwrap();
        assert_eq!(live["token"]["refresh_token"], "1//live-refresh-2");
        assert_eq!(live["token"]["access_token"], "ya29.live");
        assert_eq!(live["auth_method"], "consumer");
    }

    fn accounts_first_id(manager: &Manager) -> String {
        manager.accounts.read().unwrap()[0].id.clone()
    }

    #[test]
    fn quota_cache_survives_reload_and_old_accounts_remain_compatible() {
        let app_dir = temp_app_dir("reload");
        let account = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-test".to_string(),
            name: "Test".to_string(),
            email: "test@example.com".to_string(),
            token: json!({"access_token": "old"}),
            settings: Value::Null,
            current: false,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: json!({
                "ok": true,
                "quotaSummary": {"groups": [{"displayName": "Gemini Models"}]}
            }),
            quota_cached_at: 123,
        };
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&vec![account]).unwrap(),
        )
        .unwrap();

        let manager = Manager::load(app_dir.clone(), std::env::temp_dir());
        let listed = manager.list();
        assert_eq!(listed[0]["quota_cached_at"], 123);
        let cached = manager.cached_quota("agy-test");
        assert_eq!(cached["cached"], true);
        assert_eq!(cached["quotaSummary"]["groups"][0]["displayName"], "Gemini Models");
    }

    #[test]
    fn quota_cache_synthesizes_gemini_models_when_summary_groups_missing() {
        let app_dir = temp_app_dir("gemini-synth");
        let account = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-synth-test".to_string(),
            name: "SynthTest".to_string(),
            email: "synth@example.com".to_string(),
            token: json!({"access_token": "valid"}),
            settings: Value::Null,
            current: false,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: json!({
                "ok": true,
                "models": {
                    "gemini-2.5-pro": {
                        "quotaInfo": {
                            "remainingFraction": 0.85,
                            "resetTime": "2026-11-12T18:00:00Z"
                        }
                    },
                    "claude-opus-4-6-thinking": {
                        "quotaInfo": {
                            "resetTime": "2026-11-18T23:42:21Z"
                        }
                    }
                },
                "quotaSummary": {
                    "groups": [
                        {
                            "displayName": "Claude and GPT models",
                            "buckets": [
                                {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.5},
                                {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.5}
                            ]
                        }
                    ]
                }
            }),
            quota_cached_at: 200,
        };
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&vec![account]).unwrap(),
        )
        .unwrap();

        let manager = Manager::load(app_dir.clone(), std::env::temp_dir());
        let listed = manager.list();
        let listed_groups = listed[0]["quota_cache"]["quotaSummary"]["groups"]
            .as_array()
            .unwrap();
        assert_eq!(listed_groups.len(), 2);
        assert_eq!(listed_groups[1]["displayName"], "Gemini Models");
        assert_eq!(listed_groups[1]["buckets"][0]["bucketId"], "gemini-weekly");
        // 合成路径：quotaSummary 中无 Gemini group，weekly fraction 无法从 API 获取，应为 null
        assert!(listed_groups[1]["buckets"][0]["remainingFraction"].is_null());
        assert_eq!(listed_groups[1]["buckets"][1]["bucketId"], "gemini-5h");
        assert_eq!(listed_groups[1]["buckets"][1]["remainingFraction"], 0.85);
        assert_eq!(listed_groups[1]["buckets"][1]["resetTime"], "2026-11-12T18:00:00Z");

        let cached = manager.cached_quota("agy-synth-test");
        let cached_groups = cached["quotaSummary"]["groups"].as_array().unwrap();
        assert_eq!(cached_groups.len(), 2);
        assert_eq!(cached_groups[1]["displayName"], "Gemini Models");
        assert_eq!(cached_groups[1]["buckets"][0]["bucketId"], "gemini-weekly");
        assert_eq!(cached_groups[1]["buckets"][1]["bucketId"], "gemini-5h");
    }

    #[test]
    fn quota_cache_synthesizes_argon_when_argon_model_present() {
        let app_dir = temp_app_dir("argon-synth");
        let account = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-argon-test".to_string(),
            name: "ArgonTest".to_string(),
            email: "argon@example.com".to_string(),
            token: json!({"access_token": "valid"}),
            settings: Value::Null,
            current: false,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: json!({
                "ok": true,
                "models": {
                    "gemini-2.5-pro": {
                        "quotaInfo": {
                            "remainingFraction": 0.85,
                            "resetTime": "2026-11-12T18:00:00Z"
                        }
                    },
                    "gemini-4-argon": {
                        "quotaInfo": {
                            "remainingFraction": 0.4054,
                            "resetTime": "2026-11-19T07:24:00Z"
                        }
                    }
                },
                "quotaSummary": {
                    "groups": [
                        {
                            "displayName": "Claude and GPT models",
                            "buckets": [
                                {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.99, "resetTime": "2026-11-19T07:35:00Z"},
                                {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 0.98}
                            ]
                        }
                    ]
                }
            }),
            quota_cached_at: 200,
        };
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&vec![account]).unwrap(),
        )
        .unwrap();

        let manager = Manager::load(app_dir.clone(), std::env::temp_dir());
        let listed = manager.list();
        let listed_groups = listed[0]["quota_cache"]["quotaSummary"]["groups"]
            .as_array()
            .unwrap();
        assert_eq!(listed_groups.len(), 3);
        assert_eq!(listed_groups[1]["displayName"], "Gemini Models");
        assert_eq!(listed_groups[2]["displayName"], "Gemini 4 Argon");
        assert_eq!(listed_groups[2]["buckets"][0]["bucketId"], "argon-weekly");
        assert_eq!(listed_groups[2]["buckets"][0]["remainingFraction"], 0.4054);
        assert_eq!(listed_groups[2]["buckets"][0]["resetTime"], "2026-11-19T07:24:00Z");
    }

    #[test]
    fn import_refresh_accounts_creates_updates_and_skips_invalid_rows() {
        let app_dir = temp_app_dir("import");
        let existing = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-existing".to_string(),
            name: "已有账号".to_string(),
            email: "kept@example.com".to_string(),
            token: json!({
                "auth_method": "consumer",
                "token": {
                    "access_token": "stale-access",
                    "refresh_token": "1//old-refresh-token",
                    "token_type": "Bearer"
                }
            }),
            settings: json!({"model": "gemini"}),
            current: true,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: json!({"ok": true}),
            quota_cached_at: 9,
        };
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&vec![existing]).unwrap(),
        )
        .unwrap();
        let manager = Manager::load(app_dir.clone(), std::env::temp_dir());
        let body = json!([
            {"email": "Kept@example.com", "refresh_token": "1//new-refresh-token"},
            {"email": "new.user@gmail.com", "refreshToken": "1//brand-new-refresh"},
            {"email": "bad", "refresh_token": "1//another-refresh-ok"},
            "not-an-object"
        ]);
        let result = manager.import_refresh_accounts(&body).unwrap();
        assert_eq!(result["imported"], 1);
        assert_eq!(result["updated"], 1);
        assert_eq!(result["skipped"], 2);

        let reloaded = Manager::load(app_dir, std::env::temp_dir());
        let accounts = reloaded.accounts.read().unwrap();
        assert_eq!(accounts.len(), 2);
        assert_eq!(accounts[0].id, "agy-existing");
        assert_eq!(accounts[0].name, "已有账号");
        assert_eq!(accounts[0].email, "Kept@example.com");
        assert_eq!(accounts[0].current, true);
        assert_eq!(accounts[0].quota_cached_at, 9);
        assert_eq!(accounts[0].token["token"]["refresh_token"], "1//new-refresh-token");
        assert!(accounts[0].token["token"].get("access_token").is_none());
        assert_eq!(accounts[0].settings["model"], "gemini");
        assert_eq!(accounts[1].email, "new.user@gmail.com");
        assert_eq!(accounts[1].name, "new.user");
        assert_eq!(accounts[1].token["auth_method"], "consumer");
        assert_eq!(accounts[1].token["token"]["refresh_token"], "1//brand-new-refresh");
        assert_eq!(accounts[1].token["token"]["token_type"], "Bearer");

        let again = json!({"email": "new.user@gmail.com", "refresh_token": "1//brand-new-refresh"});
        drop(accounts);
        let second = reloaded.import_refresh_accounts(&again).unwrap();
        assert_eq!(second["imported"], 0);
        assert_eq!(second["updated"], 1);
        let accounts = reloaded.accounts.read().unwrap();
        assert_eq!(accounts.len(), 2);
        assert!(accounts[1].token["token"].get("access_token").is_none());
    }

    #[test]
    fn export_refresh_accounts_matches_antigravity_file_and_roundtrips() {
        let app_dir = temp_app_dir("export");
        let ready = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-ready".to_string(),
            name: "Ready".to_string(),
            email: "ready.user@gmail.com".to_string(),
            token: json!({
                "auth_method": "consumer",
                "token": {
                    "access_token": "do-not-export",
                    "refresh_token": "1//ready-refresh-token",
                    "token_type": "Bearer"
                }
            }),
            settings: Value::Null,
            current: true,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: Value::Null,
            quota_cached_at: 0,
        };
        let no_refresh = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-access-only".to_string(),
            name: "Access".to_string(),
            email: "access.only@gmail.com".to_string(),
            token: json!({"access_token": "only-access-token-value"}),
            settings: Value::Null,
            current: false,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: Value::Null,
            quota_cached_at: 0,
        };
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&vec![ready, no_refresh]).unwrap(),
        )
        .unwrap();
        let manager = Manager::load(app_dir, std::env::temp_dir());
        let exported = manager.export_refresh_accounts(&json!({})).unwrap();
        assert_eq!(exported["skipped"], 1);
        assert_eq!(exported["accounts"].as_array().unwrap().len(), 1);
        assert_eq!(exported["accounts"][0]["email"], "ready.user@gmail.com");
        assert_eq!(exported["accounts"][0]["refresh_token"], "1//ready-refresh-token");
        assert!(exported["accounts"][0].get("access_token").is_none());

        let filtered = manager
            .export_refresh_accounts(&json!({"ids": ["agy-access-only"]}))
            .unwrap_err();
        assert_eq!(filtered, "没有可导出的账号");
        let one = manager
            .export_refresh_accounts(&json!({"ids": ["agy-ready"]}))
            .unwrap();
        assert_eq!(one["accounts"][0]["email"], "ready.user@gmail.com");
        assert_eq!(one["skipped"], 0);

        let other_dir = temp_app_dir("export-import");
        let other = Manager::load(other_dir, std::env::temp_dir());
        let imported = other
            .import_refresh_accounts(&exported["accounts"])
            .unwrap();
        assert_eq!(imported["imported"], 1);
        let accounts = other.accounts.read().unwrap();
        assert_eq!(accounts[0].email, "ready.user@gmail.com");
        assert_eq!(accounts[0].token["token"]["refresh_token"], "1//ready-refresh-token");
        assert!(accounts[0].token["token"].get("access_token").is_none());
    }

    #[test]
    fn oauth_material_reads_refresh_token_without_access_token() {
        let (access, refresh) = oauth_material(&json!({
            "auth_method": "consumer",
            "token": {"refresh_token": "1//only-refresh-token", "token_type": "Bearer"}
        }));
        assert!(access.is_none());
        assert_eq!(refresh.as_deref(), Some("1//only-refresh-token"));
    }

    #[test]
    fn oauth_material_reads_flat_google_creds_format() {
        let (access, refresh) = oauth_material(&json!({
            "client_id": "test-oauth-client-id.example.invalid",
            "client_secret": "test-oauth-client-secret",
            "token": "ya29.flat-access-token",
            "refresh_token": "1//06flat-refresh-token",
            "scopes": ["https://www.googleapis.com/auth/cloud-platform"],
            "token_uri": "https://oauth2.googleapis.com/token",
            "project_id": "aicode-consumers",
            "expiry": "2026-09-21T14:13:56.509535+00:00"
        }));
        assert_eq!(access.as_deref(), Some("ya29.flat-access-token"));
        assert_eq!(refresh.as_deref(), Some("1//06flat-refresh-token"));
    }

    #[test]
    fn import_refresh_accounts_accepts_flat_creds_item() {
        let app_dir = temp_app_dir("flat-import");
        let manager = Manager::load(app_dir, std::env::temp_dir());
        let body = json!([
            {"email": "flat.creds@gmail.com", "refresh_token": "1//flat-creds-refresh", "access_token": "ya29.do-not-keep"}
        ]);
        let result = manager.import_refresh_accounts(&body).unwrap();
        assert_eq!(result["imported"], 1);
        let accounts = manager.accounts.read().unwrap();
        assert_eq!(accounts[0].email, "flat.creds@gmail.com");
        assert_eq!(accounts[0].token["token"]["refresh_token"], "1//flat-creds-refresh");
        assert!(accounts[0].token["token"].get("access_token").is_none());
    }

    #[test]
    fn delete_and_test_structure_work() {
        let app_dir = temp_app_dir("delete-test");
        let manager = Manager::load(app_dir, std::env::temp_dir());
        let body = json!([
            {"email": "user1@example.com", "refresh_token": "1//user1-refresh-token"},
            {"email": "user2@example.com", "refresh_token": "1//user2-refresh-token"}
        ]);
        manager.import_refresh_accounts(&body).unwrap();
        let accounts = manager.accounts.read().unwrap();
        let id1 = accounts[0].id.clone();
        let id2 = accounts[1].id.clone();
        drop(accounts);

        let test_res = manager.test_structure(&id1).unwrap();
        assert_eq!(test_res["ok"], true);

        manager.delete(&id1).unwrap();
        let accounts = manager.accounts.read().unwrap();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].id, id2);
    }

    #[test]
    fn list_auto_detects_current_when_token_file_exists() {
        let app_dir = temp_app_dir("list-detect-app");
        let home_dir = temp_app_dir("list-detect-home");
        let token_dir = home_dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(&token_dir).unwrap();

        let manager = Manager::load(app_dir, home_dir);
        let body = json!([
            {"email": "first@example.com", "refresh_token": "1//first-refresh-token"},
            {"email": "second@example.com", "refresh_token": "1//second-refresh-token"}
        ]);
        manager.import_refresh_accounts(&body).unwrap();

        // Write token file for second user
        fs::write(
            token_dir.join("antigravity-oauth-token"),
            serde_json::to_vec(&json!({
                "token": {
                    "refresh_token": "1//second-refresh-token",
                    "token_type": "Bearer"
                },
                "auth_method": "consumer"
            }))
            .unwrap(),
        )
        .unwrap();

        let list = manager.list();
        let first = list
            .iter()
            .find(|x| x["email"] == "first@example.com")
            .unwrap();
        let second = list
            .iter()
            .find(|x| x["email"] == "second@example.com")
            .unwrap();
        assert_eq!(first["current"], false);
        assert_eq!(second["current"], true);
    }

    #[test]
    fn persist_allows_concurrent_writers() {
        let app_dir = temp_app_dir("persist-concurrent");
        let manager = Manager::load(app_dir.clone(), std::env::temp_dir());
        let account = Account {
            switch_count: 0,
            switch_history: Vec::new(),
            id: "agy-concurrent".to_string(),
            name: "Concurrent".to_string(),
            email: "concurrent@example.com".to_string(),
            token: json!({"access_token": "tok"}),
            settings: Value::Null,
            current: false,
            disabled: false,
        note: None,
            saved_at: 1,
            last_switch_at: None,
            quota_cache: Value::Null,
            quota_cached_at: 0,
        };
        let mut handles = Vec::new();
        for _ in 0..16 {
            let manager = manager.clone();
            let account = account.clone();
            handles.push(std::thread::spawn(move || manager.persist(&[account])));
        }
        for handle in handles {
            assert!(handle.join().unwrap().is_ok());
        }
        assert!(app_dir.join("webclx-agy-accounts.json").exists());
        let leftovers: Vec<_> = fs::read_dir(&app_dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp."))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn store_access_token_computes_rfc3339_expiry() {
        let mut account = Account::default();
        let body = json!({
            "access_token": "fresh-token-123",
            "expires_in": 3600,
            "token_type": "Bearer"
        });
        store_access_token(&mut account, "fresh-token-123", &body);
        assert_eq!(account.token["token"]["access_token"], "fresh-token-123");
        assert_eq!(account.token["token"]["expires_in"], 3600);
        let expiry = account.token["token"]["expiry"].as_str().unwrap();
        assert!(expiry.contains('T'));
        assert!(!is_token_expired_or_expiring(&account.token));
    }

    #[test]
    fn store_access_token_persists_rotated_refresh_token() {
        let mut account = Account {
            token: json!({
                "auth_method": "consumer",
                "token": {"access_token": "old", "refresh_token": "1//old-refresh-token-000000"}
            }),
            ..Account::default()
        };
        // A rotated refresh token returned by Google must be saved.
        let body = json!({
            "access_token": "fresh",
            "expires_in": 3600,
            "refresh_token": "1//new-rotated-refresh-token-000"
        });
        store_access_token(&mut account, "fresh", &body);
        assert_eq!(account.token["token"]["refresh_token"], "1//new-rotated-refresh-token-000");

        // No refresh_token in the response: keep the existing one.
        let body = json!({"access_token": "fresh2", "expires_in": 3600});
        store_access_token(&mut account, "fresh2", &body);
        assert_eq!(account.token["token"]["refresh_token"], "1//new-rotated-refresh-token-000");
    }

    #[test]
    fn is_token_expired_or_expiring_detects_expired_and_valid() {
        // No access token
        assert!(is_token_expired_or_expiring(&json!({"token": {}})));

        // Missing expiry
        assert!(is_token_expired_or_expiring(&json!({
            "token": {"access_token": "tok"}
        })));

        // Past expiry
        assert!(is_token_expired_or_expiring(&json!({
            "token": {
                "access_token": "tok",
                "expiry": "2020-01-01T00:00:00Z"
            }
        })));

        // Future expiry (1 hour ahead)
        let future = (time::OffsetDateTime::now_utc() + time::Duration::seconds(3600))
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap();
        assert!(!is_token_expired_or_expiring(&json!({
            "token": {
                "access_token": "tok",
                "expiry": future
            }
        })));
    }

    #[test]
    fn detect_and_import_current_backs_up_native_id_token_email_login() {
        let app_dir = temp_app_dir("detect-import-native-app");
        let home_dir = temp_app_dir("detect-import-native-home");
        let token_dir = home_dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(&token_dir).unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        assert!(manager.import_current().is_err());

        fs::write(
            token_dir.join("antigravity-oauth-token"),
            serde_json::to_vec(&json!({
                "auth_method": "consumer",
                "id_token_email": "native.user@gmail.com",
                "token": {
                    "access_token": "ya29.native-access-token",
                    "refresh_token": "1//native-refresh-token-value",
                    "token_type": "Bearer",
                    "expires_in": 3599,
                    "expiry": "2026-11-12T08:22:08Z"
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let detected = manager.detect_current();
        assert_eq!(detected["ok"], true);
        assert_eq!(detected["matched"], true);
        assert_eq!(detected["imported"], true);
        assert_eq!(detected["logged_in"], true);
        assert_eq!(detected["email"], "native.user@gmail.com");
        assert_eq!(detected["name"], "native.user");

        let list = manager.list();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["email"], "native.user@gmail.com");
        assert_eq!(list[0]["current"], true);

        let exported = manager.export_refresh_accounts(&json!({})).unwrap();
        assert_eq!(exported["accounts"][0]["email"], "native.user@gmail.com");
        assert_eq!(exported["accounts"][0]["refresh_token"], "1//native-refresh-token-value");

        let saved = manager
            .save_preset(&json!({
                "name": "自定义名称",
                "token": {
                    "auth_method": "consumer",
                    "id_token_email": "preset.user@gmail.com",
                    "token": {
                        "access_token": "ya29.preset-access",
                        "refresh_token": "1//preset-refresh-token-val"
                    }
                }
            }))
            .unwrap();
        assert_eq!(saved["imported"], true);
        assert_eq!(saved["name"], "自定义名称");
        assert_eq!(saved["email"], "preset.user@gmail.com");

        let _ = fs::remove_dir_all(app_dir);
        let _ = fs::remove_dir_all(home_dir);
    }

    #[cfg(unix)]
    #[test]
    fn agy_account_store_and_live_token_enforce_0600_and_tighten_legacy_0644() {
        use std::os::unix::fs::PermissionsExt;

        let app_dir = temp_app_dir("agy-mode-app");
        let home_dir = temp_app_dir("agy-mode-home");
        let accounts_path = app_dir.join("webclx-agy-accounts.json");
        let live_dir = home_dir.join(".gemini/antigravity-cli");
        let live_path = live_dir.join("antigravity-oauth-token");
        fs::create_dir_all(&live_dir).unwrap();

        fs::write(&accounts_path, b"[]").unwrap();
        fs::set_permissions(&accounts_path, fs::Permissions::from_mode(0o644)).unwrap();
        fs::write(&live_path, b"{}").unwrap();
        fs::set_permissions(&live_path, fs::Permissions::from_mode(0o644)).unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        assert_eq!(fs::metadata(&accounts_path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&live_path).unwrap().permissions().mode() & 0o777, 0o600);

        manager
            .save_preset(&json!({
                "name": "mode-check",
                "token": {
                    "auth_method": "consumer",
                    "id_token_email": "mode.check@gmail.com",
                    "token": {
                        "access_token": "ya29.mode-access",
                        "refresh_token": "1//mode-refresh-token-value"
                    }
                }
            }))
            .unwrap();
        assert_eq!(fs::metadata(&accounts_path).unwrap().permissions().mode() & 0o777, 0o600);

        write_live_oauth_token(&home_dir, br#"{"access_token":"x"}"#).unwrap();
        assert_eq!(fs::metadata(&live_path).unwrap().permissions().mode() & 0o777, 0o600);

        let _ = fs::remove_dir_all(app_dir);
        let _ = fs::remove_dir_all(home_dir);
    }

    #[test]
    fn synthesize_gemini_quota_summary_handles_exhausted_argon_and_skips_disabled() {
        let mut disabled_only = json!({
            "groups": [{
                "name": "Gemini Models",
                "buckets": [
                    {"id": "gemini-weekly", "window": "weekly", "remaining_fraction": 0.55, "reset_time": "2026-11-21T04:14:44Z"},
                    {"id": "gemini-5h", "window": "5h", "remaining_fraction": 0.98, "reset_time": "2026-11-17T17:08:14Z"}
                ]
            }]
        });
        let disabled_models = json!({
            "gemini-4-argon-disabled": {
                "displayName": "Gemini 4 Argon",
                "disabled": true
            }
        });
        assert!(!synthesize_gemini_quota_summary(&mut disabled_only, &disabled_models));
        assert_eq!(disabled_only["groups"].as_array().unwrap().len(), 1);
        assert_eq!(
            disabled_only["groups"][0]["buckets"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        let mut exhausted_summary = json!({
            "groups": [{
                "displayName": "Gemini Models",
                "buckets": [
                    {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.27, "resetTime": "2026-11-21T02:24:52Z"},
                    {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.99, "resetTime": "2026-11-17T15:53:46Z"}
                ]
            }]
        });
        let exhausted_models = json!({
            "gemini-4-argon-low": {
                "displayName": "Gemini 4 Argon (Low)",
                "quotaInfo": {
                    "resetTime": "2026-11-22T07:26:26Z"
                }
            }
        });
        assert!(synthesize_gemini_quota_summary(&mut exhausted_summary, &exhausted_models));
        let groups = exhausted_summary["groups"].as_array().unwrap();
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[1]["displayName"], "Gemini 4 Argon");
        assert_eq!(groups[1]["buckets"][0]["remainingFraction"], 0.0);
        assert_eq!(groups[1]["buckets"][0]["resetTime"], "2026-11-22T07:26:26Z");
    }

    #[test]
    fn paid_pro_gemini_group_with_argon_in_description_is_not_misclassified() {
        let mut pro_summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "description": "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Argon, Gemini 4 Hydrogen, Gemini 3.8 Flash",
                    "buckets": [
                        {
                            "bucketId": "gemini-weekly",
                            "window": "weekly",
                            "remainingFraction": 0.31649673,
                            "resetTime": "2026-12-01T07:42:45Z"
                        },
                        {
                            "bucketId": "gemini-5h",
                            "window": "5h",
                            "remainingFraction": 0.9513287,
                            "resetTime": "2026-11-25T19:32:17Z"
                        }
                    ]
                },
                {
                    "displayName": "Gemini Models",
                    "description": "Models within this group: Gemini 2.5 Pro, Gemini 3 Flash, Gemini 3.5 Flash Lite",
                    "buckets": [
                        {
                            "bucketId": "gemini-weekly",
                            "window": "weekly",
                            "remainingFraction": null,
                            "resetTime": "2026-12-01T07:42:45Z"
                        },
                        {
                            "bucketId": "gemini-5h",
                            "window": "5h",
                            "remainingFraction": 0.9513287,
                            "resetTime": "2026-11-25T19:32:17Z"
                        }
                    ]
                }
            ]
        });
        let models = json!({
            "gemini-4-argon-high": {
                "quotaInfo": {
                    "remainingFraction": 0.9513287,
                    "resetTime": "2026-11-25T19:32:17Z"
                }
            }
        });
        assert!(synthesize_gemini_quota_summary(&mut pro_summary, &models));
        let groups = pro_summary["groups"].as_array().unwrap();
        // 多余的合成假组被清理，真实 PRO Gemini 组保留，且因 PRO 共享池 Argon 模型不会再额外合成 Argon 组？
        // 注意：付费 PRO 实际 API 未返回独立 Argon 组时，extract_argon_quota 会从 models 合成 Argon 组，
        // 但真实 Gemini Models 组应保持在索引 0 且 weekly remainingFraction = 0.31649673。
        assert!(is_gemini_group(&groups[0]));
        assert!(!is_argon_group(&groups[0]));
        assert_eq!(groups[0]["buckets"][0]["remainingFraction"], 0.31649673);
        assert_eq!(groups[0]["buckets"][1]["remainingFraction"], 0.9513287);
        assert!(groups.iter().all(|g| g["description"]
            != "Models within this group: Gemini 2.5 Pro, Gemini 3 Flash, Gemini 3.5 Flash Lite"));
    }

    #[tokio::test]
    async fn quota_uses_cli_user_agent_and_never_fabricates_fake_argon_or_copies_stale_cache() {
        use axum::{Json, Router, extract::State, http::HeaderMap, routing::post};
        use std::sync::Mutex;

        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }

        struct TempDirs(Vec<PathBuf>);
        impl Drop for TempDirs {
            fn drop(&mut self) {
                for dir in &self.0 {
                    let _ = fs::remove_dir_all(dir);
                }
            }
        }

        #[derive(Clone)]
        struct MockState {
            seen_uas: Arc<Mutex<Vec<(String, String)>>>,
        }

        fn auth_token(headers: &HeaderMap) -> &str {
            headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
        }

        fn record_ua(state: &MockState, endpoint: &str, headers: &HeaderMap) {
            let ua = headers
                .get("user-agent")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            state
                .seen_uas
                .lock()
                .unwrap()
                .push((endpoint.to_string(), ua));
        }

        async fn mock_load(State(state): State<MockState>, headers: HeaderMap) -> Json<Value> {
            record_ua(&state, "loadCodeAssist", &headers);
            Json(json!({
                "cloudaicompanionProject": "aicode-consumers",
                "paidTier": {"id": "g1-pro-tier"}
            }))
        }

        async fn mock_models(State(state): State<MockState>, headers: HeaderMap) -> Json<Value> {
            record_ua(&state, "fetchAvailableModels", &headers);
            let models = match auth_token(&headers) {
                "Bearer tok-partial" => json!({
                    "gemini-4-argon-low": {
                        "quotaInfo": {"remainingFraction": 0.3672, "resetTime": "2026-11-24T11:11:35Z"}
                    }
                }),
                "Bearer tok-zero" => json!({
                    "gemini-4-argon-low": {
                        "quotaInfo": {"resetTime": "2026-11-22T07:26:26Z"}
                    }
                }),
                _ => json!({
                    "gemini-4-argon-disabled": {
                        "displayName": "Gemini 4 Argon",
                        "disabled": true
                    }
                }),
            };
            Json(json!({ "models": models }))
        }

        async fn mock_summary(State(state): State<MockState>, headers: HeaderMap) -> Json<Value> {
            record_ua(&state, "retrieveUserQuotaSummary", &headers);
            let mut groups = vec![json!({
                "displayName": "Gemini Models",
                "buckets": [
                    {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.93, "resetTime": "2026-11-24T11:11:20Z"},
                    {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.77, "resetTime": "2026-11-17T16:11:20Z"}
                ]
            })];
            match auth_token(&headers) {
                "Bearer tok-partial" => groups.push(json!({
                    "displayName": "Gemini 4 Argon",
                    "buckets": [
                        {"bucketId": "gemini-argon-wtu-weekly", "window": "weekly", "remainingFraction": 0.3672, "resetTime": "2026-11-24T11:11:35Z"}
                    ]
                })),
                "Bearer tok-zero" => groups.push(json!({
                    "displayName": "Gemini 4 Argon",
                    "buckets": [
                        {"bucketId": "gemini-argon-wtu-weekly", "window": "weekly", "remainingFraction": 0, "resetTime": "2026-11-22T07:26:26Z"}
                    ]
                })),
                _ => {}
            }
            Json(json!({ "groups": groups }))
        }

        let app_dir = temp_app_dir("argon-quota-mock-app");
        let home_dir = temp_app_dir("argon-quota-mock-home");
        let _cleanup = TempDirs(vec![app_dir.clone(), home_dir.clone()]);
        let live_dir = home_dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(&live_dir).unwrap();
        let sentinel = br#"{"sentinel":"do-not-overwrite"}"#;
        fs::write(live_dir.join("antigravity-oauth-token"), sentinel).unwrap();

        let stale_cache = json!({
            "ok": true,
            "quotaSummary": {
                "groups": [{
                    "displayName": "Gemini 4 Argon",
                    "buckets": [{
                        "bucketId": "gemini-argon-wtu-weekly",
                        "window": "weekly",
                        "remainingFraction": 1.0
                    }]
                }]
            }
        });
        let accounts = vec![
            Account {
                id: "agy-partial".into(),
                name: "Partial".into(),
                email: "partial@example.com".into(),
                token: json!({"access_token": "tok-partial"}),
                current: true,
                quota_cache: stale_cache.clone(),
                quota_cached_at: 100,
                ..Account::default()
            },
            Account {
                id: "agy-zero".into(),
                name: "Zero".into(),
                email: "zero@example.com".into(),
                token: json!({"access_token": "tok-zero"}),
                current: false,
                quota_cache: stale_cache.clone(),
                quota_cached_at: 100,
                ..Account::default()
            },
            Account {
                id: "agy-disabled".into(),
                name: "Disabled".into(),
                email: "disabled@example.com".into(),
                token: json!({"access_token": "tok-disabled"}),
                current: false,
                quota_cache: stale_cache,
                quota_cached_at: 100,
                ..Account::default()
            },
        ];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let seen_uas = Arc::new(Mutex::new(Vec::new()));
        let app = Router::new()
            .route("/v1internal:loadCodeAssist", post(mock_load))
            .route("/v1internal:fetchAvailableModels", post(mock_models))
            .route("/v1internal:retrieveUserQuotaSummary", post(mock_summary))
            .with_state(MockState {
                seen_uas: seen_uas.clone(),
            });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let (res_partial, res_zero, res_disabled) =
            tokio::time::timeout(std::time::Duration::from_secs(5), async {
                (
                    manager
                        .quota_with_code_assist_base("agy-partial", &base_url)
                        .await,
                    manager
                        .quota_with_code_assist_base("agy-zero", &base_url)
                        .await,
                    manager
                        .quota_with_code_assist_base("agy-disabled", &base_url)
                        .await,
                )
            })
            .await
            .unwrap();

        assert_eq!(res_partial["ok"], true);
        assert_eq!(res_partial["quotaSummary"]["groups"][1]["displayName"], "Gemini 4 Argon");
        assert_eq!(
            res_partial["quotaSummary"]["groups"][1]["buckets"][0]["remainingFraction"],
            0.3672
        );

        assert_eq!(res_zero["ok"], true);
        assert_eq!(res_zero["quotaSummary"]["groups"][1]["displayName"], "Gemini 4 Argon");
        assert_eq!(res_zero["quotaSummary"]["groups"][1]["buckets"][0]["remainingFraction"], 0);

        assert_eq!(res_disabled["ok"], true);
        assert!(!has_argon_group(&res_disabled["quotaSummary"]));

        // Stale cache on disk must be replaced, not preserved via prev_argon
        assert!(!has_argon_group(&manager.cached_quota("agy-disabled")["quotaSummary"]));
        assert_eq!(
            manager.cached_quota("agy-partial")["quotaSummary"]["groups"][1]["buckets"][0]["remainingFraction"],
            0.3672
        );
        assert_eq!(fs::read(live_dir.join("antigravity-oauth-token")).unwrap(), sentinel);

        let uas = seen_uas.lock().unwrap();
        assert_eq!(uas.len(), 9);
        for (_, ua) in uas.iter() {
            assert_eq!(ua, AGY_CLI_USER_AGENT);
        }
    }

    #[tokio::test]
    async fn quota_retries_transient_load_code_assist_eof() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_bg = attempts.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let attempts_conn = attempts_bg.clone();
                tokio::spawn(async move {
                    let mut buf = [0_u8; 4096];
                    let n = stream.read(&mut buf).await.unwrap_or(0);
                    let req_head = String::from_utf8_lossy(&buf[..n]);
                    if req_head.contains("/v1internal:loadCodeAssist") {
                        let idx = attempts_conn.fetch_add(1, Ordering::SeqCst);
                        if idx == 0 {
                            // Simulate an immediate TCP/TLS EOF on the first loadCodeAssist call.
                            drop(stream);
                            return;
                        }
                        let body = r#"{"cloudaicompanionProject":"test-proj","paidTier":{"id":"g1-pro-tier"}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else if req_head.contains("/v1internal:fetchAvailableModels") {
                        let body = r#"{"models":{"gemini-2.5-pro":{"quotaInfo":{"remainingFraction":0.8,"resetTime":"2026-11-26T18:00:00Z"}}}}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    } else {
                        let body = r#"{"groups":[{"displayName":"Gemini Models","buckets":[{"bucketId":"gemini-weekly","window":"weekly","remainingFraction":0.9,"resetTime":"2026-12-03T00:00:00Z"}]}]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes()).await;
                    }
                });
            }
        });
        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("quota-retry-app");
        let home_dir = temp_app_dir("quota-retry-home");
        let _cleanup = (app_dir.clone(), home_dir.clone());
        let accounts = vec![Account {
            id: "agy-retry".into(),
            name: "Retry".into(),
            email: "retry@example.com".into(),
            token: json!({"access_token": "tok-retry"}),
            current: false,
            ..Account::default()
        }];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let base_url = format!("http://{addr}");
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            manager.quota_with_code_assist_base("agy-retry", &base_url),
        )
        .await
        .unwrap();
        let _ = fs::remove_dir_all(&app_dir);
        let _ = fs::remove_dir_all(&home_dir);
        assert_eq!(res["ok"], true, "expected retry to recover from EOF: {res}");
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn apply_detached_completes_after_caller_drop() {
        use axum::{Router, routing::post};

        async fn mock_token() -> axum::Json<Value> {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            axum::Json(json!({
                "access_token": "refreshed-tok-2",
                "expires_in": 3600,
                "token_type": "Bearer"
            }))
        }

        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        struct TempCleanup(PathBuf, PathBuf);
        impl Drop for TempCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
                let _ = fs::remove_dir_all(&self.1);
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new().route("/token", post(mock_token));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("apply-detached-app");
        let home_dir = temp_app_dir("apply-detached-home");
        let _cleanup = TempCleanup(app_dir.clone(), home_dir.clone());
        let accounts = vec![
            Account {
                id: "one".into(),
                name: "Account One".into(),
                email: "one@example.com".into(),
                token: json!({"auth_method":"consumer","token":{"access_token":"tok-1"}}),
                current: true,
                ..Account::default()
            },
            Account {
                id: "two".into(),
                name: "Account Two".into(),
                email: "two@example.com".into(),
                token: json!({
                    "auth_method": "consumer",
                    "token": {
                        "access_token": "stale-tok-2",
                        "refresh_token": "1//refresh-two-valid-token",
                        "expiry": "2020-01-01T00:00:00Z",
                        "client_id": "test-oauth-client-id.example.invalid",
                        "client_secret": "test-oauth-client-secret"
                    }
                }),
                current: false,
                ..Account::default()
            },
        ];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let token_url = format!("http://{addr}/token");
        let manager_bg = manager.clone();
        let caller = tokio::spawn(async move {
            let _ = manager_bg
                .apply_detached_with_token_endpoint("two".into(), Some(token_url))
                .await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        caller.abort();
        let _ = caller.await;

        assert_eq!(manager.task_status()["applying_id"], "two");

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while !manager.task_status()["applying_id"].is_null() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "apply_detached did not finish in time"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let live_raw =
            fs::read_to_string(home_dir.join(".gemini/antigravity-cli/antigravity-oauth-token"))
                .unwrap();
        let live_json: Value = serde_json::from_str(&live_raw).unwrap();
        assert_eq!(live_json["token"]["access_token"], "refreshed-tok-2");

        let list = manager.list();
        let two = list.iter().find(|item| item["id"] == "two").unwrap();
        assert_eq!(two["current"], true);
        assert_eq!(two["switch_count"], 1);
        let status = manager.task_status();
        assert_eq!(status["last_apply"]["id"], "two");
        assert_eq!(status["last_apply"]["ok"], true);
    }

    #[tokio::test]
    async fn quota_detached_completes_after_caller_drop() {
        use axum::{Router, routing::post};

        async fn mock_load() -> axum::Json<Value> {
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            axum::Json(json!({"cloudaicompanionProject":"proj-1"}))
        }
        async fn mock_models() -> axum::Json<Value> {
            axum::Json(json!({
                "models": {
                    "gemini-2.5-pro": {
                        "quotaInfo": {"remainingFraction": 0.75, "resetTime": "2026-12-02T00:00:00Z"}
                    }
                }
            }))
        }
        async fn mock_summary() -> axum::Json<Value> {
            axum::Json(json!({
                "groups": [{
                    "displayName": "Gemini Models",
                    "buckets": [{
                        "bucketId": "gemini-weekly",
                        "window": "weekly",
                        "remainingFraction": 0.85,
                        "resetTime": "2026-12-08T00:00:00Z"
                    }]
                }]
            }))
        }

        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        struct TempCleanup(PathBuf, PathBuf);
        impl Drop for TempCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
                let _ = fs::remove_dir_all(&self.1);
            }
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1internal:loadCodeAssist", post(mock_load))
            .route("/v1internal:fetchAvailableModels", post(mock_models))
            .route("/v1internal:retrieveUserQuotaSummary", post(mock_summary));
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("quota-detached-app");
        let home_dir = temp_app_dir("quota-detached-home");
        let _cleanup = TempCleanup(app_dir.clone(), home_dir.clone());
        let accounts = vec![Account {
            id: "agy-q1".into(),
            name: "Q1".into(),
            email: "q1@example.com".into(),
            token: json!({"access_token": "tok-q1"}),
            current: false,
            ..Account::default()
        }];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let base_url = format!("http://{addr}");
        let manager_bg = manager.clone();
        let base_bg = base_url.clone();
        let caller = tokio::spawn(async move {
            let _ = manager_bg
                .quota_detached_with_base("agy-q1", &base_bg)
                .await;
        });
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
        caller.abort();
        let _ = caller.await;

        assert_eq!(manager.task_status()["quoting_ids"], json!(["agy-q1"]));

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while manager.task_status()["quoting_ids"]
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
            assert!(
                tokio::time::Instant::now() < deadline,
                "quota_detached did not finish in time"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let cached = manager.cached_quota("agy-q1");
        assert_eq!(cached["ok"], true);
        let persisted_raw = fs::read_to_string(app_dir.join("webclx-agy-accounts.json")).unwrap();
        let persisted: Vec<Account> = serde_json::from_str(&persisted_raw).unwrap();
        assert_eq!(persisted[0].quota_cache["ok"], true);
    }

    #[tokio::test]
    async fn start_quota_all_runs_sequentially_in_background_and_deduplicates() {
        use axum::{Router, extract::State, http::HeaderMap, routing::post};
        use std::sync::Mutex;

        #[derive(Clone)]
        struct BatchState {
            seen_tokens: Arc<Mutex<Vec<String>>>,
        }

        async fn mock_load(State(st): State<BatchState>, headers: HeaderMap) -> axum::Json<Value> {
            let auth = headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("")
                .to_string();
            st.seen_tokens.lock().unwrap().push(auth);
            tokio::time::sleep(std::time::Duration::from_millis(40)).await;
            axum::Json(json!({"cloudaicompanionProject":"proj-batch"}))
        }
        async fn mock_models() -> axum::Json<Value> {
            axum::Json(json!({
                "models": {
                    "gemini-4-neon": {
                        "quotaInfo": {"remainingFraction": 0.9, "resetTime": "2026-12-02T00:00:00Z"}
                    }
                }
            }))
        }
        async fn mock_summary() -> axum::Json<Value> {
            axum::Json(json!({
                "groups": [{
                    "displayName": "Gemini Models",
                    "buckets": [{
                        "bucketId": "gemini-weekly",
                        "window": "weekly",
                        "remainingFraction": 0.9,
                        "resetTime": "2026-12-08T00:00:00Z"
                    }]
                }]
            }))
        }

        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        struct TempCleanup(PathBuf, PathBuf);
        impl Drop for TempCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
                let _ = fs::remove_dir_all(&self.1);
            }
        }

        let seen_tokens = Arc::new(Mutex::new(Vec::new()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = Router::new()
            .route("/v1internal:loadCodeAssist", post(mock_load))
            .route("/v1internal:fetchAvailableModels", post(mock_models))
            .route("/v1internal:retrieveUserQuotaSummary", post(mock_summary))
            .with_state(BatchState {
                seen_tokens: seen_tokens.clone(),
            });
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("quota-all-app");
        let home_dir = temp_app_dir("quota-all-home");
        let _cleanup = TempCleanup(app_dir.clone(), home_dir.clone());
        let accounts = vec![
            Account {
                id: "free-1".into(),
                name: "Free".into(),
                email: "free@example.com".into(),
                token: json!({"access_token": "tok-free"}),
                quota_cache: json!({"ok": true, "models": {"gemini-2.5-pro": {}}}),
                ..Account::default()
            },
            Account {
                id: "paid-1".into(),
                name: "Paid".into(),
                email: "paid@example.com".into(),
                token: json!({"access_token": "tok-paid"}),
                quota_cache: json!({"ok": true, "models": {"gemini-4-neon": {}}}),
                ..Account::default()
            },
            Account {
                id: "disabled-1".into(),
                name: "Disabled".into(),
                email: "disabled@example.com".into(),
                token: json!({"access_token": "tok-disabled"}),
                disabled: true,
                ..Account::default()
            },
        ];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let base_url = format!("http://{addr}");
        let start1 = manager.start_quota_all(None, Some(base_url.clone()), 10);
        assert_eq!(start1["ok"], true);
        assert_eq!(start1["started"], true);
        assert_eq!(start1["task"]["total"], 2);

        let start2 = manager.start_quota_all(None, Some(base_url), 10);
        assert_eq!(start2["ok"], true);
        assert_eq!(start2["already_running"], true);

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while manager.task_status()["quota_all"]["running"] == true {
            assert!(tokio::time::Instant::now() < deadline, "quota_all did not finish in time");
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let status = manager.task_status();
        assert_eq!(status["quota_all"]["succeeded"], 2);
        assert_eq!(status["quota_all"]["failed"], 0);
        assert_eq!(*seen_tokens.lock().unwrap(), vec!["Bearer tok-paid", "Bearer tok-free"]);
        assert_eq!(manager.cached_quota("paid-1")["ok"], true);
        assert_eq!(manager.cached_quota("free-1")["ok"], true);
    }

    #[tokio::test]
    async fn start_activate_timers_switches_runs_deduplicates_and_restores_original() {
        use std::sync::Mutex;

        struct TempCleanup(PathBuf, PathBuf);
        impl Drop for TempCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
                let _ = fs::remove_dir_all(&self.1);
            }
        }

        let app_dir = temp_app_dir("activate-timers-app");
        let home_dir = temp_app_dir("activate-timers-home");
        let _cleanup = TempCleanup(app_dir.clone(), home_dir.clone());

        let live_dir = home_dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(&live_dir).unwrap();
        let live_token_path = live_dir.join("antigravity-oauth-token");
        let acc1_token = json!({"access_token": "tok-1", "email": "one@example.com"});
        fs::write(&live_token_path, serde_json::to_vec(&acc1_token).unwrap()).unwrap();

        let accounts = vec![
            Account {
                id: "acc-1".into(),
                name: "One".into(),
                email: "one@example.com".into(),
                token: acc1_token,
                current: true,
                switch_count: 3,
                ..Account::default()
            },
            Account {
                id: "acc-2".into(),
                name: "Two".into(),
                email: "two@example.com".into(),
                token: json!({"access_token": "tok-2", "email": "two@example.com"}),
                ..Account::default()
            },
            Account {
                id: "acc-disabled".into(),
                name: "Disabled".into(),
                email: "disabled@example.com".into(),
                token: json!({"access_token": "tok-disabled"}),
                disabled: true,
                ..Account::default()
            },
            Account {
                id: "acc-empty".into(),
                name: "Empty".into(),
                email: "empty@example.com".into(),
                token: Value::Null,
                ..Account::default()
            },
        ];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let observed = Arc::new(Mutex::new(Vec::<(String, String, String)>::new()));
        let observed_runner = observed.clone();
        let home_for_runner = home_dir.clone();

        let start1 = manager.start_activate_timers_with_runner(
            None,
            Some("  测试激活  ".to_string()),
            10,
            move |acc, prompt| {
                let observed = observed_runner.clone();
                let live_path =
                    home_for_runner.join(".gemini/antigravity-cli/antigravity-oauth-token");
                async move {
                    tokio::time::sleep(std::time::Duration::from_millis(40)).await;
                    let live_raw = fs::read_to_string(&live_path).unwrap();
                    let live_json: Value = serde_json::from_str(&live_raw).unwrap();
                    let live_tok = live_json["access_token"].as_str().unwrap_or("").to_string();
                    observed
                        .lock()
                        .unwrap()
                        .push((acc.id.clone(), live_tok, prompt));
                    if acc.id == "acc-2" {
                        Err("simulated failure".to_string())
                    } else {
                        Ok("OK".to_string())
                    }
                }
            },
        );
        assert_eq!(start1["ok"], true);
        assert_eq!(start1["started"], true);
        assert_eq!(start1["task"]["total"], 2);
        assert_eq!(start1["task"]["prompt"], "测试激活");

        let start2 =
            manager.start_activate_timers_with_runner(None, None, 10, |_acc, _prompt| async move {
                Ok("OK".to_string())
            });
        assert_eq!(start2["ok"], true);
        assert_eq!(start2["already_running"], true);

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while manager.task_status()["activate_timers"]["running"] == true {
            assert!(
                tokio::time::Instant::now() < deadline,
                "activate_timers did not finish in time"
            );
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }

        let status = manager.task_status();
        let task = &status["activate_timers"];
        assert_eq!(task["total"], 2);
        assert_eq!(task["completed"], 2);
        assert_eq!(task["succeeded"], 1);
        assert_eq!(task["failed"], 1);
        assert_eq!(task["restored_original"], true);
        assert_eq!(task["errors"].as_array().unwrap().len(), 1);

        assert_eq!(
            *observed.lock().unwrap(),
            vec![
                ("acc-1".into(), "tok-1".into(), "测试激活".into()),
                ("acc-2".into(), "tok-2".into(), "测试激活".into()),
            ]
        );

        let restored_json: Value =
            serde_json::from_slice(&fs::read(&live_token_path).unwrap()).unwrap();
        assert_eq!(restored_json["access_token"], "tok-1");
        let list = manager.list();
        let acc1 = list.iter().find(|a| a["id"] == "acc-1").unwrap();
        assert_eq!(acc1["current"], true);
        assert_eq!(acc1["switch_count"], 3);
    }

    #[test]
    fn agy_timeouts_are_at_least_one_minute() {
        assert!(AGY_HTTP_TIMEOUT_SECS >= 60);
        assert!(AGY_ACTIVATE_PROMPT_TIMEOUT_SECS >= 60);
        assert!(auth_core::CODEX_OAUTH_HTTP_TIMEOUT_SECS >= 60);
    }

    #[test]
    fn build_agy_single_prompt_args_omits_effort_flag() {
        let args = build_agy_single_prompt_args("回复OK", 60);
        assert_eq!(
            args,
            vec!["--disable-slash-commands", "--print-timeout", "60s", "-p", "回复OK",]
        );
        assert!(!args.iter().any(|a| a == "--effort" || a == "--model"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn run_agy_single_prompt_succeeds_when_cli_rejects_effort_flag() {
        use std::os::unix::fs::PermissionsExt;

        struct TempCleanup(PathBuf);
        impl Drop for TempCleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let tmp_dir = temp_app_dir("agy-single-prompt-no-effort");
        let _cleanup = TempCleanup(tmp_dir.clone());
        let script_path = tmp_dir.join("agy");
        let script = r#"#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--effort" ]; then
    echo 'error: invalid model selection (--model "" --effort "low"): --effort is not supported for the current model' >&2
    exit 1
  fi
done
echo "OK"
"#;
        fs::write(&script_path, script).unwrap();
        let mut perms = fs::metadata(&script_path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&script_path, perms).unwrap();

        let result = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            run_agy_single_prompt(&script_path, "回复OK", 15),
        )
        .await;
        assert_eq!(result, Ok(Ok("OK".to_string())));
    }

    #[tokio::test]
    async fn refresh_account_token_reports_explicit_timeout_without_retrying_three_times() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_bg = attempts.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                attempts_bg.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0_u8; 1024];
                    let _ = stream.read(&mut buf).await;
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                });
            }
        });
        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("agy-oauth-timeout-app");
        let home_dir = temp_app_dir("agy-oauth-timeout-home");
        let accounts = vec![Account {
            id: "agy-to".into(),
            name: "Timeout".into(),
            email: "to@example.com".into(),
            token: json!({
                "token": {
                    "refresh_token": "1//dummy-refresh",
                    "client_id": "test-oauth-client-id.example.invalid",
                    "client_secret": "test-oauth-client-secret"
                }
            }),
            ..Account::default()
        }];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let token_url = format!("http://{addr}/token");
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            manager.refresh_account_token_with_endpoint_and_timeout(
                "agy-to",
                &token_url,
                std::time::Duration::from_millis(150),
            ),
        )
        .await
        .expect("refresh should finish quickly on short test timeout");
        let _ = fs::remove_dir_all(&app_dir);
        let _ = fs::remove_dir_all(&home_dir);

        let err = res.expect_err("stalled server must return timeout error");
        assert!(
            err.contains("OAuth 刷新请求超时") && err.contains("超时（超过 "),
            "expected explicit timeout message, got: {err}"
        );
        assert!(!err.ends_with(':'), "error must include detail after colon: {err}");
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            1,
            "timeout must not retry 3 full times: {err}"
        );
    }

    #[tokio::test]
    async fn refresh_account_token_reports_source_cause_on_connection_drop() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let attempts = Arc::new(AtomicUsize::new(0));
        let attempts_bg = attempts.clone();

        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                attempts_bg.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let mut buf = [0_u8; 1024];
                    let _ = stream.read(&mut buf).await;
                    drop(stream);
                });
            }
        });
        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("agy-oauth-drop-app");
        let home_dir = temp_app_dir("agy-oauth-drop-home");
        let accounts = vec![Account {
            id: "agy-drop".into(),
            name: "Drop".into(),
            email: "drop@example.com".into(),
            token: json!({
                "token": {
                    "refresh_token": "1//dummy-refresh",
                    "client_id": "test-oauth-client-id.example.invalid",
                    "client_secret": "test-oauth-client-secret"
                }
            }),
            ..Account::default()
        }];
        fs::write(app_dir.join("webclx-agy-accounts.json"), serde_json::to_vec(&accounts).unwrap())
            .unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        let token_url = format!("http://{addr}/token");
        let res = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            manager.refresh_account_token_with_endpoint_and_timeout(
                "agy-drop",
                &token_url,
                std::time::Duration::from_secs(5),
            ),
        )
        .await
        .expect("connection drop should return within 5s");
        let _ = fs::remove_dir_all(&app_dir);
        let _ = fs::remove_dir_all(&home_dir);

        let err = res.expect_err("dropped server must return error");
        assert!(
            err.contains("OAuth 刷新请求失败") && !err.contains("超时"),
            "non-timeout drop must report failure rather than timeout: {err}"
        );
        assert!(
            !err.ends_with(':'),
            "error must include root cause beyond trailing colon: {err}"
        );
        let lower = err.to_ascii_lowercase();
        assert!(
            lower.contains("eof")
                || lower.contains("closed")
                || lower.contains("connection")
                || lower.contains("reset")
                || lower.contains("incomplete"),
            "expected underlying IO/HTTP cause in error chain, got: {err}"
        );
        assert_eq!(
            attempts.load(Ordering::SeqCst),
            3,
            "non-timeout transient drop should retry 3 attempts: {err}"
        );
    }

    #[test]
    fn agy_set_note_persists_trims_and_clears() {
        let temp = std::env::temp_dir().join(format!("webclx-agy-note-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp);
        let app_dir = temp.join("app");
        let home_dir = temp.join("home");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&home_dir).unwrap();

        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        manager.accounts.write().unwrap().push(Account {
            id: "agy-note-1".into(),
            name: "Note Account".into(),
            email: "note@example.com".into(),
            ..Account::default()
        });
        let res = manager.set_note("agy-note-1", Some("  主力 Pro 账号  ".into())).unwrap();
        assert_eq!(res["note"], json!("主力 Pro 账号"));

        let reloaded = Manager::load(app_dir.clone(), home_dir.clone());
        assert_eq!(reloaded.list()[0]["note"], json!("主力 Pro 账号"));

        let cleared = reloaded.set_note("agy-note-1", Some("   ".into())).unwrap();
        assert!(cleared["note"].is_null());
        assert!(Manager::load(app_dir, home_dir).list()[0]["note"].is_null());

        let _ = fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn quota_fails_and_persists_error_on_403_summary_or_ineligible_tier() {
        use axum::{
            Json, Router,
            extract::State,
            http::{HeaderMap, StatusCode},
            response::IntoResponse,
            routing::post,
        };

        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        struct TempDirs(Vec<PathBuf>);
        impl Drop for TempDirs {
            fn drop(&mut self) {
                for dir in &self.0 {
                    let _ = fs::remove_dir_all(dir);
                }
            }
        }

        #[derive(Clone)]
        struct MockMode {
            mode: Arc<std::sync::atomic::AtomicU8>,
        }

        async fn mock_load(State(st): State<MockMode>, _headers: HeaderMap) -> Json<Value> {
            let m = st.mode.load(std::sync::atomic::Ordering::SeqCst);
            if m == 2 {
                return Json(json!({
                    "currentTier": {"id": "free-tier"},
                    "cloudaicompanionProject": "aicode-consumers",
                    "paidTier": {"id": "g1-pro-tier"}
                }));
            }
            Json(json!({
                "currentTier": {"id": "standard-tier"},
                "cloudaicompanionProject": "aicode-consumers",
                "ineligibleTiers": [{
                    "tierId": "free-tier",
                    "reasonCode": "VALIDATION_REQUIRED",
                    "validationErrorMessage": "Verify your account to continue."
                }],
                "paidTier": {"id": "g1-pro-tier"}
            }))
        }

        async fn mock_models() -> Json<Value> {
            Json(json!({
                "models": {
                    "gemini-4-neon-high": {"quotaInfo": {"resetTime": "2026-12-12T23:33:49Z"}},
                    "claude-opus-5-5-high": {"quotaInfo": {"remainingFraction": 1, "resetTime": "2026-12-10T16:48:27Z"}}
                }
            }))
        }

        async fn mock_summary(State(st): State<MockMode>) -> impl IntoResponse {
            let m = st.mode.load(std::sync::atomic::Ordering::SeqCst);
            if m == 0 {
                return (
                    StatusCode::FORBIDDEN,
                    Json(json!({
                        "error": {
                            "code": 403,
                            "message": "Verify your account to continue.",
                            "status": "PERMISSION_DENIED",
                            "details": [{
                                "reason": "VALIDATION_REQUIRED"
                            }]
                        }
                    })),
                )
                    .into_response();
            }
            (
                StatusCode::OK,
                Json(json!({
                    "groups": [
                        {
                            "displayName": "Gemini Models",
                            "buckets": [
                                {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.9, "resetTime": "2026-12-12T23:33:49Z"},
                                {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 0.8, "resetTime": "2026-12-10T16:48:27Z"}
                            ]
                        },
                        {
                            "displayName": "Claude and GPT models",
                            "buckets": [
                                {"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 1.0},
                                {"bucketId": "3p-5h", "window": "5h", "remainingFraction": 1.0}
                            ]
                        }
                    ]
                })),
            )
                .into_response()
        }

        let app_dir = temp_app_dir("quota-403-app");
        let home_dir = temp_app_dir("quota-403-home");
        let _cleanup = TempDirs(vec![app_dir.clone(), home_dir.clone()]);
        let accounts = vec![Account {
            id: "agy-verify".into(),
            name: "elissaondricka13".into(),
            email: "elissaondricka13@gmail.com".into(),
            token: json!({"access_token": "tok-verify"}),
            quota_cache: json!({"ok": true, "models": {"gemini-4-neon-high": {}}}),
            quota_cached_at: 100,
            ..Account::default()
        }];
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&accounts).unwrap(),
        )
        .unwrap();

        let mode = Arc::new(std::sync::atomic::AtomicU8::new(0));
        let app = Router::new()
            .route("/v1internal:loadCodeAssist", post(mock_load))
            .route("/v1internal:fetchAvailableModels", post(mock_models))
            .route("/v1internal:retrieveUserQuotaSummary", post(mock_summary))
            .with_state(MockMode { mode: mode.clone() });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let manager = Manager::load(app_dir.clone(), home_dir.clone());

        // Case 1: retrieveUserQuotaSummary returns 403 VALIDATION_REQUIRED
        let res1 = manager
            .quota_with_code_assist_base("agy-verify", &base_url)
            .await;
        assert_eq!(res1["ok"], false);
        assert_eq!(res1["error"]["code"], 403);
        assert_eq!(res1["error"]["message"], "Verify your account to continue.");
        assert_eq!(manager.cached_quota("agy-verify")["ok"], false);

        let listed = manager.list();
        assert_eq!(listed[0]["quota_cache"]["ok"], false);
        assert!(listed[0]["quota_cache"].get("quotaSummary").is_none());
        assert!(!is_paid_quota_cache(&listed[0]["quota_cache"]));

        let reloaded = Manager::load(app_dir.clone(), home_dir.clone());
        assert_eq!(reloaded.list()[0]["quota_cache"]["ok"], false);

        // Case 2: summary returns 200 but loadCodeAssist still reports VALIDATION_REQUIRED in ineligibleTiers
        mode.store(1, std::sync::atomic::Ordering::SeqCst);
        let res2 = manager
            .quota_with_code_assist_base("agy-verify", &base_url)
            .await;
        assert_eq!(res2["ok"], false);
        assert_eq!(res2["error"]["code"], 403);
        assert_eq!(res2["error"]["reason"], "VALIDATION_REQUIRED");

        // Case 3: account recovers when ineligibleTiers clears and summary succeeds
        mode.store(2, std::sync::atomic::Ordering::SeqCst);
        let res3 = manager
            .quota_with_code_assist_base("agy-verify", &base_url)
            .await;
        assert_eq!(res3["ok"], true);
        assert_eq!(manager.cached_quota("agy-verify")["ok"], true);
        assert!(is_paid_quota_cache(&manager.list()[0]["quota_cache"]));
    }

    #[test]
    fn extract_weekly_reset_time_millis_prefers_gemini_and_ignores_past_or_5h() {
        let now_ms = parse_rfc3339_millis("2026-12-13T01:00:00Z").unwrap();
        let gemini_future = "2026-12-20T02:00:00Z";
        let other_earlier_future = "2026-12-18T02:00:00Z";
        let summary = json!({
            "groups": [
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        {"bucketId": "3p-weekly", "window": "weekly", "resetTime": other_earlier_future},
                        {"bucketId": "3p-5h", "window": "5h", "resetTime": "2026-12-13T05:00:00Z"}
                    ]
                },
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {"bucketId": "gemini-5h", "window": "5h", "resetTime": "2026-12-13T04:00:00Z"},
                        {"bucketId": "gemini-weekly", "window": "weekly", "resetTime": gemini_future}
                    ]
                }
            ]
        });
        assert_eq!(
            extract_weekly_reset_time_millis(&summary, now_ms),
            parse_rfc3339_millis(gemini_future)
        );

        let only_other_summary = json!({
            "groups": [
                {
                    "displayName": "Claude and GPT models",
                    "buckets": [
                        {"bucketId": "3p-weekly", "window": "weekly", "resetTime": other_earlier_future}
                    ]
                },
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {"bucketId": "gemini-5h", "window": "5h", "resetTime": "2026-12-13T04:00:00Z"},
                        {"bucketId": "gemini-weekly", "window": "weekly", "resetTime": "2026-12-12T00:00:00Z"}
                    ]
                }
            ]
        });
        assert_eq!(
            extract_weekly_reset_time_millis(&only_other_summary, now_ms),
            parse_rfc3339_millis(other_earlier_future)
        );

        let only_5h_summary = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [
                        {"bucketId": "gemini-5h", "window": "5h", "resetTime": "2026-12-13T04:00:00Z"}
                    ]
                }
            ]
        });
        assert_eq!(extract_weekly_reset_time_millis(&only_5h_summary, now_ms), None);
    }

    #[tokio::test]
    async fn quota_with_code_assist_base_syncs_agy_weekly_activation_schedule() {
        use axum::{Json, Router, routing::post};

        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }
        struct TempDirs(Vec<PathBuf>);
        impl Drop for TempDirs {
            fn drop(&mut self) {
                for dir in &self.0 {
                    let _ = fs::remove_dir_all(dir);
                }
            }
        }

        let future_reset_dt =
            time::OffsetDateTime::now_utc() + time::Duration::hours(48);
        let future_reset_str = future_reset_dt
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap();
        let expected_reset_ms = parse_rfc3339_millis(&future_reset_str).unwrap();
        let expected_fire_ms = expected_reset_ms
            + crate::workflow_scheduler::AGY_WEEKLY_ACTIVATE_BUFFER_MS;

        let reset_clone = future_reset_str.clone();
        let app = Router::new()
            .route(
                "/v1internal:loadCodeAssist",
                post(|| async {
                    Json(json!({
                        "cloudaicompanionProject": "proj-weekly-sync",
                        "currentTier": {"id": "pro-tier"}
                    }))
                }),
            )
            .route(
                "/v1internal:fetchAvailableModels",
                post(|| async {
                    Json(json!({
                        "models": {
                            "gemini-4-neon-high": {"quotaInfo": {"remainingFraction": 1.0}}
                        }
                    }))
                }),
            )
            .route(
                "/v1internal:retrieveUserQuotaSummary",
                post(move || {
                    let rt = reset_clone.clone();
                    async move {
                        Json(json!({
                            "groups": [
                                {
                                    "displayName": "Gemini Models",
                                    "buckets": [
                                        {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 1.0, "resetTime": rt},
                                        {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 1.0}
                                    ]
                                }
                            ]
                        }))
                    }
                }),
            );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let base_url = format!("http://{addr}");
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let app_dir = temp_app_dir("quota-weekly-schedule-app");
        let home_dir = temp_app_dir("quota-weekly-schedule-home");
        let _cleanup = TempDirs(vec![app_dir.clone(), home_dir.clone()]);
        let accounts = vec![Account {
            id: "agy-weekly-1".into(),
            name: "weekly-acc".into(),
            email: "weekly@example.com".into(),
            token: json!({"access_token": "tok-weekly"}),
            ..Account::default()
        }];
        fs::write(
            app_dir.join("webclx-agy-accounts.json"),
            serde_json::to_vec(&accounts).unwrap(),
        )
        .unwrap();

        let scheduler = crate::workflow_scheduler::WorkflowScheduler::new(
            &app_dir.join(".webclx-terminal-sessions.json"),
        );
        let manager = Manager::load(app_dir.clone(), home_dir.clone());
        manager.set_workflow_scheduler(scheduler.clone());

        let res = manager
            .quota_with_code_assist_base("agy-weekly-1", &base_url)
            .await;
        assert_eq!(res["ok"], true);
        assert_eq!(res["weeklyActivation"]["action"], "created");
        assert_eq!(res["weeklyActivation"]["enabled"], true);
        assert_eq!(res["weeklyActivation"]["fire_at_millis"], expected_fire_ms);

        let sched_id =
            crate::workflow_scheduler::WorkflowScheduler::agy_weekly_schedule_id("agy-weekly-1");
        let sched = scheduler.get(&sched_id).expect("weekly schedule should exist");
        assert_eq!(sched.agy_account_id, "agy-weekly-1");
        assert_eq!(sched.agy_account_name, "weekly-acc");
        assert!(sched.auto_managed);
        assert!(sched.enabled);
        assert_eq!(sched.next_fire_at_millis, expected_fire_ms);

        // Disabling and deleting the account updates/removes the schedule automatically.
        manager.set_disabled("agy-weekly-1", Some(true)).unwrap();
        assert!(!scheduler.get(&sched_id).unwrap().enabled);
        manager.delete("agy-weekly-1").unwrap();
        assert!(scheduler.get(&sched_id).is_none());
    }

    #[test]
    fn extract_weekly_remaining_fraction_handles_zero_positive_and_missing() {
        let missing = json!({"ok": true});
        assert_eq!(extract_weekly_remaining_fraction(&missing), None);

        let zero_gemini = json!({
            "quotaSummary": {
                "groups": [
                    {
                        "displayName": "Claude and GPT models",
                        "buckets": [{"bucketId": "3p-weekly", "window": "weekly", "remainingFraction": 0.5}]
                    },
                    {
                        "displayName": "Gemini Models",
                        "buckets": [
                            {"bucketId": "gemini-5h", "window": "5h", "remainingFraction": 1.0},
                            {"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.0}
                        ]
                    }
                ]
            }
        });
        assert_eq!(extract_weekly_remaining_fraction(&zero_gemini), Some(0.0));

        let positive_direct = json!({
            "groups": [
                {
                    "displayName": "Gemini Models",
                    "buckets": [{"bucketId": "gemini-weekly", "window": "weekly", "remainingFraction": 0.85}]
                }
            ]
        });
        assert_eq!(extract_weekly_remaining_fraction(&positive_direct), Some(0.85));
    }

    #[test]
    fn import_refresh_accounts_persists_note_and_preserves_existing_note() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let app_dir = temp_app_dir("import-note");
        let _cleanup = TempDirGuard(app_dir.clone());
        let manager = Manager::load(app_dir.clone(), std::env::temp_dir());

        // Import new account with 2FA note
        let first = json!([
            {
                "email": "twofa.user@gmail.com",
                "refresh_token": "1//first-refresh-token-value",
                "note": "  5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5  "
            }
        ]);
        let res1 = manager.import_refresh_accounts(&first).unwrap();
        assert_eq!(res1["imported"], 1);
        assert_eq!(
            manager.list()[0]["note"],
            json!("5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5")
        );

        // Re-import without note must preserve existing note
        let second = json!([
            {
                "email": "twofa.user@gmail.com",
                "refresh_token": "1//second-refresh-token-value"
            }
        ]);
        let res2 = manager.import_refresh_accounts(&second).unwrap();
        assert_eq!(res2["updated"], 1);
        assert_eq!(
            manager.list()[0]["note"],
            json!("5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5")
        );

        // Re-import with a new note overwrites note
        let third = json!([
            {
                "email": "twofa.user@gmail.com",
                "refresh_token": "1//third-refresh-token-value",
                "two_fa": "NEW2FASECRET123456"
            }
        ]);
        let res3 = manager.import_refresh_accounts(&third).unwrap();
        assert_eq!(res3["updated"], 1);
        assert_eq!(manager.list()[0]["note"], json!("NEW2FASECRET123456"));
    }

    #[tokio::test]
    async fn import_refresh_accounts_async_resolves_bare_refresh_token_email_via_oauth() {
        use axum::{Json, Router, routing::post};
        use base64::Engine;

        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        struct ServerGuard(tokio::task::AbortHandle);
        impl Drop for ServerGuard {
            fn drop(&mut self) {
                self.0.abort();
            }
        }

        let payload_b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({"email": "bare.resolved@gmail.com"})).unwrap(),
        );
        let id_token = format!("hdr.{payload_b64}.sig");
        let app = Router::new().route(
            "/token",
            post(move || {
                let tok = id_token.clone();
                async move {
                    Json(json!({
                        "access_token": "ya29.mock-access",
                        "expires_in": 3600,
                        "id_token": tok,
                        "token_type": "Bearer"
                    }))
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let _guard = ServerGuard(server.abort_handle());

        let token_url = format!("http://{addr}/token");
        let userinfo_url = format!("http://{addr}/userinfo");

        let app_dir = temp_app_dir("import-async-bare");
        let _cleanup = TempDirGuard(app_dir.clone());
        let manager = Manager::load(app_dir, std::env::temp_dir());

        let body = json!([
            {
                "refresh_token": "1//052cylIeec_AKCgYIARAAGAUSSQF-bare-valid-tok",
                "note": "5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5",
                "client_id": "test-oauth-client-id.example.invalid",
                "client_secret": "test-oauth-client-secret"
            },
            {"email": "bad", "refresh_token": "1//052cylIeec_AKCgYIARAAGAUSSQF-explicit-bad-email"}
        ]);
        let res = manager
            .import_refresh_accounts_with_endpoints(&body, &token_url, &userinfo_url)
            .await
            .unwrap();
        assert_eq!(res["imported"], 1);
        assert_eq!(res["skipped"], 1);

        let accounts = manager.read_accounts();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].email, "bare.resolved@gmail.com");
        assert_eq!(
            accounts[0].note.as_deref(),
            Some("5UYKJI4GGVWM543NTHSDP7AQWOZ3TYX5")
        );
        assert_eq!(
            accounts[0].token["token"]["refresh_token"],
            "1//052cylIeec_AKCgYIARAAGAUSSQF-bare-valid-tok"
        );
    }

    #[test]
    fn scan_recent_workspace_import_files_detects_recent_agy_json_and_blocks_traversal() {
        struct TempDirGuard(PathBuf);
        impl Drop for TempDirGuard {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let workspace_dir = temp_app_dir("recent-json-scan");
        let _cleanup = TempDirGuard(workspace_dir.clone());

        fs::write(
            workspace_dir.join("antigravity_accounts_recent.json"),
            serde_json::to_vec(&json!([
                {"email": "recent@gmail.com", "refresh_token": "1//052cylIeec_AKCgYIARAAGAUSSQF-recent-tok"}
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(
            workspace_dir.join("opencode.json"),
            br#"{"provider": {"openai": {}}}"#,
        )
        .unwrap();
        fs::write(
            workspace_dir.join(".hidden.json"),
            serde_json::to_vec(&json!([
                {"email": "hidden@gmail.com", "refresh_token": "1//052cylIeec_AKCgYIARAAGAUSSQF-hidden-tok"}
            ]))
            .unwrap(),
        )
        .unwrap();
        fs::write(workspace_dir.join("notes.txt"), b"not json").unwrap();

        let scanned = scan_recent_workspace_import_files(&workspace_dir, &workspace_dir, 600);
        assert_eq!(scanned["ok"], true);
        assert_eq!(scanned["window_minutes"], 10);
        let files = scanned["files"].as_array().unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0]["name"], "antigravity_accounts_recent.json");
        assert_eq!(files[0]["account_count"], 1);
        assert_eq!(files[0]["emails"], json!(["recent@gmail.com"]));

        assert!(resolve_workspace_import_file(&workspace_dir, "../evil.json").is_err());
        assert!(resolve_workspace_import_file(&workspace_dir, "sub/a.json").is_err());
        assert!(resolve_workspace_import_file(&workspace_dir, ".hidden.json").is_err());
        assert!(resolve_workspace_import_file(&workspace_dir, "notes.txt").is_err());
        assert_eq!(
            resolve_workspace_import_file(&workspace_dir, "antigravity_accounts_recent.json")
                .unwrap(),
            workspace_dir.join("antigravity_accounts_recent.json")
        );
    }
}
