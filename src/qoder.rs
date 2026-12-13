//! Qoder CLI（国际版 `~/.qoder`，国内版 `~/.qoder-cn`）多账号管理与轮换：
//! - 读取与备份本地凭据（.auth/user 与 .auth/machine_id）
//! - 多账号切换与持久化（webclx-qoder-accounts.json）
//! - 额度不足自动轮换（配合 account_rotation）
//! - 导入 / 导出账号与探测本机当前登录状态

use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{
        Arc, RwLock,
        atomic::{AtomicBool, Ordering},
    },
};

use axum::{
    Json,
    extract::{Path as AxumPath, State},
    routing::{delete, get, post, put},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use terminal_core::current_timestamp_millis;
use tracing::info;

use crate::{ApiResult, AppError, AppState};

fn now_ms() -> i64 {
    current_timestamp_millis() as i64
}

fn default_variant() -> String {
    "intl".to_string()
}

fn default_valid() -> bool {
    true
}

fn short_hash(s: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(s.as_bytes());
    let result = hasher.finalize();
    result.iter().take(6).map(|b| format!("{b:02x}")).collect()
}

fn write_private_text(path: &Path, content: &str) -> Result<(), String> {
    crate::private_file::write_atomic_with_parent(path, content.as_bytes())
        .map_err(|e| format!("写入 {} 失败: {e}", path.display()))
}

const QODER_CLI_IDENTITY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);
const QODER_CLI_IDENTITY_MAX_BYTES: usize = 256 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct QoderAccount {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub email: Option<String>,
    #[serde(default)]
    pub username: Option<String>,
    #[serde(default)]
    pub avatar_url: Option<String>,
    #[serde(default = "default_variant")]
    pub variant: String, // "intl" (默认 ~/.qoder) 或 "cn" (~/.qoder-cn)
    pub user: String,
    pub machine_id: String,
    #[serde(default)]
    pub active: bool,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default = "default_valid")]
    pub valid: bool,
    #[serde(default)]
    pub needs_relogin: bool,
    #[serde(default)]
    pub saved_at: i64,
    #[serde(default)]
    pub switch_count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_switch_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub switch_history: Vec<i64>,
}

#[derive(Default, Clone, Debug)]
struct QoderIdentity {
    email: Option<String>,
    username: Option<String>,
    avatar_url: Option<String>,
    #[allow(dead_code)]
    user_type: Option<String>,
}

fn inspect_qoder_cli_identity(base: &Path, binary: &str, _cn: bool) -> QoderIdentity {
    let mut id = QoderIdentity::default();
    let auth = base.join(".auth/user");
    if !auth.exists() {
        return id;
    }

    let mut command = Command::new(binary);
    command
        .arg("--config-dir")
        .arg(base)
        .args(["status", "-o", "json"]);
    let output = crate::process_exec::bounded_output(
        command,
        QODER_CLI_IDENTITY_TIMEOUT,
        QODER_CLI_IDENTITY_MAX_BYTES,
    );

    if let Ok(output) = output {
        if output.status.success() {
            if let Ok(value) = serde_json::from_slice::<Value>(&output.stdout) {
                if value.get("logged_in").and_then(Value::as_bool) == Some(true) {
                    id.email = value
                        .get("email")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    id.username = value
                        .get("username")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    id.avatar_url = value
                        .get("avatar_url")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    id.user_type = value
                        .get("user_type")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    return id;
                }
            }
        }
    }

    // Fallback: try reading .models/default if present
    let default_model_path = base.join(".models/default");
    if let Ok(content) = fs::read_to_string(&default_model_path) {
        if let Ok(val) = serde_json::from_str::<Value>(&content) {
            if let Some(uid) = val.get("uid").and_then(Value::as_str) {
                id.username = Some(format!("Qoder user {}", &uid[..8.min(uid.len())]));
            }
        }
    }

    id
}

#[derive(Clone)]
pub struct QoderManager {
    file: PathBuf,
    home: PathBuf,
    accounts: Arc<RwLock<Vec<QoderAccount>>>,
    block_international: Arc<AtomicBool>,
}

impl QoderManager {
    pub fn load(app_dir: PathBuf, home: PathBuf) -> Self {
        let file = app_dir.join("webclx-qoder-accounts.json");
        crate::private_file::tighten_if_existing_regular(&file);
        let mut accounts = Vec::new();
        if file.exists() {
            if let Ok(bytes) = fs::read(&file) {
                if let Ok(parsed) = serde_json::from_slice::<Vec<QoderAccount>>(&bytes) {
                    accounts = parsed;
                }
            }
        }
        accounts.sort_by_key(|a| a.variant != "cn");

        let manager = Self {
            file,
            home,
            accounts: Arc::new(RwLock::new(accounts)),
            block_international: Arc::new(AtomicBool::new(false)),
        };

        // If accounts are empty, auto-detect existing logins and register them
        if manager
            .accounts
            .read()
            .map(|a| a.is_empty())
            .unwrap_or(false)
        {
            let _ = manager.save_current(None, Some("intl"));
            let _ = manager.save_current(None, Some("cn"));
        }

        manager
    }

    pub fn manages_home(&self, home: &Path) -> bool {
        self.home == home
    }

    pub fn block_international_auto_switch(&self) -> bool {
        self.block_international.load(Ordering::Relaxed)
    }

    pub fn set_block_international_auto_switch(&self, value: bool) {
        self.block_international.store(value, Ordering::Relaxed);
    }

    pub fn is_usable(&self, id: &str) -> bool {
        let accounts = match self.accounts.read() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };
        accounts.iter().find(|a| a.id == id).is_some_and(|a| {
            !a.disabled
                && a.valid
                && !a.needs_relogin
                && !a.user.trim().is_empty()
                && !a.machine_id.trim().is_empty()
        })
    }

    pub fn list_accounts(&self) -> Vec<Value> {
        let accounts = match self.accounts.read() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };
        let mut sorted = accounts.clone();
        sorted.sort_by_key(|a| a.variant != "cn");
        sorted
            .iter()
            .map(|a| {
                json!({
                    "id": a.id,
                    "name": a.name,
                    "email": a.email.clone().unwrap_or_default(),
                    "username": a.username.clone().unwrap_or_default(),
                    "avatar_url": a.avatar_url.clone().unwrap_or_default(),
                    "variant": a.variant,
                    "active": a.active,
                    "disabled": a.disabled,
                    "note": a.note,
                    "valid": a.valid,
                    "needsRelogin": a.needs_relogin || !a.valid,
                    "savedAt": a.saved_at,
                    "switchCount": a.switch_count,
                    "lastSwitchAt": a.last_switch_at,
                })
            })
            .collect()
    }

    pub fn save_current(
        &self,
        name: Option<&str>,
        variant: Option<&str>,
    ) -> Result<QoderAccount, String> {
        let variant = variant.unwrap_or("intl");
        let is_cn = variant == "cn";
        let base = if is_cn {
            self.home.join(".qoder-cn")
        } else {
            self.home.join(".qoder")
        };
        let user_path = base.join(".auth/user");
        let machine_path = base.join(".auth/machine_id");

        let user = fs::read_to_string(&user_path)
            .map_err(|_| format!("无法读取 {}", user_path.display()))?;
        let machine_id = fs::read_to_string(&machine_path)
            .map_err(|_| format!("无法读取 {}", machine_path.display()))?;

        let user = user.trim().to_string();
        let machine_id = machine_id.trim().to_string();
        if user.is_empty() || machine_id.is_empty() {
            return Err("当前凭据文件为空，未保存".into());
        }

        let binary = if is_cn { "qoderclicn" } else { "qodercli" };
        let identity = inspect_qoder_cli_identity(&base, binary, is_cn);

        let mut accounts = match self.accounts.write() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };

        let now = now_ms();
        let display_name = match name.map(str::trim).filter(|s| !s.is_empty()) {
            Some(n) => n.to_string(),
            None => {
                if let Some(ref email) = identity.email {
                    email.clone()
                } else if let Some(ref username) = identity.username {
                    username.clone()
                } else {
                    format!("Qoder {}", if is_cn { "国内版" } else { "国际版" })
                }
            }
        };

        let existing_index = accounts.iter().position(|a| {
            a.variant == variant
                && (a.user == user
                    || (identity.email.is_some() && a.email.as_ref() == identity.email.as_ref()))
        });

        let saved = if let Some(idx) = existing_index {
            let account = &mut accounts[idx];
            account.name = display_name;
            account.user = user;
            account.machine_id = machine_id;
            account.email = identity.email;
            account.username = identity.username;
            account.avatar_url = identity.avatar_url;
            account.valid = true;
            account.needs_relogin = false;
            account.active = true;
            account.saved_at = now;
            account.clone()
        } else {
            let id = format!("qoder-{}", short_hash(&format!("{variant}:{user}:{now}")));
            let account = QoderAccount {
                id,
                name: display_name,
                email: identity.email,
                username: identity.username,
                avatar_url: identity.avatar_url,
                variant: variant.to_string(),
                user,
                machine_id,
                active: true,
                disabled: false,
        note: None,
                valid: true,
                needs_relogin: false,
                saved_at: now,
                switch_count: 0,
                last_switch_at: None,
                switch_history: Vec::new(),
            };
            accounts.push(account.clone());
            account
        };

        for a in accounts.iter_mut() {
            if a.id != saved.id && a.variant == variant {
                a.active = false;
            }
        }

        accounts.sort_by_key(|a| a.variant != "cn");
        self.persist(&accounts)?;
        info!(
            id = %saved.id,
            name = %saved.name,
            variant = %saved.variant,
            "Saved Qoder current account"
        );
        Ok(saved)
    }

    pub fn switch_account(&self, id: &str) -> Result<QoderAccount, String> {
        let mut accounts = match self.accounts.write() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };

        let target_idx = accounts
            .iter()
            .position(|a| a.id == id)
            .ok_or_else(|| format!("找不到 ID 为 {id} 的 Qoder 账号"))?;

        let target = accounts[target_idx].clone();
        if target.user.trim().is_empty() || target.machine_id.trim().is_empty() {
            return Err("该账号凭据不完整（缺少 user 或 machine_id）".into());
        }

        let is_cn = target.variant == "cn";
        let base = if is_cn {
            self.home.join(".qoder-cn")
        } else {
            self.home.join(".qoder")
        };
        let auth_dir = base.join(".auth");

        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder
                .create(&auth_dir)
                .map_err(|e| format!("创建目录失败: {e}"))?;
        }
        #[cfg(not(unix))]
        {
            fs::create_dir_all(&auth_dir).map_err(|e| format!("创建目录失败: {e}"))?;
        }

        write_private_text(&auth_dir.join("user"), &target.user)
            .map_err(|e| format!("写入 .auth/user 失败: {e}"))?;
        write_private_text(&auth_dir.join("machine_id"), &target.machine_id)
            .map_err(|e| format!("写入 .auth/machine_id 失败: {e}"))?;

        let now = now_ms();
        for a in accounts.iter_mut() {
            let was_target = a.id == id;
            if a.variant == target.variant {
                a.active = was_target;
            }
            if was_target {
                a.switch_count = a.switch_count.saturating_add(1);
                auth_core::push_switch_event(&mut a.switch_history, a.last_switch_at, now);
                a.last_switch_at = Some(now);
            }
        }

        self.persist(&accounts)?;
        info!(
            id = %target.id,
            name = %target.name,
            variant = %target.variant,
            "Switched Qoder active account"
        );
        Ok(target)
    }

    pub fn delete_account(&self, id: &str) -> Result<(), String> {
        let mut accounts = match self.accounts.write() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };
        let before_len = accounts.len();
        accounts.retain(|a| a.id != id);
        if accounts.len() == before_len {
            return Err(format!("找不到 ID 为 {id} 的 Qoder 账号"));
        }
        self.persist(&accounts)
    }

    pub fn set_disabled(&self, id: &str, disabled: Option<bool>) -> Result<Value, String> {
        let mut accounts = match self.accounts.write() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };
        let Some(account) = accounts.iter_mut().find(|a| a.id == id) else {
            return Err(format!("找不到 ID 为 {id} 的 Qoder 账号"));
        };
        account.disabled = disabled.unwrap_or(!account.disabled);
        let next = account.disabled;
        self.persist(&accounts)?;
        if !next {
            crate::terminal::clear_account_quarantine(id);
        }
        Ok(json!({
            "ok": true,
            "id": id,
            "disabled": next,
        }))
    }

    pub fn set_note(&self, id: &str, note: Option<String>) -> Result<Value, String> {
        let mut accounts = match self.accounts.write() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };
        let Some(account) = accounts.iter_mut().find(|a| a.id == id) else {
            return Err(format!("找不到 ID 为 {id} 的 Qoder 账号"));
        };
        let next = auth_core::sanitize_optional_text(note);
        account.note = next.clone();
        self.persist(&accounts)?;
        Ok(json!({
            "ok": true,
            "id": id,
            "note": next,
        }))
    }

    pub fn import_accounts(&self, list: Vec<Value>) -> Result<usize, String> {
        let mut accounts = match self.accounts.write() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };

        let now = now_ms();
        let mut imported = 0;

        for item in list {
            let user = item
                .get("user")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            let machine_id = item
                .get("machine_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if user.is_empty() || machine_id.is_empty() {
                continue;
            }

            let variant = item
                .get("variant")
                .and_then(Value::as_str)
                .unwrap_or("intl");
            let name = item
                .get("name")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("导入的 Qoder 账号");
            let email = item
                .get("email")
                .and_then(Value::as_str)
                .map(str::to_string);
            let username = item
                .get("username")
                .and_then(Value::as_str)
                .map(str::to_string);
            let avatar_url = item
                .get("avatar_url")
                .and_then(Value::as_str)
                .map(str::to_string);

            let id = format!("qoder-{}", short_hash(&format!("{variant}:{user}:{imported}:{now}")));
            accounts.push(QoderAccount {
                id,
                name: name.to_string(),
                email,
                username,
                avatar_url,
                variant: variant.to_string(),
                user: user.to_string(),
                machine_id: machine_id.to_string(),
                active: false,
                disabled: false,
        note: None,
                valid: true,
                needs_relogin: false,
                saved_at: now,
                switch_count: 0,
                last_switch_at: None,
                switch_history: Vec::new(),
            });
            imported += 1;
        }

        self.persist(&accounts)?;
        Ok(imported)
    }

    pub fn detect_current(&self) -> Value {
        let intl_base = self.home.join(".qoder");
        let cn_base = self.home.join(".qoder-cn");

        let intl_identity = inspect_qoder_cli_identity(&intl_base, "qodercli", false);
        let cn_identity = inspect_qoder_cli_identity(&cn_base, "qoderclicn", true);

        let accounts = match self.accounts.read() {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        };

        let intl_matched = accounts
            .iter()
            .find(|a| a.variant != "cn" && a.active)
            .map(|a| a.id.as_str());

        let cn_matched = accounts
            .iter()
            .find(|a| a.variant == "cn" && a.active)
            .map(|a| a.id.as_str());

        json!({
            "intl": {
                "installed": intl_base.join(".auth/user").exists(),
                "email": intl_identity.email,
                "username": intl_identity.username,
                "avatar_url": intl_identity.avatar_url,
                "matched_account_id": intl_matched,
            },
            "cn": {
                "installed": cn_base.join(".auth/user").exists(),
                "email": cn_identity.email,
                "username": cn_identity.username,
                "avatar_url": cn_identity.avatar_url,
                "matched_account_id": cn_matched,
            }
        })
    }

    fn persist(&self, accounts: &[QoderAccount]) -> Result<(), String> {
        crate::private_file::write_json_atomic(&self.file, accounts)
            .map_err(|e| format!("保存 Qoder 账号失败: {e}"))
    }
}

// ===== HTTP 路由 =====

#[derive(Debug, Deserialize)]
pub struct AddOrSaveQoderAccountRequest {
    #[serde(default)]
    pub save_current: bool,
    #[serde(default)]
    pub variant: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub user: Option<String>,
    #[serde(default)]
    pub machine_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateQoderAutoRequest {
    #[serde(rename = "blockInternationalAutoSwitch", default)]
    pub block_international_auto_switch: Option<bool>,
}

pub(crate) fn routes() -> axum::Router<AppState> {
    axum::Router::new()
        .route(
            "/api/auth/qoder-accounts",
            get(list_qoder_accounts).post(add_or_save_qoder_account),
        )
        .route("/api/auth/qoder-accounts/import", post(import_qoder_accounts))
        .route("/api/auth/qoder-accounts/{account_id}", delete(delete_qoder_account))
        .route("/api/auth/qoder-accounts/{account_id}/switch", put(switch_qoder_account))
        .route(
            "/api/auth/qoder-accounts/{account_id}/disabled",
            put(set_qoder_account_disabled),
        )
        .route(
            "/api/auth/qoder-accounts/{account_id}/note",
            put(set_qoder_account_note),
        )
        .route("/api/auth/qoder-accounts/detect-current", post(detect_current_qoder_account))
        .route("/api/auth/qoder-auto", get(get_qoder_auto).put(update_qoder_auto))
}

async fn list_qoder_accounts(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    Ok(Json(json!({
        "accounts": state.qoder_manager.list_accounts(),
        "blockInternationalAutoSwitch": state.qoder_manager.block_international_auto_switch(),
    })))
}

async fn add_or_save_qoder_account(
    State(state): State<AppState>,
    Json(payload): Json<AddOrSaveQoderAccountRequest>,
) -> ApiResult<Json<Value>> {
    if payload.save_current {
        let manager = state.qoder_manager.clone();
        let name = payload.name.clone();
        let variant = payload.variant.clone();
        let saved = tokio::task::spawn_blocking(move || {
            manager.save_current(name.as_deref(), variant.as_deref())
        })
        .await
        .map_err(|error| AppError::internal(format!("保存 Qoder 账号任务失败: {error}")))?
        .map_err(AppError::bad_request)?;
        return Ok(Json(json!({"success": true, "account": saved})));
    }

    let user = payload.user.unwrap_or_default().trim().to_string();
    let machine_id = payload.machine_id.unwrap_or_default().trim().to_string();
    if user.is_empty() || machine_id.is_empty() {
        return Err(AppError::bad_request("手动添加 Qoder 账号必须包含 user 与 machine_id 凭据"));
    }

    let variant = payload.variant.unwrap_or_else(|| "intl".into());
    let now = now_ms();
    let name = payload.name.unwrap_or_else(|| "Qoder 账号".into());
    let id = format!("qoder-{}", short_hash(&format!("{variant}:{user}:{now}")));

    let account = QoderAccount {
        id,
        name,
        email: None,
        username: None,
        avatar_url: None,
        variant,
        user,
        machine_id,
        active: false,
        disabled: false,
        note: None,
        valid: true,
        needs_relogin: false,
        saved_at: now,
        switch_count: 0,
        last_switch_at: None,
        switch_history: Vec::new(),
    };

    let mut accounts = match state.qoder_manager.accounts.write() {
        Ok(guard) => guard,
        Err(poison) => poison.into_inner(),
    };
    accounts.push(account.clone());
    state
        .qoder_manager
        .persist(&accounts)
        .map_err(AppError::bad_request)?;

    Ok(Json(json!({"success": true, "account": account})))
}

async fn import_qoder_accounts(
    State(state): State<AppState>,
    Json(payload): Json<Value>,
) -> ApiResult<Json<Value>> {
    let items = if let Some(arr) = payload.as_array() {
        arr.clone()
    } else if let Some(arr) = payload.get("accounts").and_then(Value::as_array) {
        arr.clone()
    } else {
        return Err(AppError::bad_request("导入数据必须是账号数组格式"));
    };

    let count = state
        .qoder_manager
        .import_accounts(items)
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({"success": true, "imported": count})))
}

async fn delete_qoder_account(
    State(state): State<AppState>,
    AxumPath(account_id): AxumPath<String>,
) -> ApiResult<Json<Value>> {
    state
        .qoder_manager
        .delete_account(&account_id)
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({"success": true})))
}

async fn set_qoder_account_disabled(
    State(state): State<AppState>,
    AxumPath(account_id): AxumPath<String>,
    payload: Option<Json<crate::auth::SetPresetDisabledRequest>>,
) -> ApiResult<Json<Value>> {
    let disabled = payload.and_then(|body| body.0.disabled);
    state
        .qoder_manager
        .set_disabled(account_id.trim(), disabled)
        .map(Json)
        .map_err(AppError::bad_request)
}

async fn set_qoder_account_note(
    State(state): State<AppState>,
    AxumPath(account_id): AxumPath<String>,
    payload: Option<Json<crate::auth::SetPresetNoteRequest>>,
) -> ApiResult<Json<Value>> {
    let note = payload.and_then(|body| body.0.note);
    state
        .qoder_manager
        .set_note(account_id.trim(), note)
        .map(Json)
        .map_err(AppError::bad_request)
}

async fn switch_qoder_account(
    State(state): State<AppState>,
    AxumPath(account_id): AxumPath<String>,
) -> ApiResult<Json<Value>> {
    let switched = state
        .qoder_manager
        .switch_account(&account_id)
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({"success": true, "account": switched})))
}

async fn detect_current_qoder_account(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    let manager = state.qoder_manager.clone();
    let detected = tokio::task::spawn_blocking(move || manager.detect_current())
        .await
        .map_err(|error| AppError::internal(format!("探测 Qoder 账号任务失败: {error}")))?;
    Ok(Json(detected))
}

async fn get_qoder_auto(State(state): State<AppState>) -> ApiResult<Json<Value>> {
    Ok(Json(json!({
        "blockInternationalAutoSwitch": state.qoder_manager.block_international_auto_switch(),
    })))
}

async fn update_qoder_auto(
    State(state): State<AppState>,
    Json(payload): Json<UpdateQoderAutoRequest>,
) -> ApiResult<Json<Value>> {
    if let Some(block) = payload.block_international_auto_switch {
        state
            .qoder_manager
            .set_block_international_auto_switch(block);
    }
    Ok(Json(json!({
        "success": true,
        "blockInternationalAutoSwitch": state.qoder_manager.block_international_auto_switch(),
    })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unique_test_dir(prefix: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("{prefix}-{}", rand::random::<u128>()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn qoder_manager_save_switch_delete_lifecycle() {
        let temp = unique_test_dir("webclx-qoder-test");
        let app_dir = temp.join("app");
        let home = temp.join("home");
        fs::create_dir_all(&app_dir).unwrap();

        // Create mock .qoder/.auth
        let qoder_auth = home.join(".qoder/.auth");
        fs::create_dir_all(&qoder_auth).unwrap();
        fs::write(qoder_auth.join("user"), "mock-user-token-1").unwrap();
        fs::write(qoder_auth.join("machine_id"), "mock-machine-id-1").unwrap();

        let manager = QoderManager::load(app_dir.clone(), home.clone());
        let accounts = manager.list_accounts();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0]["active"], true);
        assert_eq!(accounts[0]["variant"], "intl");

        // Save another account
        fs::write(qoder_auth.join("user"), "mock-user-token-2").unwrap();
        fs::write(qoder_auth.join("machine_id"), "mock-machine-id-2").unwrap();
        let saved2 = manager
            .save_current(Some("Account 2"), Some("intl"))
            .unwrap();
        assert_eq!(saved2.name, "Account 2");
        assert_eq!(saved2.active, true);

        let list = manager.list_accounts();
        assert_eq!(list.len(), 2);
        // Original account is now inactive
        assert_eq!(list.iter().find(|a| a["name"] == "Account 2").unwrap()["active"], true);
        assert_eq!(list.iter().find(|a| a["id"] == accounts[0]["id"]).unwrap()["active"], false);

        // Switch back to account 1
        let first_id = accounts[0]["id"].as_str().unwrap();
        manager.switch_account(first_id).unwrap();
        assert_eq!(fs::read_to_string(qoder_auth.join("user")).unwrap(), "mock-user-token-1");
        assert_eq!(fs::read_to_string(qoder_auth.join("machine_id")).unwrap(), "mock-machine-id-1");

        // Delete account 2
        manager.delete_account(&saved2.id).unwrap();
        assert_eq!(manager.list_accounts().len(), 1);
        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn qoder_manager_supports_cn_variant() {
        let temp = unique_test_dir("webclx-qoder-cn-test");
        let app_dir = temp.join("app");
        let home = temp.join("home");
        fs::create_dir_all(&app_dir).unwrap();

        let cn_auth = home.join(".qoder-cn/.auth");
        fs::create_dir_all(&cn_auth).unwrap();
        fs::write(cn_auth.join("user"), "cn-user-token").unwrap();
        fs::write(cn_auth.join("machine_id"), "cn-machine-id").unwrap();

        let manager = QoderManager::load(app_dir, home.clone());
        let list = manager.list_accounts();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["variant"], "cn");

        // Switching writes to .qoder-cn
        fs::write(cn_auth.join("user"), "modified").unwrap();
        manager
            .switch_account(list[0]["id"].as_str().unwrap())
            .unwrap();
        assert_eq!(fs::read_to_string(cn_auth.join("user")).unwrap(), "cn-user-token");
        let _ = fs::remove_dir_all(&temp);
    }

    #[cfg(unix)]
    #[test]
    fn qoder_accounts_and_auth_files_enforce_0600_and_tighten_legacy_0644() {
        use std::os::unix::fs::PermissionsExt;

        let temp = unique_test_dir("webclx-qoder-mode-test");
        let app_dir = temp.join("app");
        let home = temp.join("home");
        fs::create_dir_all(&app_dir).unwrap();

        let qoder_auth = home.join(".qoder/.auth");
        fs::create_dir_all(&qoder_auth).unwrap();
        fs::write(qoder_auth.join("user"), "mode-user").unwrap();
        fs::write(qoder_auth.join("machine_id"), "mode-machine").unwrap();

        let legacy_accounts = app_dir.join("webclx-qoder-accounts.json");
        fs::write(&legacy_accounts, b"[]").unwrap();
        fs::set_permissions(&legacy_accounts, fs::Permissions::from_mode(0o644)).unwrap();

        let manager = QoderManager::load(app_dir, home);
        assert_eq!(fs::metadata(&legacy_accounts).unwrap().permissions().mode() & 0o777, 0o600);

        let list = manager.list_accounts();
        manager
            .switch_account(list[0]["id"].as_str().unwrap())
            .unwrap();
        assert_eq!(fs::metadata(&legacy_accounts).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(
            fs::metadata(qoder_auth.join("user"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            fs::metadata(qoder_auth.join("machine_id"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn qoder_set_disabled_updates_state_and_usability() {
        let temp =
            std::env::temp_dir().join(format!("webclx-qoder-disabled-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp);
        let app_dir = temp.join("app");
        let home = temp.join("home");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&home).unwrap();

        let manager = QoderManager::load(app_dir, home);
        let imported = manager
            .import_accounts(vec![json!({
                "id": "q-test-1",
                "name": "Q1",
                "variant": "cn",
                "user": "u1",
                "machine_id": "m1",
            })])
            .unwrap();
        assert_eq!(imported, 1);
        let list = manager.list_accounts();
        let id = list[0]["id"].as_str().unwrap().to_string();
        assert!(manager.is_usable(&id));

        let res = manager.set_disabled(&id, Some(true)).unwrap();
        assert_eq!(res["disabled"], json!(true));
        assert!(!manager.is_usable(&id));
        assert_eq!(manager.list_accounts()[0]["disabled"], json!(true));

        let res2 = manager.set_disabled(&id, Some(false)).unwrap();
        assert_eq!(res2["disabled"], json!(false));
        assert!(manager.is_usable(&id));

        let _ = fs::remove_dir_all(&temp);
    }

    #[test]
    fn qoder_set_note_persists_and_clears() {
        let temp = std::env::temp_dir().join(format!("webclx-qoder-note-{}", std::process::id()));
        let _ = fs::remove_dir_all(&temp);
        let app_dir = temp.join("app");
        let home = temp.join("home");
        fs::create_dir_all(&app_dir).unwrap();
        fs::create_dir_all(&home).unwrap();

        let manager = QoderManager::load(app_dir.clone(), home.clone());
        manager
            .import_accounts(vec![json!({
                "id": "q-note-1",
                "name": "Q1",
                "variant": "cn",
                "user": "u1",
                "machine_id": "m1",
            })])
            .unwrap();
        let id = manager.list_accounts()[0]["id"].as_str().unwrap().to_string();

        let res = manager.set_note(&id, Some("  备用 Qoder  ".into())).unwrap();
        assert_eq!(res["note"], json!("备用 Qoder"));
        assert_eq!(
            QoderManager::load(app_dir.clone(), home.clone()).list_accounts()[0]["note"],
            json!("备用 Qoder")
        );

        let cleared = manager.set_note(&id, Some("".into())).unwrap();
        assert!(cleared["note"].is_null());

        let _ = fs::remove_dir_all(&temp);
    }
}
