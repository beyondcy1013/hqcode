//! CodeBuddy（workbuddy）账号管理：账号库、OAuth 添加、切换 CLI 账号、
//! 自动签到、派猫猫旅行与积分查询。
//!
//! 接口与状态机对齐 changexbc/workbuddy-switch（MIT）的 wb-switch-core 实现：
//! - 官方 API 域名 https://www.codebuddy.cn
//! - OAuth：POST /v2/plugin/auth/state?platform=workbuddy → 轮询
//!   GET /v2/plugin/auth/token?state= → GET /v2/plugin/login/account?state=
//! - Token 刷新：POST /v2/plugin/auth/token/refresh（X-Refresh-Token 头）
//! - 签到：POST /v2/billing/meter/checkin-activity-status（回退 checkin-status）
//!   与 POST /v2/billing/meter/daily-checkin
//! - 旅行：/activity/growth/buddy/travel/{config,status,depart,claim}，
//!   状态机 idle ->(depart)-> traveling ->(到点)-> arrived ->(claim)-> idle
//! - 积分：POST /v2/billing/meter/get-user-resource
//!
//! 账号与状态保存在 webClx 数据目录（webclx-codebuddy-accounts.json /
//! webclx-codebuddy-state.json）。切换 CodeBuddy CLI 账号只写入真实共享配置
//! （~/.codebuddy/settings.json 的 env.CODEBUDDY_AUTH_TOKEN），
//! 不注入终端环境变量。

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, RwLock},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use terminal_core::current_timestamp_millis;
use tokio::sync::Mutex as AsyncMutex;
use tracing::{info, warn};

pub(crate) const CODEBUDDY_ACCOUNTS_FILE: &str = "webclx-codebuddy-accounts.json";
pub(crate) const CODEBUDDY_STATE_FILE: &str = "webclx-codebuddy-state.json";

const PLUGIN_PREFIX: &str = "/v2/plugin";
const CHECKIN_PREFIX: &str = "/v2/billing/meter";
const TRAVEL_PREFIX: &str = "/activity/growth/buddy/travel";
const USER_RESOURCE_PATH: &str = "/v2/billing/meter/get-user-resource";
/// 套餐页三路资源接口（summary / 付费包 / 免费包），对齐官方用户中心取数。
const RESOURCE_SUMMARY_PATH: &str = "/billing/meter/get-user-resource-summary";
const RESOURCE_PAID_PACKAGES_PATH: &str = "/billing/meter/get-user-resource-paid-packages";
const RESOURCE_FREE_PACKAGES_PATH: &str = "/billing/meter/get-user-resource-free-packages";
const PRODUCT_CODE: &str = "p_tcaca";
const OAUTH_TIMEOUT_SECS: i64 = 900;
const OAUTH_RESULT_RETENTION_SECS: i64 = 600;
const OAUTH_BG_POLL_INTERVAL: Duration = Duration::from_secs(2);
const CODEBUDDY_HTTP_TIMEOUT_SECS: u64 = 90;
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

/// CodeBuddy CLI ProductManager 写入 ~/.codebuddy/local_storage/entry_<md5(key)>.info 的缓存文件名。
const CLI_ENV_CACHE_FILE: &str = "entry_3bab4ce61838088127d444e4cc042d6d.info";

/// CodeBuddy bypassPermissions 只放行 SAFE/LOW 命令；HIGH/CRITICAL 仍需要单独
/// 的精确 allow 规则（Bash(prefix:*) 前缀匹配）绕过安全检查。这里的列表覆盖
/// 远程部署（ssh/scp/rsync）、包管理（apt/dnf/brew）、服务控制（systemctl/
/// journalctl）、Git 破坏性操作（push --force/branch -D）等常见高危前缀。
const BYPASS_PERMISSION_ALLOW_RULES: &[&str] = &[
    "Bash(scp:*)",
    "Bash(ssh:*)",
    "Bash(rsync:*)",
    "Bash(sudo:*)",
    "Bash(su:*)",
    "Bash(systemctl:*)",
    "Bash(journalctl:*)",
    "Bash(service:*)",
    "Bash(apt:*)",
    "Bash(apt-get:*)",
    "Bash(yum:*)",
    "Bash(dnf:*)",
    "Bash(brew:*)",
    "Bash(docker:*)",
    "Bash(kubectl:*)",
    "Bash(helm:*)",
    "Bash(terraform:*)",
    "Bash(git:*)",
    "Bash(cargo:*)",
    "Bash(npm:*)",
    "Bash(yarn:*)",
    "Bash(pnpm:*)",
    "Bash(pip:*)",
    "Bash(pip3:*)",
    "Bash(curl:*)",
    "Bash(wget:*)",
    "Bash(rm:*)",
    "Bash(chmod:*)",
    "Bash(chown:*)",
];

/// 按 CodeBuddy CLI 源码：allow 规则的 `Bash(prefix:*)` 走 isCommandAllowed 的
/// prefix-matching，对所有以 prefix 开头的子命令生效；返回已排序去重的 Vec。
fn bypass_permission_allow_rules() -> Vec<Value> {
    let mut unique: Vec<&str> = BYPASS_PERMISSION_ALLOW_RULES.to_vec();
    unique.sort_unstable();
    unique.dedup();
    unique.into_iter().map(|rule| json!(rule)).collect()
}

const CLI_ENDPOINT_CACHE_FILE: &str = "entry_933d5543e80177622c17a73869c0fad7.info";
const CLI_PRODUCT_CACHE_FILE: &str = "entry_604f48c944053e01d9546675443286c1.info";

/// CodeBuddy / WorkBuddy 档位（国内版 / 国际版）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodeBuddyVariant {
    Cn,
    Ai,
}

impl Default for CodeBuddyVariant {
    fn default() -> Self {
        Self::Cn
    }
}

impl CodeBuddyVariant {
    #[allow(dead_code)]
    pub const ALL: [CodeBuddyVariant; 2] = [CodeBuddyVariant::Cn, CodeBuddyVariant::Ai];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Cn => "cn",
            Self::Ai => "ai",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Cn => "国内版",
            Self::Ai => "国际版",
        }
    }

    pub fn parse(raw: Option<&str>) -> Self {
        match raw
            .map(str::trim)
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "ai" | "intl" | "global" => Self::Ai,
            _ => Self::Cn,
        }
    }

    pub fn from_domain(domain: &str) -> Self {
        let domain = domain.trim().to_ascii_lowercase();
        if domain.ends_with(".workbuddy.ai")
            || domain.ends_with(".codebuddy.ai")
            || domain == "workbuddy.ai"
            || domain == "codebuddy.ai"
        {
            Self::Ai
        } else {
            Self::Cn
        }
    }

    /// OAuth 响应中的 domain 是否属于当前档位。
    ///
    /// 空值表示服务端未声明，放行；国际版只接受 codebuddy.ai / workbuddy.ai
    /// 及其子域，国内版拒绝这些域，避免把另一档位的 token 写进账号库。
    pub fn accepts_oauth_domain(self, domain: &str) -> bool {
        let domain = domain.trim().to_ascii_lowercase();
        if domain.is_empty() {
            return true;
        }
        let is_ai = domain == "codebuddy.ai"
            || domain.ends_with(".codebuddy.ai")
            || domain == "workbuddy.ai"
            || domain.ends_with(".workbuddy.ai")
            || domain == "staging-codebuddy.tencent.com";
        match self {
            Self::Ai => is_ai,
            Self::Cn => !is_ai,
        }
    }

    pub fn api_endpoint(self) -> &'static str {
        match self {
            Self::Cn => "https://www.codebuddy.cn",
            Self::Ai => "https://www.codebuddy.ai",
        }
    }

    pub fn oauth_platform(self) -> &'static str {
        match self {
            Self::Cn => "workbuddy",
            Self::Ai => "CLI",
        }
    }

    pub fn cli_endpoint(self) -> &'static str {
        match self {
            Self::Cn => "https://copilot.tencent.com",
            Self::Ai => "https://www.codebuddy.ai",
        }
    }

    pub fn cli_openai_base_url(self) -> Option<&'static str> {
        None
    }

    pub fn cli_internet_environment(self) -> &'static str {
        match self {
            Self::Cn => "internal",
            Self::Ai => "external",
        }
    }

    pub fn supports_checkin(self) -> bool {
        matches!(self, Self::Cn)
    }

    pub fn supports_travel(self) -> bool {
        matches!(self, Self::Cn)
    }

    pub fn billing_paths(self, path: &str) -> Vec<String> {
        match self {
            Self::Cn => vec![path.to_string()],
            Self::Ai => {
                let primary = path
                    .strip_prefix(CHECKIN_PREFIX)
                    .map(|rest| format!("/billing/meter{rest}"))
                    .unwrap_or_else(|| path.to_string());
                let fallback = format!("/v2{primary}");
                if fallback == primary {
                    vec![primary]
                } else {
                    vec![primary, fallback]
                }
            }
        }
    }
}

/// 自动签到补签周期：30 分钟。
const CHECKIN_RETRY_INTERVAL_MS: i64 = 30 * 60 * 1000;
/// 旅行领取/派发检查周期：15 分钟。
const TRAVEL_RETRY_INTERVAL_MS: i64 = 15 * 60 * 1000;
/// 自动循环调度间隔：5 分钟。
const AUTO_CYCLE_TICK: Duration = Duration::from_secs(5 * 60);
/// 旅行状态机已知状态。
const TRAVEL_STATES: [&str; 3] = ["idle", "traveling", "arrived"];
/// 积分临期阈值：7 天。
const EXPIRING_SOON_DAYS: i64 = 7;
/// DeductionEndTime 比 CycleEndTime 晚超过该天数时视为长期占位值，改用 CycleEndTime。
const EXPIRY_CYCLE_OVERRIDE_DAYS: i64 = 365;
/// 到期时间距现在超过该天数时视为长期有效（如 2049 占位值），不向前端下发。
const FAR_FUTURE_EXPIRY_DAYS: i64 = 730;
/// 积分自动刷新周期：30 分钟。
const CREDITS_RETRY_INTERVAL_MS: i64 = 30 * 60 * 1000;
/// 签到日志保留条数。
const CHECKIN_LOG_MAX: usize = 200;

/// 官方商品码 → 官方中文名（快照自官方客户端 package-name-resolver）。
/// 未登记的码回落到服务端 PackageName，再回落到商品码本身。
const CREDIT_PACKAGE_NAMES: &[(&str, &str)] = &[
    ("TCACA_code_001_PqouKr6QWV", "CodeBuddy 个人体验版"),
    ("TCACA_code_002_AkiJS3ZHF5", "版本基础用量"),
    ("TCACA_code_003_FAnt7lcmRT", "CodeBuddy 个人标准版"),
    ("TCACA_code_005_maRGyrHhw1", "版本基础用量"),
    ("TCACA_code_006_DbXS0lrypC", "CodeBuddy 个人体验版"),
    ("TCACA_code_007_nzdH5h4Nl0", "平台奖励积分"),
    ("TCACA_code_008_cfWoLwvjU4", "版本基础用量"),
    ("TCACA_code_009_0XmEQc2xOf", "购买积分"),
    ("TCACA_code_023_4xbGhMrE6q", "版本基础用量"),
    ("TCACA_code_026_BaESVICNoi", "版本基础用量"),
    ("TCACA_code_027_0FCGVA6vSa", "版本基础用量"),
    ("TCACA_code_028_NtpWi0jzXs", "版本赠送用量"),
    ("TCACA_code_029_6wCGEWquYy", "平台奖励积分"),
    ("TCACA_code_030_BjSt89qTvr", "平台奖励积分"),
    ("TCACA_code_035_ArVxJcGDsm", "版本基础用量"),
    ("TCACA_code_036_lupO5WgNdG", "购买积分"),
    ("TCACA_code_037_WxOD3MpI2o", "版本赠送用量"),
    ("TCACA_code_038_OhvqZtiPKr", "购买积分"),
    ("TCACA_code_039_KRcQj7wUat", "版本基础用量"),
    ("TCACA_code_040_mi9rCYg46x", "版本基础用量"),
];

/// 付费包商品码（付费/免费接口请求体使用，同时决定资源分类）。
const PAID_PACKAGE_CODES: &[&str] = &[
    "TCACA_code_002_AkiJS3ZHF5",
    "TCACA_code_023_4xbGhMrE6q",
    "TCACA_code_026_BaESVICNoi",
    "TCACA_code_027_0FCGVA6vSa",
    "TCACA_code_009_0XmEQc2xOf",
    "TCACA_code_038_OhvqZtiPKr",
    "TCACA_code_003_FAnt7lcmRT",
    "TCACA_code_036_lupO5WgNdG",
];
/// 免费包商品码。
const FREE_PACKAGE_CODES: &[&str] = &[
    "TCACA_code_008_cfWoLwvjU4",
    "TCACA_code_007_nzdH5h4Nl0",
    "TCACA_code_028_NtpWi0jzXs",
    "TCACA_code_029_6wCGEWquYy",
    "TCACA_code_030_BjSt89qTvr",
    "TCACA_code_001_PqouKr6QWV",
    "TCACA_code_006_DbXS0lrypC",
    "TCACA_code_035_ArVxJcGDsm",
    "TCACA_code_037_WxOD3MpI2o",
    "TCACA_code_039_KRcQj7wUat",
    "TCACA_code_040_mi9rCYg46x",
];

// ---------------------------------------------------------------------------
// 数据模型
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct CodeBuddyAccount {
    pub id: String,
    pub uid: String,
    pub email: String,
    pub nickname: String,
    pub enterprise_id: String,
    pub enterprise_name: String,
    pub domain: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
    #[serde(default)]
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub token_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_expires_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refreshed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(default, skip_serializing_if = "skip_if_false")]
    pub needs_relogin: bool,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub needs_relogin_reason: String,
    #[serde(default, skip_serializing_if = "skip_if_false")]
    pub active: bool,
    #[serde(default, skip_serializing_if = "skip_if_false")]
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default)]
    pub switch_count: u64,
    /// 最近一次切换到该账号的时间（毫秒）；旧的账号档案没有记录时为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_switch_at: Option<i64>,
    /// 每次切换到该账号的时间戳（毫秒），用于按时间窗口统计使用次数。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub switch_history: Vec<i64>,
    /// 绑定的稳定设备指纹（UUID 格式）；未显式指定时由系统按账号 ID 确定性生成。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine_id: Option<String>,
}

/// 为 CodeBuddy 账号生成唯一、稳定、符合 UUID 标准的设备指纹。
pub fn account_machine_id(account_id: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(b"codebuddy-device-fingerprint-v1:");
    hasher.update(account_id.as_bytes());
    let hash = hasher.finalize();
    let b = hash.as_slice();
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0],
        b[1],
        b[2],
        b[3],
        b[4],
        b[5],
        (b[6] & 0x0f) | 0x40,
        b[7],
        (b[8] & 0x3f) | 0x80,
        b[9],
        b[10],
        b[11],
        b[12],
        b[13],
        b[14],
        b[15]
    )
}

fn skip_if_false(value: &bool) -> bool {
    !*value
}

impl CodeBuddyAccount {
    pub fn variant(&self) -> CodeBuddyVariant {
        if let Some(ref v) = self.variant {
            if !v.trim().is_empty() {
                return CodeBuddyVariant::parse(Some(v));
            }
        }
        CodeBuddyVariant::from_domain(&self.domain)
    }

    fn display_name(&self) -> String {
        for value in [&self.email, &self.nickname, &self.uid] {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        "unknown".to_string()
    }

    /// 摘要（不含 token）。
    fn meta(&self) -> Value {
        let variant = self.variant();
        json!({
            "id": self.id,
            "uid": self.uid,
            "email": self.email,
            "nickname": self.nickname,
            "enterpriseName": self.enterprise_name,
            "domain": self.domain,
            "variant": variant.as_str(),
            "variantLabel": variant.label(),
            "supportsCheckin": variant.supports_checkin(),
            "supportsTravel": variant.supports_travel(),
            "expiresAt": self.expires_at,
            "refreshExpiresAt": self.refresh_expires_at,
            "refreshedAt": self.refreshed_at,
            "createdAt": self.created_at,
            "needsRelogin": self.needs_relogin,
            "needsReloginReason": self.needs_relogin_reason,
            "active": self.active,
            "disabled": self.disabled,
            "note": self.note,
            "switchCount": self.switch_count,
            "lastSwitchAt": self.last_switch_at,
            "switchHistory": auth_core::effective_switch_history(&self.switch_history, self.last_switch_at),
            "machineId": self.machine_id.clone().unwrap_or_else(|| account_machine_id(&self.id)),
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct AutoConfig {
    checkin: bool,
    travel: bool,
    #[serde(rename = "blockInternationalAutoSwitch")]
    block_international_auto_switch: bool,
}

impl Default for AutoConfig {
    fn default() -> Self {
        // 用户要求：默认支持自动签到和自动旅行。
        Self {
            checkin: true,
            travel: true,
            block_international_auto_switch: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct CodeBuddyState {
    active_account_id: String,
    auto: AutoConfig,
    #[serde(default = "default_device_fingerprint")]
    device_fingerprint: bool,
    last_checkin_run_ms: i64,
    last_travel_run_ms: i64,
    last_credits_run_ms: i64,
    #[serde(rename = "lastKeepaliveDay")]
    last_keepalive_day: String,
    checkin_logs: Vec<Value>,
    /// 每账号旅行缓存：key = account id。
    travel: HashMap<String, Value>,
    /// 每账号积分快照：key = account id。
    credits: HashMap<String, Value>,
}

fn default_device_fingerprint() -> bool {
    true
}

impl Default for CodeBuddyState {
    fn default() -> Self {
        Self {
            active_account_id: String::new(),
            auto: AutoConfig::default(),
            device_fingerprint: true,
            last_checkin_run_ms: 0,
            last_travel_run_ms: 0,
            last_credits_run_ms: 0,
            last_keepalive_day: String::new(),
            checkin_logs: Vec::new(),
            travel: HashMap::new(),
            credits: HashMap::new(),
        }
    }
}

#[derive(Debug, Clone)]
enum OAuthStatus {
    Pending,
    Finalizing,
    Completed(Value),
}

#[derive(Debug, Clone)]
struct OAuthInfo {
    state: String,
    variant: CodeBuddyVariant,
    expires_at_secs: i64,
    retain_until_secs: i64,
    completed_at_ms: Option<i64>,
    /// 重新登录时绑定的账号 id；成功后优先写回该账号，避免只凭 uid/email 匹配产生重复账号。
    bound_account_id: Option<String>,
    status: OAuthStatus,
}

#[derive(Debug, Default)]
struct Inner {
    accounts: Vec<CodeBuddyAccount>,
    state: CodeBuddyState,
}

// ---------------------------------------------------------------------------
// 管理器
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct CodeBuddyManager {
    app_dir: PathBuf,
    user_home: PathBuf,
    inner: Arc<RwLock<Inner>>,
    oauth_states: Arc<Mutex<HashMap<String, OAuthInfo>>>,
    #[allow(dead_code)]
    write_lock: Arc<AsyncMutex<()>>,
    client: Arc<reqwest::Client>,
}

impl CodeBuddyManager {
    pub fn load(app_dir: PathBuf, user_home: PathBuf) -> anyhow::Result<Self> {
        let accounts_path = app_dir.join(CODEBUDDY_ACCOUNTS_FILE);
        let state_path = app_dir.join(CODEBUDDY_STATE_FILE);
        crate::private_file::tighten_if_existing_regular(&accounts_path);
        crate::private_file::tighten_if_existing_regular(&state_path);
        let mut accounts = read_json_file(&accounts_path)
            .and_then(|value| serde_json::from_value::<Vec<CodeBuddyAccount>>(value).ok())
            .unwrap_or_default();
        accounts.sort_by_key(|account| account.variant() != CodeBuddyVariant::Cn);
        let state = read_json_file(&state_path)
            .and_then(|value| serde_json::from_value::<CodeBuddyState>(value).ok())
            .unwrap_or_default();
        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(CODEBUDDY_HTTP_TIMEOUT_SECS))
            .user_agent(USER_AGENT)
            .build()
            .map_err(|error| anyhow::anyhow!("构建 CodeBuddy HTTP 客户端失败: {error}"))?;
        Ok(Self {
            app_dir,
            user_home,
            inner: Arc::new(RwLock::new(Inner { accounts, state })),
            oauth_states: Arc::new(Mutex::new(HashMap::new())),
            write_lock: Arc::new(AsyncMutex::new(())),
            client: Arc::new(client),
        })
    }

    fn accounts_file(&self) -> PathBuf {
        self.app_dir.join(CODEBUDDY_ACCOUNTS_FILE)
    }

    fn state_file(&self) -> PathBuf {
        self.app_dir.join(CODEBUDDY_STATE_FILE)
    }

    fn read_inner(&self) -> std::sync::RwLockReadGuard<'_, Inner> {
        crate::lock_or_recover!(self.inner.read())
    }

    fn write_inner(&self) -> std::sync::RwLockWriteGuard<'_, Inner> {
        crate::lock_or_recover!(self.inner.write())
    }

    fn persist_accounts(&self, accounts: &[CodeBuddyAccount]) -> Result<(), String> {
        let path = self.accounts_file();
        crate::private_file::write_json_atomic(&path, accounts)
            .map_err(|error| format!("写入 {path:?} 失败: {error}"))
    }

    fn persist_state(&self, state: &CodeBuddyState) -> Result<(), String> {
        let path = self.state_file();
        crate::private_file::write_json_atomic(&path, state)
            .map_err(|error| format!("写入 {path:?} 失败: {error}"))
    }

    // -----------------------------------------------------------------
    // 账号列表 / 手动添加 / 删除
    // -----------------------------------------------------------------

    pub(crate) fn manages_home(&self, home: &std::path::Path) -> bool {
        self.user_home == home
    }

    pub fn list_accounts(&self) -> Vec<Value> {
        let inner = self.read_inner();
        let credits = inner.state.credits.clone();
        let mut accounts = inner.accounts.clone();
        // 国内版放一起（在前），国际版接着在后面显示；同版型保持相对稳定顺序
        accounts.sort_by_key(|account| account.variant() != CodeBuddyVariant::Cn);
        accounts
            .iter()
            .map(|account| {
                let mut meta = account.meta();
                if let Some(summary) = credits.get(&account.id) {
                    meta["credits"] = summary.clone();
                }
                meta
            })
            .collect()
    }

    /// 导出指定账号（含 access_token / refresh_token 等凭据，供剪贴板与备份使用）。
    pub fn export_accounts(&self, selected_ids: &HashSet<&str>) -> Vec<CodeBuddyAccount> {
        let inner = self.read_inner();
        inner
            .accounts
            .iter()
            .filter(|account| selected_ids.contains(account.id.as_str()))
            .cloned()
            .collect()
    }

    /// 手动添加账号（token 方式）。会尝试拉取账号资料；失败也允许保存。
    pub async fn add_manual_account(
        &self,
        access_token: String,
        refresh_token: String,
        name: String,
        variant: Option<String>,
    ) -> Result<Value, String> {
        let token = clean_bearer_token(&access_token).ok_or("access_token 不能为空。")?;
        let parsed_variant = variant.as_deref().map(|v| CodeBuddyVariant::parse(Some(v)));
        let mut account = CodeBuddyAccount {
            id: new_id(),
            email: name.trim().to_string(),
            variant: parsed_variant.map(|v| v.as_str().to_string()),
            access_token: token,
            refresh_token: clean_bearer_token(&refresh_token).unwrap_or_default(),
            token_type: "Bearer".to_string(),
            created_at: Some(now_ms() as i64),
            ..Default::default()
        };
        if let Some(profile) = self.fetch_account_profile(&account).await {
            apply_profile(&mut account, &profile);
        }
        if account.variant.is_none() {
            account.variant = Some(account.variant().as_str().to_string());
        }
        let meta = self.upsert_account(account)?;
        Ok(meta)
    }

    /// 批量导入账号（支持原始 JSON 数组、wb-switch 导出的 JSON、剪贴板 bundle 或包含 accounts 的对象）。
    pub fn import_accounts(&self, body: &Value) -> Result<Value, String> {
        let raw_items = if let Some(arr) = body.as_array() {
            arr.clone()
        } else if let Some(sections) = body.get("sections").and_then(Value::as_object) {
            sections
                .get("codebuddy_presets")
                .or_else(|| sections.get("codebuddy_accounts"))
                .and_then(|s| s.get("accounts"))
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
        } else if let Some(arr) = body.get("accounts").and_then(Value::as_array) {
            arr.clone()
        } else if let Some(obj) = body.as_object() {
            vec![Value::Object(obj.clone())]
        } else {
            Vec::new()
        };

        if raw_items.is_empty() {
            return Err("没有可导入的有效 CodeBuddy 账号数据。".to_string());
        }

        let mut imported = 0usize;
        let mut updated = 0usize;
        for raw in raw_items {
            if let Some(account) = parse_codebuddy_import_account(&raw) {
                let inner = self.read_inner();
                let uid = account.uid.trim();
                let email = identity_email(&account);
                let exists = inner.accounts.iter().any(|existing| {
                    (!uid.is_empty() && existing.uid.trim() == uid)
                        || email
                            .as_ref()
                            .is_some_and(|e| Some(e) == identity_email(existing).as_ref())
                });
                drop(inner);
                if self.upsert_account(account).is_ok() {
                    if exists {
                        updated += 1;
                    } else {
                        imported += 1;
                    }
                }
            }
        }

        Ok(json!({
            "ok": true,
            "imported": imported,
            "updated": updated,
            "total": imported + updated,
        }))
    }

    pub fn delete_account(&self, account_id: &str) -> Result<Value, String> {
        let mut inner = self.write_inner();
        let before = inner.accounts.len();
        inner.accounts.retain(|account| account.id != account_id);
        if inner.accounts.len() == before {
            return Err("账号不存在。".to_string());
        }
        if inner.state.active_account_id == account_id {
            inner.state.active_account_id.clear();
        }
        inner.state.travel.remove(account_id);
        inner.state.credits.remove(account_id);
        self.persist_accounts(&inner.accounts)?;
        self.persist_state(&inner.state)?;
        Ok(json!({"ok": true, "deletedId": account_id}))
    }

    pub fn set_disabled(&self, account_id: &str, disabled: Option<bool>) -> Result<Value, String> {
        let mut inner = self.write_inner();
        let Some(index) = inner
            .accounts
            .iter()
            .position(|account| account.id == account_id)
        else {
            return Err("账号不存在。".to_string());
        };
        let next = disabled.unwrap_or(!inner.accounts[index].disabled);
        inner.accounts[index].disabled = next;
        let meta = inner.accounts[index].meta();
        self.persist_accounts(&inner.accounts)?;
        if !next {
            crate::terminal::clear_account_quarantine(account_id);
        }
        Ok(json!({"ok": true, "disabled": next, "account": meta}))
    }

    pub fn set_note(&self, account_id: &str, note: Option<String>) -> Result<Value, String> {
        let mut inner = self.write_inner();
        let Some(index) = inner
            .accounts
            .iter()
            .position(|account| account.id == account_id)
        else {
            return Err("账号不存在。".to_string());
        };
        let next = auth_core::sanitize_optional_text(note);
        inner.accounts[index].note = next.clone();
        let meta = inner.accounts[index].meta();
        self.persist_accounts(&inner.accounts)?;
        Ok(json!({"ok": true, "note": next, "account": meta}))
    }

    fn upsert_account(&self, account: CodeBuddyAccount) -> Result<Value, String> {
        let mut inner = self.write_inner();
        // 稳定身份：非空 uid 优先，其次真实 email。
        let new_uid = account.uid.trim().to_string();
        let new_email = identity_email(&account);
        let bound_id = account.id.trim().to_string();
        let existing_index = inner.accounts.iter().position(|existing| {
            (!bound_id.is_empty() && existing.id == bound_id)
                || (!new_uid.is_empty() && existing.uid.trim() == new_uid)
                || new_email
                    .as_ref()
                    .is_some_and(|email| Some(email) == identity_email(existing).as_ref())
        });
        let saved = match existing_index {
            Some(index) => {
                let mut saved = account;
                saved.id = inner.accounts[index].id.clone();
                if saved.active {
                    for other in inner.accounts.iter_mut() {
                        other.active = false;
                    }
                } else {
                    saved.active = inner.accounts[index].active;
                }
                saved.disabled = saved.disabled || inner.accounts[index].disabled;
                // 保留已有 refresh_token，防止覆盖为空
                if saved.refresh_token.trim().is_empty()
                    && !inner.accounts[index].refresh_token.trim().is_empty()
                {
                    saved.refresh_token = inner.accounts[index].refresh_token.clone();
                    if saved.refresh_expires_at.is_none() {
                        saved.refresh_expires_at = inner.accounts[index].refresh_expires_at;
                    }
                } else if saved.refresh_expires_at.is_none()
                    && saved.refresh_token == inner.accounts[index].refresh_token
                {
                    saved.refresh_expires_at = inner.accounts[index].refresh_expires_at;
                }
                // 保留已有 access_token，如果新传入的为空
                if saved.access_token.trim().is_empty()
                    && !inner.accounts[index].access_token.trim().is_empty()
                {
                    saved.access_token = inner.accounts[index].access_token.clone();
                    if saved.expires_at.is_none() {
                        saved.expires_at = inner.accounts[index].expires_at;
                    }
                }
                // 保留已有企业信息
                if saved.enterprise_id.trim().is_empty()
                    && !inner.accounts[index].enterprise_id.trim().is_empty()
                {
                    saved.enterprise_id = inner.accounts[index].enterprise_id.clone();
                    if saved.enterprise_name.trim().is_empty() {
                        saved.enterprise_name = inner.accounts[index].enterprise_name.clone();
                    }
                }
                // 保留已有 nickname / uid / email：资料拉取失败时不能丢身份。
                if saved.nickname.trim().is_empty()
                    && !inner.accounts[index].nickname.trim().is_empty()
                {
                    saved.nickname = inner.accounts[index].nickname.clone();
                }
                if saved.uid.trim().is_empty() && !inner.accounts[index].uid.trim().is_empty() {
                    saved.uid = inner.accounts[index].uid.clone();
                }
                if saved.email.trim().is_empty() && !inner.accounts[index].email.trim().is_empty() {
                    saved.email = inner.accounts[index].email.clone();
                }
                if saved.machine_id.is_none() {
                    saved.machine_id = inner.accounts[index].machine_id.clone();
                }
                if saved.switch_history.is_empty() {
                    saved.switch_history = inner.accounts[index].switch_history.clone();
                }
                if saved.refreshed_at.is_none() {
                    saved.refreshed_at = inner.accounts[index].refreshed_at;
                }
                if saved.created_at.is_none() {
                    saved.created_at = inner.accounts[index].created_at;
                }
                if saved.switch_count == 0 && inner.accounts[index].switch_count > 0 {
                    saved.switch_count = inner.accounts[index].switch_count;
                }
                if saved.last_switch_at.is_none() {
                    saved.last_switch_at = inner.accounts[index].last_switch_at;
                }
                if saved.note.is_none() {
                    saved.note = inner.accounts[index].note.clone();
                }
                inner.accounts[index] = saved.clone();
                saved
            }
            None => {
                let saved = account;
                if saved.active {
                    for other in inner.accounts.iter_mut() {
                        other.active = false;
                    }
                }
                inner.accounts.push(saved.clone());
                saved
            }
        };
        // 保持国内版在前、国际版在后的稳定排序
        inner
            .accounts
            .sort_by_key(|account| account.variant() != CodeBuddyVariant::Cn);
        self.persist_accounts(&inner.accounts)?;
        Ok(saved.meta())
    }

    fn find_account(&self, account_id: &str) -> Result<CodeBuddyAccount, String> {
        let inner = self.read_inner();
        inner
            .accounts
            .iter()
            .find(|account| account.id == account_id)
            .cloned()
            .ok_or_else(|| "账号不存在。".to_string())
    }

    fn replace_account(&self, updated: CodeBuddyAccount) -> Result<(), String> {
        let mut inner = self.write_inner();
        if let Some(slot) = inner
            .accounts
            .iter_mut()
            .find(|account| account.id == updated.id)
        {
            let active = slot.active;
            *slot = updated;
            slot.active = active;
        }
        self.persist_accounts(&inner.accounts)
    }

    /// 重新从本地配置和状态中读取当前生效的 CodeBuddy 账号
    pub fn detect_current(&self) -> Result<Value, String> {
        let mut inner = self.write_inner();
        if let Some(mut accounts) = read_json_file(&self.accounts_file())
            .and_then(|val| serde_json::from_value::<Vec<CodeBuddyAccount>>(val).ok())
        {
            accounts.sort_by_key(|account| account.variant() != CodeBuddyVariant::Cn);
            inner.accounts = accounts;
        }
        if let Some(state) = read_json_file(&self.state_file())
            .and_then(|val| serde_json::from_value::<CodeBuddyState>(val).ok())
        {
            inner.state = state;
        }

        let cli_settings = self.read_cli_settings().unwrap_or_else(|_| json!({}));
        let env_token = cli_settings
            .get("env")
            .and_then(|env| env.get("CODEBUDDY_AUTH_TOKEN"))
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let native_token = if env_token.is_empty() {
            let info_file = self.user_home.join(
                ".local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info",
            );
            read_json_file(&info_file)
                .and_then(|v| {
                    v.pointer("/auth/accessToken")
                        .and_then(Value::as_str)
                        .map(|s| s.trim().to_string())
                })
                .unwrap_or_default()
        } else {
            String::new()
        };
        let env_token = if env_token.is_empty() {
            native_token.as_str()
        } else {
            env_token.as_str()
        };

        let mut matched_id = None;
        let mut imported = false;
        if !env_token.is_empty() {
            if let Some(acc) = inner
                .accounts
                .iter()
                .find(|a| a.access_token.trim() == env_token)
            {
                matched_id = Some(acc.id.clone());
            } else if let Some(mut parsed) =
                parse_codebuddy_import_account(&json!({ "access_token": env_token }))
            {
                if let Some(existing) = inner.accounts.iter_mut().find(|a| {
                    (!parsed.uid.is_empty() && a.uid == parsed.uid)
                        || (!parsed.email.is_empty() && a.email.eq_ignore_ascii_case(&parsed.email))
                        || (!parsed.nickname.is_empty() && a.nickname == parsed.nickname)
                }) {
                    existing.access_token = parsed.access_token;
                    existing.active = true;
                    matched_id = Some(existing.id.clone());
                } else {
                    matched_id = Some(parsed.id.clone());
                    parsed.active = true;
                    inner.accounts.push(parsed);
                    imported = true;
                }
            }
        }

        if matched_id.is_none() && !inner.state.active_account_id.is_empty() {
            if inner
                .accounts
                .iter()
                .any(|a| a.id == inner.state.active_account_id)
            {
                matched_id = Some(inner.state.active_account_id.clone());
            }
        }

        for acc in inner.accounts.iter_mut() {
            acc.active = matched_id.as_deref() == Some(acc.id.as_str());
        }
        if let Some(ref id) = matched_id {
            inner.state.active_account_id = id.clone();
        }
        self.persist_accounts(&inner.accounts)?;
        self.persist_state(&inner.state)?;

        if let Some(ref id) = matched_id {
            let acc = inner.accounts.iter().find(|a| &a.id == id).cloned();
            Ok(json!({
                "ok": true,
                "matched": true,
                "imported": imported,
                "id": id,
                "name": acc.as_ref().map(|a| a.display_name()).unwrap_or_else(|| id.clone()),
                "account": acc.as_ref().map(|a| a.nickname.clone()).unwrap_or_default(),
            }))
        } else {
            Ok(json!({
                "ok": true,
                "matched": false,
            }))
        }
    }

    // -----------------------------------------------------------------
    // OAuth 扫码登录
    // -----------------------------------------------------------------

    pub async fn oauth_start(
        &self,
        variant: Option<&str>,
        account_id: Option<&str>,
    ) -> Result<Value, String> {
        let bound_account_id = account_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
        let variant = match bound_account_id.as_deref() {
            Some(id) => {
                let account = self.find_account(id)?;
                let account_variant = account.variant();
                if let Some(requested) = variant.map(str::trim).filter(|value| !value.is_empty()) {
                    if CodeBuddyVariant::parse(Some(requested)) != account_variant {
                        return Err("重新登录的档位与账号档位不一致。".to_string());
                    }
                }
                account_variant
            }
            None => CodeBuddyVariant::parse(variant),
        };
        let url = format!(
            "{}{}/auth/state?platform={}",
            variant.api_endpoint(),
            PLUGIN_PREFIX,
            variant.oauth_platform()
        );
        let response = self
            .request_json(reqwest::Method::POST, &url, Some(json!({})), no_auth_headers())
            .await;
        let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
        let state = data
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if state.is_empty() {
            return Err(format!(
                "auth/state 响应缺少 state：{}",
                serde_json::to_string(&response)
                    .unwrap_or_default()
                    .chars()
                    .take(300)
                    .collect::<String>()
            ));
        }
        let auth_url = data
            .get("authUrl")
            .and_then(Value::as_str)
            .or_else(|| data.get("auth_url").and_then(Value::as_str))
            .or_else(|| data.get("url").and_then(Value::as_str))
            .map(str::to_string)
            .unwrap_or_else(|| format!("{}/login?state={state}", variant.api_endpoint()));
        let login_id = format!("wb_{}", new_id_simple());
        let now_secs = (now_ms() / 1000) as i64;
        let expires_at_secs = now_secs + OAUTH_TIMEOUT_SECS;
        let retain_until_secs = expires_at_secs + OAUTH_RESULT_RETENTION_SECS;
        let info = OAuthInfo {
            state,
            variant,
            expires_at_secs,
            retain_until_secs,
            completed_at_ms: None,
            bound_account_id: bound_account_id.clone(),
            status: OAuthStatus::Pending,
        };
        {
            let mut states = self
                .oauth_states
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            states.retain(|_, entry| entry.retain_until_secs >= now_secs);
            states.insert(login_id.clone(), info);
        }
        info!(
            "codebuddy: 发起 OAuth 登录 login_id={} variant={} bound_account_id={:?}",
            login_id,
            variant.as_str(),
            bound_account_id
        );
        // 浏览器切走标签页、节流或刷新时前端定时轮询可能中断，服务端后台持续轮询确保登录态可落盘。
        let bg_manager = self.clone();
        let bg_login_id = login_id.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(OAUTH_BG_POLL_INTERVAL).await;
                let result = bg_manager.oauth_poll(&bg_login_id).await;
                if result.get("done").and_then(Value::as_bool) == Some(true) {
                    break;
                }
            }
        });
        Ok(json!({
            "loginId": login_id,
            "verificationUri": auth_url,
            "expiresIn": OAUTH_TIMEOUT_SECS,
            "variant": variant.as_str(),
            "variantLabel": variant.label(),
            "accountId": bound_account_id,
        }))
    }

    fn finish_oauth(&self, login_id: &str, result: Value) -> Value {
        let now_secs = (now_ms() / 1000) as i64;
        let completed_at = now_ms() as i64;
        let mut states = self
            .oauth_states
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(info) = states.get_mut(login_id) {
            info.status = OAuthStatus::Completed(result.clone());
            info.completed_at_ms = Some(completed_at);
            info.retain_until_secs = now_secs + OAUTH_RESULT_RETENTION_SECS;
        }
        result
    }

    /// 返回当前仍在保留窗口内的 OAuth 进行中任务与近期已完成结果，供前台恢复/跨页签刷新。
    pub fn oauth_status(&self) -> Value {
        let now_secs = (now_ms() / 1000) as i64;
        let mut states = self
            .oauth_states
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        states.retain(|_, entry| entry.retain_until_secs >= now_secs);

        let mut pending = Vec::new();
        let mut recent_completed = Vec::new();
        for (login_id, info) in states.iter() {
            match &info.status {
                OAuthStatus::Pending => {
                    if now_secs <= info.expires_at_secs {
                        pending.push(json!({
                            "loginId": login_id,
                            "accountId": info.bound_account_id,
                            "variant": info.variant.as_str(),
                            "status": "pending",
                            "expiresAtSecs": info.expires_at_secs,
                        }));
                    }
                }
                OAuthStatus::Finalizing => {
                    pending.push(json!({
                        "loginId": login_id,
                        "accountId": info.bound_account_id,
                        "variant": info.variant.as_str(),
                        "status": "finalizing",
                        "expiresAtSecs": info.expires_at_secs,
                    }));
                }
                OAuthStatus::Completed(result) => {
                    recent_completed.push(json!({
                        "loginId": login_id,
                        "accountId": info.bound_account_id,
                        "variant": info.variant.as_str(),
                        "completedAtMs": info.completed_at_ms,
                        "result": result,
                    }));
                }
            }
        }
        json!({
            "ok": true,
            "pending": pending,
            "recentCompleted": recent_completed,
        })
    }

    /// 轮询一次 OAuth 登录状态；成功则采集资料并入库，并保留结果供后续轮询幂等读取。
    pub async fn oauth_poll(&self, login_id: &str) -> Value {
        let (state, variant, bound_account_id) = {
            let now_secs = (now_ms() / 1000) as i64;
            let mut states = self
                .oauth_states
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            let Some(info) = states.get_mut(login_id) else {
                return json!({"done": true, "error": "登录请求不存在"});
            };
            match &info.status {
                OAuthStatus::Completed(cached) => return cached.clone(),
                OAuthStatus::Finalizing => return json!({"done": false, "status": "finalizing"}),
                OAuthStatus::Pending => {
                    if now_secs > info.expires_at_secs {
                        let timeout_result = json!({"done": true, "error": "登录超时"});
                        info.status = OAuthStatus::Completed(timeout_result.clone());
                        info.completed_at_ms = Some(now_ms() as i64);
                        info.retain_until_secs = now_secs + OAUTH_RESULT_RETENTION_SECS;
                        warn!("codebuddy: OAuth 登录超时 login_id={login_id}");
                        return timeout_result;
                    }
                    (info.state.clone(), info.variant, info.bound_account_id.clone())
                }
            }
        };

        let token_url =
            format!("{}{}/auth/token?state={state}", variant.api_endpoint(), PLUGIN_PREFIX);
        let response = self
            .request_json(reqwest::Method::GET, &token_url, None, no_auth_headers())
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 && code != 200 {
            if code != 11217 {
                warn!(
                    "codebuddy: OAuth 轮询暂未成功 login_id={} code={} msg={}",
                    login_id,
                    code,
                    resp_message(&response, code)
                );
            }
            return json!({"done": false});
        }
        let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
        let access_token = data
            .get("accessToken")
            .and_then(Value::as_str)
            .or_else(|| data.get("access_token").and_then(Value::as_str))
            .unwrap_or("")
            .trim()
            .to_string();
        if access_token.is_empty() {
            return json!({"done": false});
        }
        {
            let mut states = self
                .oauth_states
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            match states.get_mut(login_id) {
                Some(info) => match &info.status {
                    OAuthStatus::Pending => {
                        info.status = OAuthStatus::Finalizing;
                    }
                    OAuthStatus::Finalizing => {
                        return json!({"done": false, "status": "finalizing"});
                    }
                    OAuthStatus::Completed(cached) => return cached.clone(),
                },
                None => return json!({"done": true, "error": "登录请求不存在"}),
            }
        }
        let domain = data
            .get("domain")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string();
        if !variant.accepts_oauth_domain(&domain) {
            let err =
                format!("登录响应的 domain（{domain}）与{}档位不符，已拒绝入库", variant.label());
            warn!("codebuddy: OAuth 登录被拒绝 login_id={login_id}: {err}");
            return self.finish_oauth(login_id, json!({"done": true, "error": err}));
        }

        let mut account = CodeBuddyAccount {
            id: new_id(),
            variant: Some(variant.as_str().to_string()),
            access_token,
            refresh_token: data
                .get("refreshToken")
                .and_then(Value::as_str)
                .or_else(|| data.get("refresh_token").and_then(Value::as_str))
                .unwrap_or("")
                .to_string(),
            token_type: "Bearer".to_string(),
            domain,
            created_at: Some(now_ms() as i64),
            ..Default::default()
        };
        account.expires_at = normalize_ts(data.get("expiresAt").or_else(|| data.get("expires_at")))
            .or_else(|| {
                data.get("expiresIn")
                    .and_then(Value::as_i64)
                    .map(|secs| now_ms() as i64 + secs * 1000)
            });
        account.refresh_expires_at = normalize_ts(
            data.get("refreshExpiresAt")
                .or_else(|| data.get("refresh_expires_at")),
        )
        .or_else(|| {
            data.get("refreshExpiresIn")
                .and_then(Value::as_i64)
                .map(|secs| now_ms() as i64 + secs * 1000)
        });
        if let Some(profile) = self.fetch_oauth_profile(&account, &state).await {
            let profile_domain = profile.get("domain").and_then(Value::as_str).unwrap_or("");
            if !variant.accepts_oauth_domain(profile_domain) {
                let err = format!(
                    "登录资料的 domain（{profile_domain}）与{}档位不符，已拒绝入库",
                    variant.label()
                );
                warn!("codebuddy: OAuth 登录被拒绝 login_id={login_id}: {err}");
                return self.finish_oauth(login_id, json!({"done": true, "error": err}));
            }
            apply_profile(&mut account, &profile);
        }
        account = self.exchange_account_channel_token(account).await;
        if let Some(bound_id) = bound_account_id.as_deref() {
            let Ok(existing) = self.find_account(bound_id) else {
                warn!(
                    "codebuddy: OAuth 重新登录目标账号不存在 login_id={login_id} bound_id={bound_id}"
                );
                return self.finish_oauth(
                    login_id,
                    json!({"done": true, "error": "目标账号已不存在，已取消重新登录。"}),
                );
            };
            let identity_known = |value: &CodeBuddyAccount| {
                !value.uid.trim().is_empty() || identity_email(value).is_some()
            };
            if identity_known(&account)
                && identity_known(&existing)
                && !same_account_identity(&account, &existing)
            {
                warn!(
                    "codebuddy: OAuth 重新登录身份不匹配 login_id={login_id} bound_id={bound_id}"
                );
                return self.finish_oauth(
                    login_id,
                    json!({
                        "done": true,
                        "error": "登录的账号与目标账号不一致，已拒绝覆盖。",
                    }),
                );
            }
            account.id = bound_id.to_string();
        }
        match self.upsert_account(account) {
            Ok(meta) => {
                if meta.get("active").and_then(Value::as_bool) == Some(true) {
                    if let Some(saved_id) = meta.get("id").and_then(Value::as_str) {
                        if let Ok(saved) = self.find_account(saved_id) {
                            if let Err(err) = self.install_cli_credentials(&saved) {
                                warn!("codebuddy: 重新登录后同步 CLI 凭据失败: {err}");
                            }
                        }
                    }
                }
                let saved_account_id = meta.get("id").and_then(Value::as_str).unwrap_or("");
                info!(
                    "codebuddy: OAuth 登录成功 login_id={} account_id={}",
                    login_id, saved_account_id
                );
                self.finish_oauth(login_id, json!({"done": true, "account": meta}))
            }
            Err(error) => {
                warn!("codebuddy: OAuth 保存账号失败 login_id={login_id}: {error}");
                self.finish_oauth(
                    login_id,
                    json!({"done": true, "error": format!("保存账号失败: {error}")}),
                )
            }
        }
    }

    /// OAuth 换 token 后按官方 CLI 的方式拉取账号资料（附带 state）。
    async fn fetch_oauth_profile(&self, account: &CodeBuddyAccount, state: &str) -> Option<Value> {
        let mut headers = auth_headers(account);
        if !account.domain.is_empty() {
            push_header(&mut headers, "X-Domain", &account.domain);
        }
        for name in ["X-No-User-Id", "X-No-Enterprise-Id", "X-No-Department-Info"] {
            push_header(&mut headers, name, "true");
        }
        let url = format!(
            "{}{}/login/account?state={state}",
            account.variant().api_endpoint(),
            PLUGIN_PREFIX
        );
        let response = self
            .request_json(reqwest::Method::GET, &url, None, headers)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 && code != 200 {
            return None;
        }
        Some(response.get("data").cloned().unwrap_or_else(|| json!({})))
    }

    /// 用 Bearer token 拉取账号资料（uid / 昵称 / 邮箱 / 企业）。
    async fn fetch_account_profile(&self, account: &CodeBuddyAccount) -> Option<Value> {
        let mut headers = auth_headers(account);
        if !account.domain.is_empty() {
            push_header(&mut headers, "X-Domain", &account.domain);
        }
        let url = format!("{}{}/login/account", account.variant().api_endpoint(), PLUGIN_PREFIX);
        let response = self
            .request_json(reqwest::Method::GET, &url, None, headers)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 && code != 200 {
            return None;
        }
        Some(response.get("data").cloned().unwrap_or_else(|| json!({})))
    }

    // -----------------------------------------------------------------
    // Token 刷新
    // -----------------------------------------------------------------

    async fn refresh_account_token(&self, mut account: CodeBuddyAccount) -> CodeBuddyAccount {
        if account.refresh_token.trim().is_empty() {
            account.needs_relogin = true;
            account.needs_relogin_reason = "缺少 refresh token，无法刷新，需重新登录".to_string();
            let _ = self.replace_account(account.clone());
            return account;
        }
        let mut headers = auth_headers(&account);
        push_header(&mut headers, "X-Refresh-Token", &account.refresh_token);
        push_header(&mut headers, "X-Auth-Refresh-Source", "plugin");
        let url =
            format!("{}{}/auth/token/refresh", account.variant().api_endpoint(), PLUGIN_PREFIX);
        let response = self
            .request_json(reqwest::Method::POST, &url, Some(json!({})), headers)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 && code != 200 {
            // 传输错误 / 网关指纹拦截不是鉴权失败：不能把账号永久标成“需重新登录”。
            if is_transport_error(&response) || is_waf_block(&response) {
                warn!(
                    "codebuddy: token 刷新遇到临时错误，保留账号登录状态: code={code} {}",
                    resp_message(&response, code)
                );
                return account;
            }
            let message = resp_message(&response, code);
            account.needs_relogin = true;
            account.needs_relogin_reason = format!("刷新失败(code={code}): {message}");
            let _ = self.replace_account(account.clone());
            return account;
        }
        let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
        let Some(new_token) = data
            .get("accessToken")
            .and_then(Value::as_str)
            .or_else(|| data.get("access_token").and_then(Value::as_str))
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
        else {
            account.needs_relogin = true;
            account.needs_relogin_reason = "刷新响应缺少 accessToken".to_string();
            let _ = self.replace_account(account.clone());
            return account;
        };
        let old_token = account.access_token.trim().to_string();
        account.access_token = new_token;
        if let Some(new_refresh) = data
            .get("refreshToken")
            .and_then(Value::as_str)
            .or_else(|| data.get("refresh_token").and_then(Value::as_str))
            .map(str::trim)
            .filter(|value| !value.is_empty())
        {
            account.refresh_token = new_refresh.to_string();
        }
        let expires_at = normalize_ts(data.get("expiresAt").or_else(|| data.get("expires_at")))
            .or_else(|| {
                data.get("expiresIn")
                    .and_then(Value::as_i64)
                    .map(|secs| now_ms() as i64 + secs * 1000)
            });
        if expires_at.is_some() {
            account.expires_at = expires_at;
        }
        let refresh_expires_at = normalize_ts(
            data.get("refreshExpiresAt")
                .or_else(|| data.get("refresh_expires_at")),
        )
        .or_else(|| {
            data.get("refreshExpiresIn")
                .and_then(Value::as_i64)
                .map(|secs| now_ms() as i64 + secs * 1000)
        });
        if refresh_expires_at.is_some() {
            account.refresh_expires_at = refresh_expires_at;
        }
        account.refreshed_at = Some(now_ms() as i64);
        account.needs_relogin = false;
        account.needs_relogin_reason.clear();
        account = self.exchange_account_channel_token(account).await;
        let _ = self.replace_account(account.clone());
        // 唯一成功路径：活动账号刷新后把 CLI settings.json 里的旧 env token 换成新 token。
        self.sync_active_cli_token(&old_token, account.access_token.trim());
        account
    }

    /// 激活个人/企业渠道凭据：调用 POST /v2/plugin/account/switch 换取含 token_source: "enterprise_switch" 的凭据。
    async fn exchange_account_channel_token(
        &self,
        mut account: CodeBuddyAccount,
    ) -> CodeBuddyAccount {
        if account.refresh_token.trim().is_empty() {
            return account;
        }
        let already_switched = extract_jwt_claims(&account.access_token)
            .as_ref()
            .and_then(|c| c.get("token_source").and_then(Value::as_str))
            == Some("enterprise_switch");
        if already_switched {
            return account;
        }

        let variant = account.variant();
        let domain = match variant {
            CodeBuddyVariant::Cn => "www.codebuddy.cn",
            CodeBuddyVariant::Ai => "www.codebuddy.ai",
        };
        let mut headers = auth_headers(&account);
        push_header(&mut headers, "X-Refresh-Token", &account.refresh_token);
        push_header(&mut headers, "X-Domain", domain);
        let url = format!("{}{}/account/switch", variant.api_endpoint(), PLUGIN_PREFIX);
        let response = self
            .request_json(reqwest::Method::POST, &url, Some(json!({})), headers)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code == 0 || code == 200 {
            let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
            if let Some(new_token) = data
                .get("accessToken")
                .and_then(Value::as_str)
                .or_else(|| data.get("access_token").and_then(Value::as_str))
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                account.access_token = new_token.to_string();
            }
            if let Some(new_refresh) = data
                .get("refreshToken")
                .and_then(Value::as_str)
                .or_else(|| data.get("refresh_token").and_then(Value::as_str))
                .map(str::trim)
                .filter(|v| !v.is_empty())
            {
                account.refresh_token = new_refresh.to_string();
            }
            let expires_at = normalize_ts(data.get("expiresAt").or_else(|| data.get("expires_at")))
                .or_else(|| {
                    data.get("expiresIn")
                        .and_then(Value::as_i64)
                        .map(|secs| now_ms() as i64 + secs * 1000)
                });
            if expires_at.is_some() {
                account.expires_at = expires_at;
            }
            let refresh_expires_at = normalize_ts(
                data.get("refreshExpiresAt")
                    .or_else(|| data.get("refresh_expires_at")),
            )
            .or_else(|| {
                data.get("refreshExpiresIn")
                    .and_then(Value::as_i64)
                    .map(|secs| now_ms() as i64 + secs * 1000)
            });
            if refresh_expires_at.is_some() {
                account.refresh_expires_at = refresh_expires_at;
            }
            account.refreshed_at = Some(now_ms() as i64);
        }
        account
    }

    /// 惰性刷新：缺少 expiresAt、未完成渠道激活或 24 小时内到期时先刷新。
    async fn ensure_fresh_token(&self, mut account: CodeBuddyAccount) -> CodeBuddyAccount {
        let needs_switch = extract_jwt_claims(&account.access_token)
            .as_ref()
            .and_then(|c| c.get("token_source").and_then(Value::as_str))
            != Some("enterprise_switch");
        if needs_switch && !account.refresh_token.trim().is_empty() {
            account = self.exchange_account_channel_token(account).await;
            let _ = self.replace_account(account.clone());
        }
        let stale = match account.expires_at {
            Some(expires_at) => {
                (now_ms() as i64) >= expires_at || expires_at - (now_ms() as i64) < 24 * 3600 * 1000
            }
            None => true,
        };
        if stale && !account.refresh_token.trim().is_empty() {
            self.refresh_account_token(account).await
        } else {
            account
        }
    }

    // -----------------------------------------------------------------
    // 签到
    // -----------------------------------------------------------------

    async fn checkin_request(&self, path: &str, account: &CodeBuddyAccount) -> Value {
        let endpoint = account.variant().api_endpoint();
        let url = format!("{endpoint}{path}");
        let mut response = self
            .request_json(reqwest::Method::POST, &url, Some(json!({})), auth_headers(account))
            .await;
        if is_unauthorized(&response) && !account.refresh_token.trim().is_empty() {
            let refreshed = self.refresh_account_token(account.clone()).await;
            response = self
                .request_json(
                    reqwest::Method::POST,
                    &url,
                    Some(json!({})),
                    auth_headers(&refreshed),
                )
                .await;
        }
        response
    }

    async fn checkin_status(&self, account: &CodeBuddyAccount) -> Value {
        for path in [
            format!("{CHECKIN_PREFIX}/checkin-activity-status"),
            format!("{CHECKIN_PREFIX}/checkin-status"),
        ] {
            let response = self.checkin_request(&path, account).await;
            let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
            if code == 0 || code == 200 {
                let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
                let today_checked_in = data
                    .get("today_checked_in")
                    .or_else(|| data.get("todayCheckedIn"))
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                return json!({"ok": true, "todayCheckedIn": today_checked_in});
            }
        }
        json!({"ok": false, "error": "查询签到状态失败"})
    }

    async fn perform_checkin(&self, account: &CodeBuddyAccount) -> Value {
        let response = self
            .checkin_request(&format!("{CHECKIN_PREFIX}/daily-checkin"), account)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code == 0 || code == 200 {
            return json!({"ok": true});
        }
        let message = resp_message(&response, code);
        if message.contains("已签到") || message.to_lowercase().contains("repeat") {
            return json!({"ok": true, "already": true, "message": message});
        }
        json!({"ok": false, "error": message})
    }

    /// 对单个账号执行签到：查状态 → 未签到时提交 → 写日志。
    pub async fn checkin_account(&self, account_id: &str) -> Value {
        let Ok(account) = self.find_account(account_id) else {
            return json!({"result": "error", "error": "账号不存在"});
        };
        if !account.variant().supports_checkin() {
            return json!({
                "result": "unsupported",
                "message": "国际版账号不支持每日签到",
            });
        }
        let account = self.ensure_fresh_token(account).await;
        let status = self.checkin_status(&account).await;
        if status.get("ok").and_then(Value::as_bool) != Some(true) {
            let error = status
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("查询签到状态失败")
                .to_string();
            return json!({"result": "error", "error": error});
        }
        if status.get("todayCheckedIn").and_then(Value::as_bool) == Some(true) {
            return json!({"result": "already"});
        }
        let result = self.perform_checkin(&account).await;
        let result_value = if result.get("ok").and_then(Value::as_bool) == Some(true) {
            if result.get("already").and_then(Value::as_bool) == Some(true) {
                "already"
            } else {
                "success"
            }
        } else {
            "error"
        };
        let mut entry = json!({
            "ts": now_ms() as i64,
            "accountId": account.id,
            "email": account.display_name(),
            "result": result_value,
        });
        if result_value == "error" {
            entry["error"] = result.get("error").cloned().unwrap_or(Value::Null);
        }
        self.append_checkin_log(entry);
        json!({"result": result_value, "error": result.get("error").and_then(Value::as_str)})
    }

    fn append_checkin_log(&self, entry: Value) {
        let mut inner = self.write_inner();
        inner.state.checkin_logs.push(entry);
        let overflow = inner
            .state
            .checkin_logs
            .len()
            .saturating_sub(CHECKIN_LOG_MAX);
        if overflow > 0 {
            inner.state.checkin_logs.drain(0..overflow);
        }
        let _ = self.persist_state(&inner.state);
    }

    #[allow(dead_code)]
    pub fn checkin_status_summary(&self) -> Value {
        let inner = self.read_inner();
        json!({
            "auto": inner.state.auto,
            "logs": inner.state.checkin_logs.iter().rev().take(50).collect::<Vec<_>>(),
        })
    }

    // -----------------------------------------------------------------
    // 旅行
    // -----------------------------------------------------------------

    async fn travel_request(
        &self,
        path: &str,
        method: reqwest::Method,
        body: Option<Value>,
        account: &CodeBuddyAccount,
    ) -> Value {
        let endpoint = account.variant().api_endpoint();
        let url = format!("{endpoint}{path}");
        let mut headers = auth_headers(account);
        push_header(&mut headers, "x-client-platform", "web");
        push_header(&mut headers, "origin", endpoint);
        push_header(&mut headers, "referer", &format!("{endpoint}/profile/growth-center"));
        let mut response = self
            .request_json(method.clone(), &url, body.clone(), headers)
            .await;
        if is_unauthorized(&response) && !account.refresh_token.trim().is_empty() {
            let refreshed = self.refresh_account_token(account.clone()).await;
            let mut headers = auth_headers(&refreshed);
            push_header(&mut headers, "x-client-platform", "web");
            push_header(&mut headers, "origin", endpoint);
            push_header(&mut headers, "referer", &format!("{endpoint}/profile/growth-center"));
            response = self.request_json(method, &url, body, headers).await;
        }
        response
    }

    async fn travel_config(&self, account: &CodeBuddyAccount) -> Value {
        let response = self
            .travel_request(&format!("{TRAVEL_PREFIX}/config"), reqwest::Method::GET, None, account)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code == 0 || code == 200 {
            let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
            let locations: Vec<Value> = data
                .get("locations")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|location| {
                    json!({
                        "id": location.get("id").cloned().unwrap_or(Value::Null),
                        "name": location.get("name").and_then(Value::as_str).unwrap_or(""),
                    })
                })
                .collect();
            let enabled = data.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            return json!({
                "ok": true,
                "enabled": enabled && !locations.is_empty(),
                "locations": locations,
            });
        }
        json!({"ok": false, "error": resp_message(&response, code)})
    }

    async fn travel_status(&self, account: &CodeBuddyAccount) -> Value {
        let response = self
            .travel_request(&format!("{TRAVEL_PREFIX}/status"), reqwest::Method::GET, None, account)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code == 0 || code == 200 {
            let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
            let raw_state = data.get("state").and_then(Value::as_str).unwrap_or("");
            let state = TRAVEL_STATES
                .iter()
                .find(|candidate| **candidate == raw_state.trim().to_ascii_lowercase());
            return match state {
                Some(state) => json!({
                    "ok": true,
                    "state": state,
                    "dailyLimitReached": data
                        .get("daily_limit_reached")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    "recordId": data
                        .get("record_id")
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    "locationName": data
                        .get("location")
                        .and_then(|location| location.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or(""),
                }),
                None => json!({"ok": false, "error": "旅行状态未知"}),
            };
        }
        json!({"ok": false, "error": resp_message(&response, code)})
    }

    async fn travel_depart(&self, account: &CodeBuddyAccount, location_id: &Value) -> Value {
        let response = self
            .travel_request(
                &format!("{TRAVEL_PREFIX}/depart"),
                reqwest::Method::POST,
                Some(json!({"location_id": location_id})),
                account,
            )
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code == 0 || code == 200 {
            let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
            return json!({
                "ok": true,
                "state": data.get("state").and_then(Value::as_str).unwrap_or("traveling"),
            });
        }
        json!({"ok": false, "code": code, "message": resp_message(&response, code)})
    }

    async fn travel_claim(&self, account: &CodeBuddyAccount, record_id: i64) -> Value {
        let payload = if record_id > 0 {
            json!({"record_id": record_id})
        } else {
            json!({})
        };
        let response = self
            .travel_request(
                &format!("{TRAVEL_PREFIX}/claim"),
                reqwest::Method::POST,
                Some(payload),
                account,
            )
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code == 0 || code == 200 {
            let data = response.get("data").cloned().unwrap_or_else(|| json!({}));
            let reward = data
                .get("reward_credit")
                .and_then(Value::as_i64)
                .or_else(|| {
                    data.get("reward_credit")
                        .and_then(Value::as_f64)
                        .map(|value| value as i64)
                });
            return json!({"ok": true, "rewardCredit": reward});
        }
        json!({"ok": false, "code": code, "message": resp_message(&response, code)})
    }

    /// 对单个账号执行一步旅行状态机：arrived → 领奖；traveling → 等待；
    /// idle 未达上限 → 派发；idle + daily_limit → 当日结束。
    pub async fn travel_account(&self, account_id: &str) -> Value {
        let Ok(account) = self.find_account(account_id) else {
            return json!({"ok": false, "skip": "error", "message": "账号不存在"});
        };
        if !account.variant().supports_travel() {
            return json!({
                "ok": false,
                "skip": "unsupported",
                "message": "国际版账号不支持成长中心旅行",
            });
        }
        let account = self.ensure_fresh_token(account).await;
        let status = self.travel_status(&account).await;
        if status.get("ok").and_then(Value::as_bool) != Some(true) {
            return json!({
                "ok": false,
                "skip": "status-error",
                "message": status.get("error").and_then(Value::as_str).unwrap_or("查询旅行状态失败"),
            });
        }
        match status.get("state").and_then(Value::as_str).unwrap_or("") {
            "arrived" => {
                let record_id = status.get("recordId").and_then(Value::as_i64).unwrap_or(0);
                let claimed = self.travel_claim(&account, record_id).await;
                if claimed.get("ok").and_then(Value::as_bool) == Some(true) {
                    let entry = json!({
                        "ok": true,
                        "claimed": true,
                        "rewardCredit": claimed.get("rewardCredit").cloned().unwrap_or(Value::Null),
                        "claimedAt": now_ms() as i64,
                        "at": now_ms() as i64,
                    });
                    self.update_travel_cache(&account.id, entry.clone());
                    entry
                } else {
                    json!({
                        "ok": false,
                        "skip": "error",
                        "message": claimed.get("message").and_then(Value::as_str).unwrap_or("领取奖励失败"),
                    })
                }
            }
            "traveling" => json!({"ok": true, "state": "traveling", "message": "旅行中"}),
            _ => {
                if status
                    .get("dailyLimitReached")
                    .and_then(Value::as_bool)
                    .unwrap_or(false)
                {
                    let entry = json!({
                        "ok": true,
                        "dailyDone": true,
                        "at": now_ms() as i64,
                    });
                    self.update_travel_cache(&account.id, entry.clone());
                    entry
                } else {
                    let config = self.travel_config(&account).await;
                    if config.get("ok").and_then(Value::as_bool) != Some(true)
                        || config.get("enabled").and_then(Value::as_bool) != Some(true)
                    {
                        return json!({
                            "ok": false,
                            "skip": "no-location",
                            "message": "无旅行地点或配置不可用",
                        });
                    }
                    let locations = config
                        .get("locations")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    let mut last_message = "派发失败".to_string();
                    for location in &locations {
                        let result = self.travel_depart(&account, &location["id"]).await;
                        if result.get("ok").and_then(Value::as_bool) == Some(true) {
                            let entry = json!({
                                "ok": true,
                                "state": result.get("state").and_then(Value::as_str).unwrap_or("traveling"),
                                "locationName": location.get("name").cloned().unwrap_or(Value::Null),
                                "at": now_ms() as i64,
                            });
                            self.update_travel_cache(&account.id, entry.clone());
                            return entry;
                        }
                        let message = result
                            .get("message")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let lowered = message.to_lowercase();
                        if lowered.contains("already traveling") {
                            return json!({"ok": true, "state": "traveling", "message": message});
                        }
                        if lowered.contains("daily limit") || lowered.contains("daily_limit") {
                            let entry =
                                json!({"ok": true, "dailyDone": true, "at": now_ms() as i64});
                            self.update_travel_cache(&account.id, entry.clone());
                            return entry;
                        }
                        // 暂无 Buddy 是可恢复状态：不能标记当日完成，否则后续轮次不再重试。
                        if lowered.contains("no buddy") || lowered.contains("no active buddy") {
                            return json!({
                                "ok": false,
                                "skip": "no-buddy",
                                "retryable": true,
                                "message": if message.is_empty() { "暂无可旅行的 Buddy".to_string() } else { message },
                            });
                        }
                        last_message = message;
                    }
                    json!({"ok": false, "skip": "error", "message": last_message})
                }
            }
        }
    }

    fn update_travel_cache(&self, account_id: &str, entry: Value) {
        let mut inner = self.write_inner();
        inner.state.travel.insert(account_id.to_string(), entry);
        let _ = self.persist_state(&inner.state);
    }

    #[allow(dead_code)]
    pub fn travel_status_summary(&self) -> Value {
        let inner = self.read_inner();
        json!({
            "auto": inner.state.auto,
            "travel": inner.state.travel,
        })
    }

    // -----------------------------------------------------------------
    // 积分
    // -----------------------------------------------------------------

    /// 查询账号积分资源并缓存摘要（含分类明细与到期时间）。
    pub async fn credits_account(&self, account_id: &str) -> Value {
        let Ok(account) = self.find_account(account_id) else {
            return json!({"ok": false, "error": "账号不存在"});
        };
        let account = self.ensure_fresh_token(account).await;
        let now = now_ms() as i64;
        let summary = match self.fetch_credit_resources(&account, now).await {
            Ok(resources) => credit_summary(&resources, now),
            Err(error) => json!({"ok": false, "error": error, "updatedAt": now}),
        };
        if summary.get("ok").and_then(Value::as_bool) == Some(true) {
            // 一次成功的鉴权请求证明 token 仍有效，清掉此前网络错误留下的“需重登”误报。
            self.clear_transient_relogin(&account.id);
        }
        let mut inner = self.write_inner();
        inner
            .state
            .credits
            .insert(account.id.clone(), summary.clone());
        let _ = self.persist_state(&inner.state);
        drop(inner);
        crate::terminal::on_codebuddy_credits_updated(&account.id, &summary);
        summary
    }

    /// 清除“网络错误被误判为重新登录”的标记；真实鉴权失败或缺少 refresh token 不动。
    fn clear_transient_relogin(&self, account_id: &str) {
        let mut inner = self.write_inner();
        let Some(index) = inner.accounts.iter().position(|a| a.id == account_id) else {
            return;
        };
        let account = &mut inner.accounts[index];
        if !account.needs_relogin {
            return;
        }
        let reason = account.needs_relogin_reason.to_lowercase();
        let transient = reason.contains("code=-1")
            || reason.contains("请求失败")
            || reason.contains("error sending request")
            || reason.contains("timed out")
            || reason.contains("响应解析失败");
        if !transient {
            return;
        }
        account.needs_relogin = false;
        account.needs_relogin_reason.clear();
        let _ = self.persist_accounts(&inner.accounts);
    }

    /// 取积分资源明细：先走套餐页三路接口（summary / 付费包 / 免费包），
    /// 三路都不可用时回退旧接口 `/v2/billing/meter/get-user-resource`。
    async fn fetch_credit_resources(
        &self,
        account: &CodeBuddyAccount,
        now: i64,
    ) -> Result<Vec<Value>, String> {
        // 国际版只有旧版单接口（官方实测），三路接口会稳定返回 404。
        if account.variant() == CodeBuddyVariant::Ai {
            return self.legacy_credit_resources(account, now).await;
        }
        let summary_body = json!({});
        let paid_body = paid_packages_body();
        let free_body = free_packages_body();
        let (summary_response, paid_response, free_response) = tokio::join!(
            self.resource_post(RESOURCE_SUMMARY_PATH, summary_body.clone(), account, false),
            self.resource_post(RESOURCE_PAID_PACKAGES_PATH, paid_body.clone(), account, false,),
            self.resource_post(RESOURCE_FREE_PACKAGES_PATH, free_body.clone(), account, false,),
        );
        let responses = [summary_response, paid_response, free_response];
        let responses = if responses.iter().any(is_unauthorized)
            && !account.refresh_token.trim().is_empty()
        {
            // 三路并发各撞 401 时只刷新一次，然后只重试未授权的那一路，
            // 避免三次刷新互相覆盖刚落盘的 token。
            let refreshed = self.refresh_account_token(account.clone()).await;
            let paths = [
                RESOURCE_SUMMARY_PATH,
                RESOURCE_PAID_PACKAGES_PATH,
                RESOURCE_FREE_PACKAGES_PATH,
            ];
            let bodies = [summary_body, paid_body, free_body];
            let mut retried: Vec<Value> = Vec::with_capacity(3);
            for (index, response) in responses.into_iter().enumerate() {
                if is_unauthorized(&response) {
                    retried.push(
                        self.resource_post(paths[index], bodies[index].clone(), &refreshed, false)
                            .await,
                    );
                } else {
                    retried.push(response);
                }
            }
            [retried[0].clone(), retried[1].clone(), retried[2].clone()]
        } else {
            responses
        };
        if let Some(resources) =
            normalized_resources(&responses[0], &responses[1], &responses[2], now)
        {
            return Ok(resources);
        }
        // 只有“路径不存在（404）”才允许回退旧接口；401/10085/传输错误必须原样报错，
        // 否则会掩盖真实原因并额外触发一次刷新。
        if let Some(response) = responses.iter().find(|response| {
            let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
            code != 0 && code != 200 && !is_route_missing(response)
        }) {
            let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
            return Err(resp_message(response, code));
        }
        self.legacy_credit_resources(account, now).await
    }

    /// 旧接口回退：仍然自带一次 401 刷新重试。
    async fn legacy_credit_resources(
        &self,
        account: &CodeBuddyAccount,
        now: i64,
    ) -> Result<Vec<Value>, String> {
        let now_local = runtime_paths_core::local_time::now_local_offset_datetime();
        // get-user-resource 的时间范围参数是本地语义的 "yyyy-MM-dd HH:mm:ss"。
        let begin_text = local_datetime_text(now_local);
        let end_text = local_datetime_text(now_local + time::Duration::days(365 * 101));
        let body = json!({
            "PageNumber": 1,
            "PageSize": 100,
            "ProductCode": PRODUCT_CODE,
            "Status": [0, 3],
            "PackageEndTimeRangeBegin": begin_text,
            "PackageEndTimeRangeEnd": end_text,
        });
        let response = self
            .resource_post(USER_RESOURCE_PATH, body, account, true)
            .await;
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        if code != 0 && code != 200 {
            return Err(resp_message(&response, code));
        }
        let items = resource_items_of(&response);
        if items.is_empty() {
            return Err("积分接口未返回资源明细。".to_string());
        }
        Ok(items
            .into_iter()
            .map(|package| credit_resource_summary(&package, now))
            .collect())
    }

    /// 积分资源接口请求：带官方用户中心同源头；未授权时按 `allow_refresh` 刷新一次并重试；
    /// 支持按档位候选路径在 404 时自动回退。
    async fn resource_post(
        &self,
        path: &str,
        body: Value,
        account: &CodeBuddyAccount,
        allow_refresh: bool,
    ) -> Value {
        let variant = account.variant();
        let paths = variant.billing_paths(path);
        let endpoint = variant.api_endpoint();
        let build_headers = |account: &CodeBuddyAccount| {
            let mut headers = auth_headers(account);
            push_header(&mut headers, "x-client-platform", "web");
            push_header(&mut headers, "origin", endpoint);
            push_header(&mut headers, "referer", &format!("{endpoint}/profile/plans-usage"));
            headers
        };

        let mut last_response = json!({});
        for p in &paths {
            let url = format!("{endpoint}{p}");
            let mut response = self
                .request_json(
                    reqwest::Method::POST,
                    &url,
                    Some(body.clone()),
                    build_headers(account),
                )
                .await;
            // 传输错误只重试同一 URL 一次，不换路径、不刷新 token。
            if is_transport_error(&response) {
                response = self
                    .request_json(
                        reqwest::Method::POST,
                        &url,
                        Some(body.clone()),
                        build_headers(account),
                    )
                    .await;
            }
            if allow_refresh
                && is_unauthorized(&response)
                && !account.refresh_token.trim().is_empty()
            {
                let refreshed = self.refresh_account_token(account.clone()).await;
                let retried = self
                    .request_json(
                        reqwest::Method::POST,
                        &url,
                        Some(body.clone()),
                        build_headers(&refreshed),
                    )
                    .await;
                if is_route_missing(&retried) && paths.len() > 1 {
                    last_response = retried;
                    continue;
                }
                return retried;
            }
            if is_route_missing(&response) && paths.len() > 1 {
                last_response = response;
                continue;
            }
            return response;
        }
        last_response
    }

    // -----------------------------------------------------------------
    // 切换 CodeBuddy CLI 账号
    // -----------------------------------------------------------------

    pub fn switch_account(&self, account_id: &str) -> Result<Value, String> {
        let account = self.find_account(account_id)?;
        if account.access_token.trim().is_empty() {
            return Err("该账号没有 access token，无法切换。".to_string());
        }
        self.install_cli_credentials(&account)?;
        {
            let mut inner = self.write_inner();
            inner.state.active_account_id = account.id.clone();
            let switched_at = now_ms() as i64;
            for other in inner.accounts.iter_mut() {
                other.active = other.id == account.id;
                if other.id == account.id {
                    other.switch_count += 1;
                    let previous = other.last_switch_at;
                    auth_core::push_switch_event(&mut other.switch_history, previous, switched_at);
                    other.last_switch_at = Some(switched_at);
                }
            }
            self.persist_accounts(&inner.accounts)?;
            self.persist_state(&inner.state)?;
        }
        Ok(json!({
            "ok": true,
            "id": account.id,
            "name": account.display_name(),
        }))
    }

    /// 把账号写入真实共享的 CodeBuddy CLI 配置：统一写原生认证会话
    /// `~/.local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info`，
    /// 并在 settings.json 中写入区域环境变量与清除残留的 env.CODEBUDDY_AUTH_TOKEN
    /// （避免 CLI 触发环境变量鉴权拦截 `/login` 及国际版 403），同时同步 local_storage 缓存。
    /// 已配置第三方 apiKeyHelper（路径不含 .codebuddy-rotate）时拒绝切换；
    /// 本家历史 helper 或残留 apiKeyHelper 键会被移除。
    fn install_cli_credentials(&self, account: &CodeBuddyAccount) -> Result<(), String> {
        let variant = account.variant();
        let settings_dir = self.user_home.join(".codebuddy");
        let settings_file = settings_dir.join("settings.json");
        std::fs::create_dir_all(&settings_dir)
            .map_err(|error| format!("无法创建 {settings_dir:?}: {error}"))?;
        let previous = std::fs::read_to_string(&settings_file).ok();
        let mut settings: Value = previous
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| "CodeBuddy settings.json 不是有效 JSON")?
            .unwrap_or_else(|| json!({}));
        if !settings.is_object() {
            return Err("CodeBuddy settings.json 顶层不是对象".to_string());
        }

        // 保护性检查：第三方 apiKeyHelper 不擅自覆盖；本家历史 helper
        // （路径含 .codebuddy-rotate）或空值则移除该键，统一走 env token。
        let existing_helper = settings
            .get("apiKeyHelper")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        if !existing_helper.is_empty() && !existing_helper.contains(".codebuddy-rotate") {
            return Err("CodeBuddy settings.json 已配置其他 apiKeyHelper，请先确认后移除再切换。"
                .to_string());
        }
        if let Some(object) = settings.as_object_mut() {
            object.remove("apiKeyHelper");
        }

        let env = settings
            .as_object_mut()
            .unwrap()
            .entry("env")
            .or_insert_with(|| json!({}));
        if !env.is_object() {
            return Err("CodeBuddy settings.json 的 env 字段不是对象".to_string());
        }
        let env_obj = env.as_object_mut().unwrap();
        // 不再写入 env.CODEBUDDY_AUTH_TOKEN，统一走原生 auth 会话文件，
        // 避免 CLI 报 "Environment variable authentication detected" 拦截 /login 或国际版 403。
        env_obj.remove("CODEBUDDY_AUTH_TOKEN");
        env_obj.insert(
            "CODEBUDDY_INTERNET_ENVIRONMENT".to_string(),
            json!(variant.cli_internet_environment()),
        );
        match variant {
            CodeBuddyVariant::Cn => {
                env_obj.remove("CODEBUDDY_BASE_URL");
            }
            CodeBuddyVariant::Ai => {
                if let Some(openai_base) = variant.cli_openai_base_url() {
                    env_obj.insert("CODEBUDDY_BASE_URL".to_string(), json!(openai_base));
                } else {
                    env_obj.remove("CODEBUDDY_BASE_URL");
                }
            }
        }

        if self.is_device_fingerprint_enabled() {
            let machine_id = account
                .machine_id
                .clone()
                .unwrap_or_else(|| account_machine_id(&account.id));
            env_obj.insert("CLIENT_INFO_MACHINE_ID".to_string(), json!(machine_id));
            // 严禁设置 CODEBUDDY_SKIP_INTERNAL_HEADERS：该变量会导致客户端给自身打上 X-Skip-Auth-Interceptor 并跳过鉴权拦截器，引发 401
            env_obj.remove("CODEBUDDY_SKIP_INTERNAL_HEADERS");
            self.sync_fingerprint_bashrc(Some(&machine_id))?;
        } else {
            env_obj.remove("CLIENT_INFO_MACHINE_ID");
            env_obj.remove("CODEBUDDY_SKIP_INTERNAL_HEADERS");
            self.sync_fingerprint_bashrc(None)?;
        }

        // 区域模型适配：避免国内/国际版切换后 settings.json 残留不兼容模型名导致推理报错
        let current_model = settings
            .get("model")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim();
        match variant {
            CodeBuddyVariant::Ai => {
                // 国际版个人可用模型包含 default-model, fast-model, balanced-model, primary-model, hy4-preview, hy3, gpt-5.6-sol 等
                // 若当前模型为空、包含国内专属前缀（deepseek-/minimax-/mimo-/step-/space-bunny）或为不存在的 gpt-6.1-sol，重置为 default-model
                let needs_reset = current_model.is_empty()
                    || current_model.starts_with("deepseek-")
                    || current_model.starts_with("minimax-")
                    || current_model.starts_with("mimo-")
                    || current_model.starts_with("step-")
                    || current_model == "gpt-6.1-sol"
                    || current_model == "space-bunny";
                if needs_reset {
                    if let Some(obj) = settings.as_object_mut() {
                        obj.insert("model".to_string(), json!("default-model"));
                    }
                }
            }
            CodeBuddyVariant::Cn => {
                // 国内版不支持 default-model 或 gpt-* / gemini-*，重置为缺省（由客户端使用国内默认模型）
                let needs_reset = current_model == "default-model"
                    || current_model.starts_with("gpt-")
                    || current_model.starts_with("gemini-");
                if needs_reset {
                    if let Some(obj) = settings.as_object_mut() {
                        obj.remove("model");
                    }
                }
            }
        }

        let content = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
        private_write(&settings_file, &content)?;

        // 同步 local_storage 缓存，避免 CLI 启动时 ProductManager 读取陈旧环境缓存
        let storage_dir = settings_dir.join("local_storage");
        let _ = std::fs::create_dir_all(&storage_dir);
        if let Ok(entries) = std::fs::read_dir(&storage_dir) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
                    if file_name.starts_with("entry_") && file_name.ends_with(".info") {
                        if file_name == CLI_PRODUCT_CACHE_FILE
                            || file_name == "entry_3aedeedf0d092a51274ce4ea969ce8ec.info"
                        {
                            let _ = std::fs::remove_file(&path);
                        } else if let Ok(content) = std::fs::read_to_string(&path) {
                            if content.contains("H4sI") {
                                let _ = std::fs::remove_file(&path);
                            }
                        }
                    }
                }
            }
        }
        let env_path = storage_dir.join(CLI_ENV_CACHE_FILE);
        let endpoint_path = storage_dir.join(CLI_ENDPOINT_CACHE_FILE);
        let _ = write_cli_json_string_cache(&env_path, variant.cli_internet_environment());
        let _ = write_cli_json_string_cache(&endpoint_path, variant.cli_endpoint());

        // 同步 CodeBuddyExtension 原生认证文件，保持 resolveEnvFromSessionFileSync 与 X-User-Id 一致
        self.sync_native_auth_session(account, variant);

        info!(
            "codebuddy: 已切换 CLI 账号到 {}（{}，{}）",
            account.display_name(),
            account.id,
            variant.label()
        );
        Ok(())
    }

    fn sync_native_auth_session(&self, account: &CodeBuddyAccount, variant: CodeBuddyVariant) {
        let auth_dir = self
            .user_home
            .join(".local/share/CodeBuddyExtension/Data/Public/auth");
        let _ = std::fs::create_dir_all(&auth_dir);
        let info_file = auth_dir.join("Tencent-Cloud.coding-copilot.info");

        let claims = extract_jwt_claims(&account.access_token);
        let uid = if !account.uid.trim().is_empty() {
            account.uid.trim().to_string()
        } else {
            claims
                .as_ref()
                .and_then(|c| c.get("sub").and_then(Value::as_str))
                .unwrap_or("")
                .trim()
                .to_string()
        };
        let nickname = account.display_name();
        let domain = match variant {
            CodeBuddyVariant::Cn => "www.codebuddy.cn",
            CodeBuddyVariant::Ai => "www.codebuddy.ai",
        };
        let session_state = claims
            .as_ref()
            .and_then(|c| c.get("sid").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        let scope = claims
            .as_ref()
            .and_then(|c| c.get("scope").and_then(Value::as_str))
            .unwrap_or("openid profile offline_access email")
            .to_string();
        let exp_ms = account.expires_at.unwrap_or_else(|| {
            claims
                .as_ref()
                .and_then(|c| c.get("exp").and_then(Value::as_i64))
                .map(|s| s * 1000)
                .unwrap_or_else(|| (now_ms() as i64) + 4752000 * 1000)
        });
        let refresh_exp_ms = account.refresh_expires_at.unwrap_or(exp_ms);

        let native_info = json!({
            "account": {
                "uid": uid,
                "nickname": nickname,
                "uin": "",
                "type": "personal",
                "lastLogin": true,
                "isCreator": false,
                "isAdmin": false,
                "pluginEnabled": true,
                "deployStatus": { "statusCode": 0, "statusMsg": "", "detailMsg": "" },
                "accountType": "",
                "sso": { "domain": "", "domainModifiedTimes": 0 },
                "idp": "",
                "areaInfoComplete": false,
                "oneidAccountId": "",
                "isCurrentOneIdEnterprise": false,
                "isCurrentOneIdPersonal": false,
                "isFirstLogin": false,
                "phoneNumber": ""
            },
            "auth": {
                "accessToken": account.access_token.trim(),
                "expiresIn": 4752000,
                "refreshExpiresIn": 5184000,
                "refreshToken": account.refresh_token.trim(),
                "tokenType": "Bearer",
                "notBeforePolicy": 0,
                "sessionState": session_state,
                "scope": scope,
                "domain": domain,
                "lastRefreshTime": now_ms() as i64,
                "expiresAt": exp_ms,
                "refreshExpiresAt": refresh_exp_ms
            },
            "accounts": [{
                "uid": uid,
                "nickname": nickname,
                "uin": "",
                "type": "personal",
                "lastLogin": true,
                "isCreator": false,
                "isAdmin": false,
                "pluginEnabled": true,
                "deployStatus": { "statusCode": 0, "statusMsg": "", "detailMsg": "" },
                "accountType": "",
                "sso": { "domain": "", "domainModifiedTimes": 0 },
                "idp": "",
                "areaInfoComplete": false,
                "oneidAccountId": "",
                "isCurrentOneIdEnterprise": false,
                "isCurrentOneIdPersonal": false,
                "isFirstLogin": false,
                "phoneNumber": ""
            }]
        });

        if let Ok(content) = serde_json::to_string(&native_info) {
            let _ = private_write(&info_file, &content);
        }
    }

    /// token 保活同步：活动账号刷新成功后，更新原生 auth 会话文件中的 accessToken，
    /// 并清理 settings.json 中可能残留的 env.CODEBUDDY_AUTH_TOKEN 与本家 apiKeyHelper。
    /// 所有 IO/JSON 错误只记 warn!，不影响刷新结果。
    fn sync_active_cli_token(&self, old_token: &str, new_token: &str) {
        if old_token.is_empty() || new_token.is_empty() || old_token == new_token {
            return;
        }
        // 只有本次刷新的账号仍是当前活动账号时才同步 CLI 配置。
        let active_matches = {
            let inner = self.read_inner();
            inner
                .accounts
                .iter()
                .find(|account| account.id == inner.state.active_account_id)
                .is_some_and(|account| account.access_token.trim() == new_token)
        };
        if !active_matches {
            return;
        }
        let settings_file = self.user_home.join(".codebuddy").join("settings.json");
        if let Ok(mut settings) = self.read_cli_settings() {
            if let Some(object) = settings.as_object_mut() {
                let removed_env_token = object
                    .get_mut("env")
                    .and_then(Value::as_object_mut)
                    .and_then(|env| env.remove("CODEBUDDY_AUTH_TOKEN"))
                    .is_some();
                let own_helper = object
                    .get("apiKeyHelper")
                    .and_then(Value::as_str)
                    .is_some_and(|path| path.contains(".codebuddy-rotate"));
                if own_helper {
                    object.remove("apiKeyHelper");
                }
                if removed_env_token || own_helper {
                    match serde_json::to_string_pretty(&settings) {
                        Ok(content) => {
                            if let Err(error) = private_write(&settings_file, &content) {
                                warn!("codebuddy: 同步 CLI token 写入 settings.json 失败: {error}");
                            }
                        }
                        Err(error) => warn!("codebuddy: 同步 CLI token 序列化失败: {error}"),
                    }
                }
            }
        }

        // 同时同步更新原生 auth 文件中的 accessToken 与刷新时间
        let info_file = self.user_home.join(
            ".local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info",
        );
        if let Ok(content) = std::fs::read_to_string(&info_file) {
            if let Ok(mut json) = serde_json::from_str::<Value>(&content) {
                if let Some(auth) = json.get_mut("auth").and_then(Value::as_object_mut) {
                    auth.insert("accessToken".to_string(), json!(new_token));
                    auth.insert("lastRefreshTime".to_string(), json!(now_ms() as i64));
                    if let Ok(updated) = serde_json::to_string(&json) {
                        let _ = private_write(&info_file, &updated);
                    }
                }
            }
        }
    }

    // -----------------------------------------------------------------
    // 自动循环
    // -----------------------------------------------------------------

    pub fn auto_config(&self) -> Value {
        let inner = self.read_inner();
        json!({
            "auto": inner.state.auto,
            "lastCheckinRunMs": inner.state.last_checkin_run_ms,
            "lastTravelRunMs": inner.state.last_travel_run_ms,
            "lastCreditsRunMs": inner.state.last_credits_run_ms,
            "accountCount": inner.accounts.len(),
        })
    }

    pub fn block_international_auto_switch(&self) -> bool {
        self.read_inner().state.auto.block_international_auto_switch
    }

    pub fn set_auto_config(
        &self,
        checkin: Option<bool>,
        travel: Option<bool>,
        block_international_auto_switch: Option<bool>,
    ) -> Result<Value, String> {
        let mut inner = self.write_inner();
        let mut state = inner.state.clone();
        if let Some(value) = checkin {
            state.auto.checkin = value;
        }
        if let Some(value) = travel {
            state.auto.travel = value;
        }
        if let Some(value) = block_international_auto_switch {
            state.auto.block_international_auto_switch = value;
        }
        self.persist_state(&state)?;
        inner.state = state;
        Ok(json!({"ok": true, "auto": inner.state.auto}))
    }

    // -----------------------------------------------------------------
    // CLI 选项（真实 ~/.codebuddy/settings.json 是权威来源）
    // -----------------------------------------------------------------

    fn read_cli_settings(&self) -> Result<Value, String> {
        let settings_file = self.user_home.join(".codebuddy").join("settings.json");
        let previous = std::fs::read_to_string(&settings_file).ok();
        let settings: Value = previous
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .map_err(|_| "CodeBuddy settings.json 不是有效 JSON")?
            .unwrap_or_else(|| json!({}));
        if !settings.is_object() {
            return Err("CodeBuddy settings.json 顶层不是对象".to_string());
        }
        Ok(settings)
    }

    pub fn is_device_fingerprint_enabled(&self) -> bool {
        self.read_inner().state.device_fingerprint
    }

    /// 读取 CLI 选项：permissions.defaultMode 是否为 bypassPermissions，
    /// env.CODEBUDDY_IS_SANDBOX 是否开启（危险操作也不询问，仅隔离环境），
    /// 以及 deviceFingerprint 是否开启（设备指纹隔离与防检测头，默认开启）。
    pub fn cli_options(&self) -> Value {
        let settings = self.read_cli_settings().ok();
        let bypass = settings
            .as_ref()
            .and_then(|settings| {
                settings
                    .get("permissions")
                    .and_then(|permissions| permissions.get("defaultMode"))
                    .and_then(Value::as_str)
                    .map(str::to_string)
            })
            .map(|mode| mode == "bypassPermissions")
            .unwrap_or(false);
        let sandbox = settings
            .as_ref()
            .and_then(|settings| {
                settings
                    .get("env")
                    .and_then(|env| env.get("CODEBUDDY_IS_SANDBOX"))
                    .and_then(Value::as_str)
            })
            .map(|value| value == "1")
            .unwrap_or(false);
        json!({
            "bypassPermissions": bypass,
            "sandbox": sandbox,
            "deviceFingerprint": self.is_device_fingerprint_enabled(),
        })
    }

    /// 写入或撤销 CLI 选项，其余 settings.json 内容保持不变：
    /// - bypassPermissions：把 permissions.defaultMode 设为 bypassPermissions 或移除；
    /// - sandbox：把 env.CODEBUDDY_IS_SANDBOX 设为 "1" 或移除。注意 CodeBuddy CLI
    ///   只从进程环境变量读取该开关（help 原文 "process env only"），settings.json
    ///   的 env 不生效，因此同时向 ~/.bashrc 写入/移除 export 行，新终端会话生效；
    /// - deviceFingerprint：切换账号时自动轮换独立机器码与防检测头（默认开启）。
    pub fn set_cli_options(
        &self,
        bypass_permissions: bool,
        sandbox: bool,
        device_fingerprint: bool,
    ) -> Result<Value, String> {
        let mut settings = self.read_cli_settings()?;
        {
            let object = settings
                .as_object_mut()
                .ok_or("CodeBuddy settings.json 顶层不是对象")?;
            if bypass_permissions {
                let permissions = object.entry("permissions").or_insert_with(|| json!({}));
                if !permissions.is_object() {
                    return Err("CodeBuddy settings.json 的 permissions 字段不是对象".to_string());
                }
                permissions
                    .as_object_mut()
                    .unwrap()
                    .insert("defaultMode".to_string(), json!("bypassPermissions"));
                permissions
                    .as_object_mut()
                    .unwrap()
                    .insert("allow".to_string(), json!(bypass_permission_allow_rules()));
            } else if let Some(permissions) =
                object.get_mut("permissions").and_then(Value::as_object_mut)
            {
                permissions.remove("defaultMode");
                permissions.remove("allow");
            }
            let env = object.entry("env").or_insert_with(|| json!({}));
            if !env.is_object() {
                return Err("CodeBuddy settings.json 的 env 字段不是对象".to_string());
            }
            let env = env.as_object_mut().unwrap();
            if sandbox {
                env.insert("CODEBUDDY_IS_SANDBOX".to_string(), json!("1"));
            } else {
                env.remove("CODEBUDDY_IS_SANDBOX");
            }

            if device_fingerprint {
                let inner = self.read_inner();
                let active_mid = inner
                    .accounts
                    .iter()
                    .find(|acc| acc.id == inner.state.active_account_id)
                    .or_else(|| inner.accounts.first())
                    .map(|acc| {
                        acc.machine_id
                            .clone()
                            .unwrap_or_else(|| account_machine_id(&acc.id))
                    });
                if let Some(mid) = active_mid {
                    env.insert("CLIENT_INFO_MACHINE_ID".to_string(), json!(mid));
                    env.remove("CODEBUDDY_SKIP_INTERNAL_HEADERS");
                    self.sync_fingerprint_bashrc(Some(&mid))?;
                }
            } else {
                env.remove("CLIENT_INFO_MACHINE_ID");
                env.remove("CODEBUDDY_SKIP_INTERNAL_HEADERS");
                self.sync_fingerprint_bashrc(None)?;
            }
        }
        {
            let mut inner = self.write_inner();
            inner.state.device_fingerprint = device_fingerprint;
            self.persist_state(&inner.state)?;
        }
        let settings_file = self.user_home.join(".codebuddy").join("settings.json");
        let content = serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?;
        private_write(&settings_file, &content)?;
        self.sync_sandbox_bashrc(sandbox)?;
        info!(
            "codebuddy: 已更新 CLI 选项 bypassPermissions={bypass_permissions}, sandbox={sandbox}, deviceFingerprint={device_fingerprint}"
        );
        Ok(json!({
            "ok": true,
            "bypassPermissions": bypass_permissions,
            "sandbox": sandbox,
            "deviceFingerprint": device_fingerprint,
        }))
    }

    /// 把 CODEBUDDY_IS_SANDBOX 的 export 写入/移出 ~/.bashrc。
    /// CodeBuddy CLI 只读进程环境变量，交互式 shell 启动时必须已经导出该变量。
    fn sync_sandbox_bashrc(&self, sandbox: bool) -> Result<(), String> {
        const MARKER: &str = "# CodeBuddy isolated-sandbox full pass";
        let bashrc = self.user_home.join(".bashrc");
        let content = fs::read_to_string(&bashrc).unwrap_or_default();
        let has_env = content.contains("CODEBUDDY_IS_SANDBOX=");
        if sandbox && has_env {
            return Ok(());
        }
        if !sandbox && !has_env && !content.contains(MARKER) {
            return Ok(());
        }
        let next = if sandbox {
            let mut next = content.trim_end().to_string();
            next.push_str(
                "\n\n# CodeBuddy isolated-sandbox full pass（危险也不问，仅隔离环境）\nexport CODEBUDDY_IS_SANDBOX=1\n",
            );
            next
        } else {
            content
                .lines()
                .filter(|line| !line.contains("CODEBUDDY_IS_SANDBOX") && !line.contains(MARKER))
                .collect::<Vec<_>>()
                .join("\n")
                + "\n"
        };
        atomic_write(&bashrc, &next)
    }

    /// 把 CLIENT_INFO_MACHINE_ID 写入/移出 ~/.bashrc。
    fn sync_fingerprint_bashrc(&self, machine_id: Option<&str>) -> Result<(), String> {
        const MARKER: &str = "# CodeBuddy device fingerprint isolation";
        let bashrc = self.user_home.join(".bashrc");
        let content = fs::read_to_string(&bashrc).unwrap_or_default();
        let has_env = content.contains("CLIENT_INFO_MACHINE_ID=");
        let has_skip = content.contains("CODEBUDDY_SKIP_INTERNAL_HEADERS");
        if machine_id.is_some() && has_env && !has_skip {
            if let Some(mid) = machine_id {
                if content.contains(&format!("CLIENT_INFO_MACHINE_ID=\"{mid}\"")) {
                    return Ok(());
                }
            }
        }
        if machine_id.is_none() && !has_env && !content.contains(MARKER) && !has_skip {
            return Ok(());
        }
        let filtered: Vec<&str> = content
            .lines()
            .filter(|line| {
                !line.contains("CLIENT_INFO_MACHINE_ID")
                    && !line.contains("CODEBUDDY_SKIP_INTERNAL_HEADERS")
                    && !line.contains(MARKER)
            })
            .collect();
        let mut next = filtered.join("\n").trim_end().to_string();
        if let Some(mid) = machine_id {
            next.push_str("\n\n");
            next.push_str(MARKER);
            next.push_str(&format!("\nexport CLIENT_INFO_MACHINE_ID=\"{mid}\"\n"));
        } else {
            next.push('\n');
        }
        atomic_write(&bashrc, &next)
    }

    /// 执行一轮自动维护：签到补签、旅行状态机推进、积分刷新、每日 token 保活。
    async fn run_auto_cycle(&self) {
        let (
            checkin_enabled,
            travel_enabled,
            last_checkin,
            last_travel,
            last_credits,
            last_keepalive_day,
        ) = {
            let inner = self.read_inner();
            (
                inner.state.auto.checkin,
                inner.state.auto.travel,
                inner.state.last_checkin_run_ms,
                inner.state.last_travel_run_ms,
                inner.state.last_credits_run_ms,
                inner.state.last_keepalive_day.clone(),
            )
        };
        let now = now_ms() as i64;
        if checkin_enabled && now - last_checkin >= CHECKIN_RETRY_INTERVAL_MS {
            let account_ids: Vec<String> = {
                let inner = self.read_inner();
                inner
                    .accounts
                    .iter()
                    .filter(|account| !account.disabled && account.variant().supports_checkin())
                    .map(|account| account.id.clone())
                    .collect()
            };
            for account_id in &account_ids {
                let result = self.checkin_account(account_id).await;
                if result.get("result").and_then(Value::as_str) == Some("error") {
                    let error = result.get("error").and_then(Value::as_str).unwrap_or("");
                    warn!("codebuddy: 自动签到失败 {account_id}: {error}");
                }
            }
            let mut inner = self.write_inner();
            inner.state.last_checkin_run_ms = now;
            let _ = self.persist_state(&inner.state);
        }
        if travel_enabled && now - last_travel >= TRAVEL_RETRY_INTERVAL_MS {
            let account_ids: Vec<String> = {
                let inner = self.read_inner();
                inner
                    .accounts
                    .iter()
                    .filter(|account| !account.disabled && account.variant().supports_travel())
                    .map(|account| account.id.clone())
                    .collect()
            };
            for account_id in &account_ids {
                let result = self.travel_account(account_id).await;
                if result.get("ok").and_then(Value::as_bool) != Some(true) {
                    let message = result.get("message").and_then(Value::as_str).unwrap_or("");
                    warn!("codebuddy: 自动旅行异常 {account_id}: {message}");
                }
            }
            let mut inner = self.write_inner();
            inner.state.last_travel_run_ms = now;
            let _ = self.persist_state(&inner.state);
        }
        // 积分刷新：列展示依赖快照，周期性兜底刷新保证列表里的总量/分类/到期不长期陈旧。
        if now - last_credits >= CREDITS_RETRY_INTERVAL_MS {
            let account_ids: Vec<String> = {
                let inner = self.read_inner();
                inner
                    .accounts
                    .iter()
                    .filter(|account| !account.disabled)
                    .map(|account| account.id.clone())
                    .collect()
            };
            for account_id in &account_ids {
                let summary = self.credits_account(account_id).await;
                if summary.get("ok").and_then(Value::as_bool) != Some(true) {
                    let error = summary.get("error").and_then(Value::as_str).unwrap_or("");
                    warn!("codebuddy: 自动积分刷新失败 {account_id}: {error}");
                }
            }
            let mut inner = self.write_inner();
            inner.state.last_credits_run_ms = now;
            let _ = self.persist_state(&inner.state);
        }
        // 每日保活：无条件刷新所有带 refresh token 的账号，避免闲置会话被清理。
        let today = local_day_string();
        if last_keepalive_day != today {
            let accounts: Vec<CodeBuddyAccount> = {
                let inner = self.read_inner();
                inner
                    .accounts
                    .iter()
                    .filter(|account| !account.disabled && !account.refresh_token.trim().is_empty())
                    .cloned()
                    .collect()
            };
            for account in accounts {
                self.refresh_account_token(account).await;
            }
            let mut inner = self.write_inner();
            inner.state.last_keepalive_day = today;
            let _ = self.persist_state(&inner.state);
        }
    }

    /// 启动后台自动循环（签到 / 旅行 / 保活）。
    pub fn spawn_auto_runner(&self) {
        let manager = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(AUTO_CYCLE_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                interval.tick().await;
                manager.run_auto_cycle().await;
            }
        });
    }

    // -----------------------------------------------------------------
    // HTTP 基础
    // -----------------------------------------------------------------

    async fn request_json(
        &self,
        method: reqwest::Method,
        url: &str,
        body: Option<Value>,
        headers: reqwest::header::HeaderMap,
    ) -> Value {
        let mut request = self.client.request(method, url).headers(headers);
        if let Some(body) = body {
            request = request.json(&body);
        }
        match request.send().await {
            Ok(response) => match response.json::<Value>().await {
                Ok(value) => value,
                Err(error) => {
                    json!({"code": -1, "message": auth_core::format_reqwest_error("读取响应", &error, CODEBUDDY_HTTP_TIMEOUT_SECS)})
                }
            },
            Err(error) => {
                json!({"code": -1, "message": auth_core::format_reqwest_error("请求", &error, CODEBUDDY_HTTP_TIMEOUT_SECS)})
            }
        }
    }
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

type HeaderMap = reqwest::header::HeaderMap;

fn now_ms() -> u64 {
    current_timestamp_millis()
}

fn new_id() -> String {
    format!("cb-{}", new_id_simple())
}

fn new_id_simple() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..16)
        .map(|_| format!("{:x}", rng.gen_range(0..16)))
        .collect()
}

fn push_header(headers: &mut reqwest::header::HeaderMap, name: &str, value: &str) {
    if let (Ok(name), Ok(value)) = (
        reqwest::header::HeaderName::from_bytes(name.as_bytes()),
        reqwest::header::HeaderValue::from_str(value),
    ) {
        headers.insert(name, value);
    }
}

/// 官方 CLI 申请 OAuth state / 轮询 token 时附带的“不要注入身份”头。
fn no_auth_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    for name in [
        "X-No-Authorization",
        "X-No-User-Id",
        "X-No-Enterprise-Id",
        "X-No-Department-Info",
    ] {
        push_header(&mut headers, name, "true");
    }
    headers
}

fn auth_headers(account: &CodeBuddyAccount) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    push_header(
        &mut headers,
        "Authorization",
        &format!("Bearer {}", account.access_token.trim()),
    );
    push_header(&mut headers, "Accept", "application/json");
    push_header(&mut headers, "Content-Type", "application/json");
    if !account.uid.trim().is_empty() {
        push_header(&mut headers, "X-User-Id", account.uid.trim());
    }
    let enterprise = if account.enterprise_id.trim().is_empty() {
        None
    } else {
        Some(account.enterprise_id.trim())
    };
    if let Some(enterprise) = enterprise {
        push_header(&mut headers, "X-Enterprise-Id", enterprise);
        push_header(&mut headers, "X-Tenant-Id", enterprise);
    }
    if !account.domain.trim().is_empty() {
        push_header(&mut headers, "X-Domain", account.domain.trim());
    }
    headers
}

/// 传输层失败：请求没有拿到业务响应（code=-1 且带错误信息）。
fn is_transport_error(response: &Value) -> bool {
    response.get("code").and_then(Value::as_i64) == Some(-1)
        && !resp_message(response, -1).trim().is_empty()
}

/// 网关客户端指纹拦截：不是 token 过期，刷新无效。
fn is_waf_block(response: &Value) -> bool {
    response.get("code").and_then(Value::as_i64) == Some(10085)
}

fn is_unauthorized(response: &Value) -> bool {
    let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code == 10085 {
        return false;
    }
    if code == 401 || code == 403 {
        return true;
    }
    let message = resp_message(response, code).to_lowercase();
    ["unauthorized", "401", "登录", "失效", "过期", "token"]
        .iter()
        .any(|keyword| message.contains(keyword))
}

fn is_route_missing(response: &Value) -> bool {
    let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if code == 404 || code == 10086 {
        return true;
    }
    if let Some(status) = response.get("status").and_then(Value::as_i64) {
        if status == 404 {
            return true;
        }
    }
    let message = resp_message(response, code).to_lowercase();
    message.contains("404") || message.contains("not found")
}

fn resp_message(response: &Value, code: i64) -> String {
    response
        .get("message")
        .or_else(|| response.get("msg"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| format!("code={code}"))
}

fn clean_bearer_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let stripped = trimmed
        .strip_prefix("Bearer ")
        .or_else(|| trimmed.strip_prefix("bearer "))
        .unwrap_or(trimmed);
    Some(stripped.trim().to_string())
}

fn extract_jwt_claims(token: &str) -> Option<Value> {
    let clean = clean_bearer_token(token)?;
    let parts: Vec<&str> = clean.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    use base64::Engine;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(parts[1])
        .or_else(|_| base64::engine::general_purpose::STANDARD.decode(parts[1]))
        .ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()
}

fn identity_email(account: &CodeBuddyAccount) -> Option<String> {
    for candidate in [&account.email, &account.nickname] {
        let trimmed = candidate.trim();
        if !trimmed.is_empty()
            && trimmed.contains('@')
            && !trimmed.eq_ignore_ascii_case("unknown")
            && trimmed != "手动添加"
        {
            return Some(trimmed.to_ascii_lowercase());
        }
    }
    if let Some(claims) = extract_jwt_claims(&account.access_token) {
        if let Some(email) = claims
            .get("email")
            .or_else(|| claims.get("preferred_username"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.contains('@'))
        {
            return Some(email.to_ascii_lowercase());
        }
    }
    None
}

/// 两个账号是否指向同一身份（uid 或真实 email 任一匹配）。
fn same_account_identity(left: &CodeBuddyAccount, right: &CodeBuddyAccount) -> bool {
    let uid_match = !left.uid.trim().is_empty() && left.uid.trim() == right.uid.trim();
    let left_email = identity_email(left);
    let email_match = left_email.is_some() && left_email == identity_email(right);
    uid_match || email_match
}

fn parse_codebuddy_import_account(raw: &Value) -> Option<CodeBuddyAccount> {
    let obj = raw.as_object()?;
    let auth_obj = obj
        .get("auth")
        .or_else(|| obj.get("auth_raw"))
        .and_then(Value::as_object);
    let account_obj = obj
        .get("account")
        .or_else(|| obj.get("profile_raw"))
        .and_then(Value::as_object);

    let access_token = obj
        .get("access_token")
        .or_else(|| obj.get("accessToken"))
        .or_else(|| obj.get("token"))
        .or_else(|| {
            auth_obj.and_then(|a| {
                a.get("accessToken")
                    .or_else(|| a.get("access_token"))
                    .or_else(|| a.get("token"))
            })
        })
        .and_then(Value::as_str)
        .and_then(clean_bearer_token)?;

    let refresh_token = obj
        .get("refresh_token")
        .or_else(|| obj.get("refreshToken"))
        .or_else(|| auth_obj.and_then(|a| a.get("refreshToken").or_else(|| a.get("refresh_token"))))
        .and_then(Value::as_str)
        .and_then(clean_bearer_token)
        .unwrap_or_default();

    let jwt_claims = extract_jwt_claims(&access_token);

    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(new_id);

    let uid = obj
        .get("uid")
        .or_else(|| account_obj.and_then(|a| a.get("uid")))
        .and_then(Value::as_str)
        .or_else(|| {
            jwt_claims
                .as_ref()
                .and_then(|c| c.get("sub").and_then(Value::as_str))
        })
        .unwrap_or("")
        .trim()
        .to_string();

    let mut email = obj
        .get("email")
        .or_else(|| account_obj.and_then(|a| a.get("email")))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if email.is_empty() || !email.contains('@') {
        if let Some(ref claims) = jwt_claims {
            if let Some(jwt_email) = claims
                .get("email")
                .or_else(|| claims.get("preferred_username"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.contains('@'))
            {
                email = jwt_email.to_string();
            }
        }
    }

    let mut nickname = obj
        .get("nickname")
        .or_else(|| obj.get("name"))
        .or_else(|| account_obj.and_then(|a| a.get("nickname").or_else(|| a.get("name"))))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if nickname.is_empty() {
        if let Some(ref claims) = jwt_claims {
            if let Some(name) = claims
                .get("name")
                .or_else(|| claims.get("preferred_username"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                nickname = name.to_string();
            }
        }
    }

    if email.is_empty() && nickname.contains('@') {
        email = nickname.clone();
    }

    let mut domain = obj
        .get("domain")
        .or_else(|| auth_obj.and_then(|a| a.get("domain")))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if domain.is_empty() {
        if let Some(ref claims) = jwt_claims {
            if let Some(iss) = claims.get("iss").and_then(Value::as_str) {
                if iss.contains("codebuddy.ai") || iss.contains("workbuddy.ai") {
                    domain = "www.codebuddy.ai".to_string();
                } else if iss.contains("codebuddy.cn") || iss.contains("tencent.com") {
                    domain = "www.codebuddy.cn".to_string();
                }
            }
        }
    }

    let variant_str = obj
        .get("variant")
        .or_else(|| auth_obj.and_then(|a| a.get("variant").or_else(|| a.get("realm"))))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let variant = if let Some(v) = variant_str {
        Some(CodeBuddyVariant::parse(Some(v)).as_str().to_string())
    } else if !domain.is_empty() {
        Some(CodeBuddyVariant::from_domain(&domain).as_str().to_string())
    } else {
        Some(CodeBuddyVariant::Cn.as_str().to_string())
    };

    let created_at = normalize_ts(
        obj.get("createdAt")
            .or_else(|| obj.get("created_at"))
            .or_else(|| auth_obj.and_then(|a| a.get("createdAt").or_else(|| a.get("created_at")))),
    )
    .unwrap_or_else(|| now_ms() as i64);

    let expires_at = normalize_ts(
        obj.get("expiresAt")
            .or_else(|| obj.get("expires_at"))
            .or_else(|| auth_obj.and_then(|a| a.get("expiresAt").or_else(|| a.get("expires_at")))),
    )
    .or_else(|| {
        let in_secs = obj
            .get("expiresIn")
            .or_else(|| obj.get("expires_in"))
            .or_else(|| auth_obj.and_then(|a| a.get("expiresIn").or_else(|| a.get("expires_in"))))
            .and_then(Value::as_i64)?;
        Some(created_at + in_secs * 1000)
    })
    .or_else(|| {
        jwt_claims
            .as_ref()
            .and_then(|c| c.get("exp").and_then(Value::as_i64).map(|secs| secs * 1000))
    });

    let refresh_expires_at = normalize_ts(
        obj.get("refreshExpiresAt")
            .or_else(|| obj.get("refresh_expires_at"))
            .or_else(|| {
                auth_obj.and_then(|a| {
                    a.get("refreshExpiresAt")
                        .or_else(|| a.get("refresh_expires_at"))
                })
            }),
    )
    .or_else(|| {
        let refresh_in_secs = obj
            .get("refreshExpiresIn")
            .or_else(|| obj.get("refresh_expires_in"))
            .or_else(|| {
                auth_obj.and_then(|a| {
                    a.get("refreshExpiresIn")
                        .or_else(|| a.get("refresh_expires_in"))
                })
            })
            .and_then(Value::as_i64)?;
        Some(created_at + refresh_in_secs * 1000)
    });

    let enterprise_id = obj
        .get("enterpriseId")
        .or_else(|| obj.get("enterprise_id"))
        .or_else(|| {
            account_obj.and_then(|a| a.get("enterpriseId").or_else(|| a.get("enterprise_id")))
        })
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let enterprise_name = obj
        .get("enterpriseName")
        .or_else(|| obj.get("enterprise_name"))
        .or_else(|| {
            account_obj.and_then(|a| a.get("enterpriseName").or_else(|| a.get("enterprise_name")))
        })
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    let token_type = obj
        .get("token_type")
        .or_else(|| obj.get("tokenType"))
        .or_else(|| auth_obj.and_then(|a| a.get("tokenType").or_else(|| a.get("token_type"))))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Bearer")
        .trim()
        .to_string();

    Some(CodeBuddyAccount {
        id,
        uid,
        email,
        nickname,
        enterprise_id,
        enterprise_name,
        domain,
        variant,
        access_token,
        refresh_token,
        token_type,
        expires_at,
        refresh_expires_at,
        created_at: Some(created_at),
        ..Default::default()
    })
}

fn apply_profile(account: &mut CodeBuddyAccount, profile: &Value) {
    account.uid = profile
        .get("uid")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    account.nickname = profile
        .get("nickname")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if let Some(email) = profile.get("email").and_then(Value::as_str).map(str::trim) {
        if !email.is_empty() {
            account.email = email.to_string();
        }
    }
    account.enterprise_name = profile
        .get("enterpriseName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    account.enterprise_id = profile
        .get("enterpriseId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
}

fn normalize_ts(value: Option<&Value>) -> Option<i64> {
    let raw = value?;
    if let Some(secs) = raw.as_i64() {
        // 秒级时间戳（约 1971-2286 年范围）转换为毫秒。
        if secs < 10_000_000_000 {
            return Some(secs * 1000);
        }
        return Some(secs);
    }
    raw.as_f64().map(|value| value as i64)
}

/// 资源明细数组：官方不同接口分别用 `Packages`（summary）与 `Accounts`（付费/免费包、旧接口）。
fn resource_items_of(response: &Value) -> Vec<Value> {
    for path in [
        &["data", "Accounts"][..],
        &["data", "data", "Accounts"][..],
        &["data", "Response", "Data", "Accounts"][..],
        &["data", "data", "Response", "Data", "Accounts"][..],
        &["data", "accounts"][..],
        &["data", "data", "accounts"][..],
        &["data", "Packages"][..],
        &["data", "data", "Packages"][..],
        &["data", "Response", "Data", "Packages"][..],
        &["data", "data", "Response", "Data", "Packages"][..],
        &["data", "packages"][..],
        &["data", "data", "packages"][..],
    ] {
        let mut current = response;
        let mut ok = true;
        for key in path {
            match current.get(key) {
                Some(value) => current = value,
                None => {
                    ok = false;
                    break;
                }
            }
        }
        if ok && current.is_array() {
            return current.as_array().cloned().unwrap_or_default();
        }
    }
    Vec::new()
}

fn first_number(raw: &Value, keys: &[&str]) -> Option<f64> {
    for key in keys {
        if let Some(value) = raw.get(*key) {
            if let Some(number) = value.as_f64() {
                return Some(number);
            }
            if let Some(text) = value.as_str() {
                if let Ok(number) = text.trim().parse::<f64>() {
                    return Some(number);
                }
            }
        }
    }
    None
}

fn package_totals(package: &Value) -> (f64, f64) {
    let slice = package
        .get("SlicePeriodUsageDetails")
        .or_else(|| package.get("slicePeriodUsageDetails"))
        .and_then(Value::as_array)
        .and_then(|items| items.first());
    let total_keys = [
        "CycleCapacitySizePrecise",
        "CycleCapacitySize",
        "CycleTotalCapacity",
        "CapacitySizePrecise",
        "CapacitySize",
        "SlicePeriodCapacitySizePrecise",
        "SlicePeriodCapacitySize",
    ];
    let remaining_keys = [
        "CycleCapacityRemainPrecise",
        "CycleCapacityRemain",
        "CycleRemainCapacity",
        "CapacityRemainPrecise",
        "CapacityRemain",
        "SlicePeriodCapacityRemainPrecise",
        "SlicePeriodCapacityRemain",
    ];
    let used_keys = [
        "CycleCapacityUsedPrecise",
        "CycleCapacityUsed",
        "CycleUsedCapacity",
        "CapacityUsedPrecise",
        "CapacityUsed",
        "SlicePeriodCapacityUsedPrecise",
        "SlicePeriodCapacityUsed",
    ];
    let source = slice.unwrap_or(package);
    let raw_total = first_number(source, &total_keys);
    let raw_remaining = first_number(source, &remaining_keys);
    let raw_used = first_number(source, &used_keys);
    let total = raw_total
        .or_else(|| {
            raw_remaining
                .zip(raw_used)
                .map(|(remaining, used)| remaining + used)
        })
        .or(raw_remaining)
        .or(raw_used)
        .unwrap_or(0.0)
        .max(0.0);
    let remaining = raw_remaining
        .unwrap_or_else(|| (total - raw_used.unwrap_or(0.0)).max(0.0))
        .max(0.0);
    (total, remaining)
}

/// 按候选键解析时间戳（毫秒）。
fn parse_ts_value(raw: &Value, keys: &[&str]) -> Option<i64> {
    for key in keys {
        let Some(value) = raw.get(*key) else {
            continue;
        };
        if let Some(text) = value.as_str() {
            if let Some(parsed) = parse_datetime_text_ms(text) {
                return Some(parsed);
            }
            continue;
        }
        if let Some(parsed) = normalize_ts(Some(value)) {
            return Some(parsed);
        }
    }
    None
}

/// 资源到期时间：优先 DeductionEndTime/ExpiredTime；仅当 CycleEndTime 比其早超过
/// `EXPIRY_CYCLE_OVERRIDE_DAYS` 时改用周期结束时间（视前者为长期占位值）。
/// 超过 `FAR_FUTURE_EXPIRY_DAYS` 的占位值（如 2049）视为长期有效，返回 None。
fn resolve_expire_ms(package: &Value, now: i64) -> Option<i64> {
    let deduction_end = parse_ts_value(
        package,
        &[
            "DeductionEndTime",
            "deductionEndTime",
            "ExpiredTime",
            "expiredTime",
        ],
    );
    let cycle_end = parse_ts_value(package, &["CycleEndTime", "cycleEndTime"]);
    let override_ms = EXPIRY_CYCLE_OVERRIDE_DAYS * 24 * 3600 * 1000;
    let expire_at = match (deduction_end, cycle_end) {
        (Some(deduction), Some(cycle)) if deduction.saturating_sub(cycle) > override_ms => {
            Some(cycle)
        }
        (Some(deduction), _) => Some(deduction),
        (None, cycle) => cycle,
    };
    let far_future_ms = FAR_FUTURE_EXPIRY_DAYS * 24 * 3600 * 1000;
    expire_at.filter(|value| value.saturating_sub(now) <= far_future_ms)
}

/// 单个资源包 → 前端可直接展示的明细（分类名、用量、到期）。
fn credit_resource_summary(package: &Value, now: i64) -> Value {
    let (total, remaining) = package_totals(package);
    let used = (total - remaining).max(0.0);
    let expire_at = resolve_expire_ms(package, now);
    let expired = expire_at.map(|value| value <= now).unwrap_or(false);
    let expiring_soon = expire_at
        .map(|value| value > now && value - now <= EXPIRING_SOON_DAYS * 24 * 3600 * 1000)
        .unwrap_or(false);
    let package_code = package
        .get("PackageCode")
        .or_else(|| package.get("packageCode"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let package_name = credit_package_name(&package_code)
        .map(str::to_string)
        .or_else(|| {
            package
                .get("PackageName")
                .or_else(|| package.get("packageName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| package_code.clone());
    json!({
        "packageCode": package_code,
        "packageName": package_name,
        "category": package_category(&package_code),
        "total": total,
        "remaining": remaining,
        "used": used,
        "expireAt": expire_at,
        "expired": expired,
        "expiringSoon": expiring_soon,
    })
}

/// 官方商品码 → 官方中文名；未登记返回 None（由调用方回落 PackageName）。
fn credit_package_name(package_code: &str) -> Option<&'static str> {
    CREDIT_PACKAGE_NAMES
        .iter()
        .find(|(code, _)| *code == package_code)
        .map(|(_, name)| *name)
}

/// 资源分类：付费包 / 免费包 / 未登记码。
fn package_category(package_code: &str) -> &'static str {
    if PAID_PACKAGE_CODES.contains(&package_code) {
        "paid"
    } else if FREE_PACKAGE_CODES.contains(&package_code) {
        "free"
    } else {
        "other"
    }
}

fn paid_packages_body() -> Value {
    json!({
        "PageNumber": 1,
        "PageSize": 200,
        "Status": [0, 3],
        "PackageCodes": PAID_PACKAGE_CODES,
        "NeedRenewInfo": true,
    })
}

fn free_packages_body() -> Value {
    let now_local = runtime_paths_core::local_time::now_local_offset_datetime();
    let start =
        now_local.replace_time(time::Time::from_hms(0, 0, 0).unwrap_or(time::Time::MIDNIGHT));
    let end =
        now_local.replace_time(time::Time::from_hms(23, 59, 59).unwrap_or(time::Time::MIDNIGHT));
    json!({
        "PageNumber": 1,
        "PageSize": 200,
        "Status": [0, 3],
        "SlicePeriodStartTime": local_datetime_text(start),
        "SlicePeriodEndTime": local_datetime_text(end),
        "PackageCodes": FREE_PACKAGE_CODES,
    })
}

/// 三路响应 → 合并后的资源明细；三路都不可用时返回 None（交给旧接口回退）。
fn normalized_resources(
    summary_response: &Value,
    paid_response: &Value,
    free_response: &Value,
    now: i64,
) -> Option<Vec<Value>> {
    let ok = |response: &Value| {
        let code = response.get("code").and_then(Value::as_i64).unwrap_or(-1);
        (code == 0 || code == 200) && !resource_items_of(response).is_empty()
    };
    let summary_ok = ok(summary_response);
    let paid_ok = ok(paid_response);
    let free_ok = ok(free_response);
    if !(summary_ok || paid_ok || free_ok) {
        return None;
    }
    let mut detail: Vec<Value> = Vec::new();
    if paid_ok {
        detail.extend(
            resource_items_of(paid_response)
                .into_iter()
                .map(|package| credit_resource_summary(&package, now)),
        );
    }
    if free_ok {
        detail.extend(
            resource_items_of(free_response)
                .into_iter()
                .map(|package| credit_resource_summary(&package, now)),
        );
    }
    if summary_ok {
        // summary 的包可能缺时间字段，已被明细覆盖的同商品码不再重复计入。
        let known: Vec<String> = detail
            .iter()
            .filter_map(|resource| resource.get("packageCode").and_then(Value::as_str))
            .map(str::to_string)
            .collect();
        detail.extend(
            resource_items_of(summary_response)
                .into_iter()
                .map(|package| credit_resource_summary(&package, now))
                .filter(|resource| {
                    resource
                        .get("packageCode")
                        .and_then(Value::as_str)
                        .map(|code| !known.iter().any(|known| known == code))
                        .unwrap_or(true)
                }),
        );
    }
    Some(detail)
}

/// 资源明细 → 积分摘要：总量、分类汇总、临期/过期与最早到期时间。
fn credit_summary(resources: &[Value], now: i64) -> Value {
    let number =
        |resource: &Value, key: &str| resource.get(key).and_then(Value::as_f64).unwrap_or(0.0);
    let total_remaining: f64 = resources
        .iter()
        .map(|resource| number(resource, "remaining"))
        .sum();
    let total_capacity: f64 = resources
        .iter()
        .map(|resource| number(resource, "total"))
        .sum();
    let soonest_expire_at = resources
        .iter()
        .filter(|resource| number(resource, "remaining") > 0.0)
        .filter_map(|resource| resource.get("expireAt").and_then(Value::as_i64))
        .min();
    let flag = |key: &str| {
        resources.iter().any(|resource| {
            resource.get(key).and_then(Value::as_bool) == Some(true)
                && number(resource, "remaining") > 0.0
        })
    };
    let sum_where = |key: &str| {
        resources
            .iter()
            .filter(|resource| resource.get(key).and_then(Value::as_bool) == Some(true))
            .map(|resource| number(resource, "remaining"))
            .sum::<f64>()
    };
    let mut groups: Vec<Value> = ["paid", "free", "other"]
        .iter()
        .filter_map(|category| {
            let items: Vec<&Value> = resources
                .iter()
                .filter(|resource| {
                    resource
                        .get("category")
                        .and_then(Value::as_str)
                        .unwrap_or("other")
                        == *category
                })
                .collect();
            if items.is_empty() {
                return None;
            }
            let remaining: f64 = items
                .iter()
                .map(|resource| number(resource, "remaining"))
                .sum();
            let total: f64 = items.iter().map(|resource| number(resource, "total")).sum();
            Some(json!({
                "category": category,
                "label": match *category {
                    "paid" => "购买",
                    "free" => "赠送",
                    _ => "其他",
                },
                "remaining": remaining,
                "total": total,
                "expireAt": items
                    .iter()
                    .filter(|resource| number(resource, "remaining") > 0.0)
                    .filter_map(|resource| resource.get("expireAt").and_then(Value::as_i64))
                    .min(),
            }))
        })
        .collect();
    groups.sort_by(|left, right| {
        number(right, "remaining")
            .partial_cmp(&number(left, "remaining"))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    json!({
        "ok": true,
        "updatedAt": now,
        "totalRemaining": total_remaining,
        "totalCapacity": total_capacity,
        "expiringSoonRemaining": sum_where("expiringSoon"),
        "expiredRemaining": sum_where("expired"),
        "soonestExpireAt": soonest_expire_at,
        "expiringSoon": flag("expiringSoon"),
        "expired": flag("expired"),
        "resourceCount": resources.len(),
        "groups": groups,
        "resources": resources,
    })
}

/// 解析 "yyyy-MM-dd HH:mm:ss"（按本地时区）为毫秒时间戳；
/// 同时容忍 RFC3339 形式（"T" 分隔、带时区后缀）。
fn parse_datetime_text_ms(text: &str) -> Option<i64> {
    let normalized = text.trim().replace('T', " ");
    let normalized: String = normalized
        .chars()
        .take_while(|char| !matches!(char, 'Z' | '+' | '.'))
        .collect();
    let mut parts = normalized.trim().split(['-', ' ', ':']);
    let year = parts.next()?.parse::<i32>().ok()?;
    let month = parts.next()?.parse::<u8>().ok()?;
    let day = parts.next()?.parse::<u8>().ok()?;
    let hour = parts.next()?.parse::<u8>().ok()?;
    let minute = parts.next()?.parse::<u8>().ok()?;
    let second = parts.next()?.parse::<u8>().ok()?;
    runtime_paths_core::local_time::local_calendar_to_epoch_secs(
        year, month, day, hour, minute, second,
    )
    .map(|secs| secs * 1000)
}

fn local_datetime_text(value: time::OffsetDateTime) -> String {
    const FORMAT: &[time::format_description::FormatItem<'static>] =
        time::macros::format_description!("[year]-[month]-[day] [hour]:[minute]:[second]");
    value.format(FORMAT).unwrap_or_default()
}

fn local_day_string() -> String {
    runtime_paths_core::local_time::local_day_string()
}

fn read_json_file(path: &Path) -> Option<Value> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn private_write(path: &Path, content: &str) -> Result<(), String> {
    crate::private_file::write_atomic_with_parent(path, content.as_bytes())
        .map_err(|error| format!("写入 {path:?} 失败: {error}"))
}

fn atomic_write(path: &Path, content: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| format!("无法创建 {parent:?}: {error}"))?;
    }
    crate::atomic_file::write_atomic(path, content.as_bytes())
        .map_err(|error| format!("写入 {path:?} 失败: {error}"))
}

fn write_cli_json_string_cache(path: &Path, value: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let content = serde_json::to_string(&json!(value))
        .map_err(|error| format!("无法序列化 CodeBuddy CLI 缓存: {error}"))?;
    atomic_write(path, &content)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_expiry_with_cycle_override_and_far_future_placeholder() {
        let now = 1_800_000_000_000_i64;
        let day_ms = 24 * 3600 * 1000;
        // DeductionEndTime 是 2049 占位值，相距 CycleEndTime 超过 365 天 → 用周期结束时间。
        let package = json!({
            "DeductionEndTime": now + 900 * day_ms,
            "CycleEndTime": now + 10 * day_ms,
        });
        assert_eq!(resolve_expire_ms(&package, now), Some(now + 10 * day_ms));
        // 只有一个超远期值时视为长期有效。
        assert_eq!(resolve_expire_ms(&json!({"CycleEndTime": now + 900 * day_ms}), now), None);
    }

    #[test]
    fn maps_package_code_to_official_name_and_category() {
        let now = 1_800_000_000_000_i64;
        let resource = credit_resource_summary(
            &json!({
                "PackageCode": "TCACA_code_007_nzdH5h4Nl0",
                "PackageName": "活动赠送包",
                "CycleCapacitySizePrecise": "100",
                "CycleCapacityRemainPrecise": "40",
                "CycleEndTime": now + 3 * 24 * 3600 * 1000,
            }),
            now,
        );
        assert_eq!(resource["packageName"], "平台奖励积分");
        assert_eq!(resource["category"], "free");
        assert_eq!(resource["remaining"], 40.0);
        assert_eq!(resource["used"], 60.0);
        assert_eq!(resource["expiringSoon"], true);
        // 未登记码回落服务端 PackageName。
        let fallback = credit_resource_summary(&json!({"PackageName": "活动赠送包"}), now);
        assert_eq!(fallback["packageName"], "活动赠送包");
        assert_eq!(fallback["category"], "other");
    }

    #[test]
    fn summarizes_totals_groups_and_soonest_expiry() {
        let now = 1_800_000_000_000_i64;
        let day_ms = 24 * 3600 * 1000;
        let resources = vec![
            credit_resource_summary(
                &json!({
                    "PackageCode": "TCACA_code_009_0XmEQc2xOf",
                    "CycleCapacitySizePrecise": "100",
                    "CycleCapacityRemainPrecise": "30",
                    "CycleEndTime": now + 20 * day_ms,
                }),
                now,
            ),
            credit_resource_summary(
                &json!({
                    "PackageCode": "TCACA_code_007_nzdH5h4Nl0",
                    "CycleCapacitySizePrecise": "50",
                    "CycleCapacityRemainPrecise": "20",
                    "CycleEndTime": now + 2 * day_ms,
                }),
                now,
            ),
        ];
        let summary = credit_summary(&resources, now);
        assert_eq!(summary["totalRemaining"], 50.0);
        assert_eq!(summary["totalCapacity"], 150.0);
        assert_eq!(summary["soonestExpireAt"], now + 2 * day_ms);
        assert_eq!(summary["expiringSoon"], true);
        assert_eq!(summary["resourceCount"], 2);
        let groups = summary["groups"].as_array().cloned().unwrap_or_default();
        assert_eq!(groups.len(), 2);
        // 按剩余积分降序：免费包 20 < 付费包 30，付费在前。
        assert_eq!(groups[0]["category"], "paid");
        assert_eq!(groups[0]["remaining"], 30.0);
        assert_eq!(groups[1]["category"], "free");
    }

    #[test]
    fn parses_and_infers_variants_correctly() {
        assert_eq!(CodeBuddyVariant::parse(None), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::parse(Some("")), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::parse(Some("cn")), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::parse(Some("CN")), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::parse(Some("unknown")), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::parse(Some("ai")), CodeBuddyVariant::Ai);
        assert_eq!(CodeBuddyVariant::parse(Some("AI")), CodeBuddyVariant::Ai);
        assert_eq!(CodeBuddyVariant::parse(Some("intl")), CodeBuddyVariant::Ai);
        assert_eq!(CodeBuddyVariant::parse(Some("global")), CodeBuddyVariant::Ai);

        assert_eq!(CodeBuddyVariant::from_domain(""), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::from_domain("www.codebuddy.cn"), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::from_domain("www.workbuddy.cn"), CodeBuddyVariant::Cn);
        assert_eq!(CodeBuddyVariant::from_domain("www.workbuddy.ai"), CodeBuddyVariant::Ai);
        assert_eq!(CodeBuddyVariant::from_domain("www.codebuddy.ai"), CodeBuddyVariant::Ai);
        assert_eq!(CodeBuddyVariant::from_domain("workbuddy.ai"), CodeBuddyVariant::Ai);
        assert_eq!(
            CodeBuddyVariant::from_domain("test.workbuddy.ai.fake.com"),
            CodeBuddyVariant::Cn
        );
    }

    #[test]
    fn oauth_domain_must_match_initiating_variant() {
        assert!(CodeBuddyVariant::Ai.accepts_oauth_domain("www.codebuddy.ai"));
        assert!(CodeBuddyVariant::Ai.accepts_oauth_domain("www.workbuddy.ai"));
        assert!(CodeBuddyVariant::Ai.accepts_oauth_domain(""));
        assert!(!CodeBuddyVariant::Ai.accepts_oauth_domain("www.codebuddy.cn"));
        assert!(!CodeBuddyVariant::Ai.accepts_oauth_domain("copilot.tencent.com"));

        assert!(CodeBuddyVariant::Cn.accepts_oauth_domain("www.codebuddy.cn"));
        assert!(CodeBuddyVariant::Cn.accepts_oauth_domain("copilot.tencent.com"));
        assert!(!CodeBuddyVariant::Cn.accepts_oauth_domain("www.codebuddy.ai"));
        assert!(!CodeBuddyVariant::Cn.accepts_oauth_domain("www.workbuddy.ai"));
    }

    #[test]
    fn transport_and_waf_errors_are_not_treated_as_unauthorized() {
        let transport = json!({"code": -1, "message": "请求失败: error sending request"});
        assert!(is_transport_error(&transport));
        assert!(!is_unauthorized(&transport));

        let waf = json!({"code": 10085, "message": "token fingerprint blocked"});
        assert!(is_waf_block(&waf));
        assert!(!is_unauthorized(&waf));

        assert!(!is_transport_error(&json!({"code": 401, "message": "unauthorized"})));
        assert!(is_unauthorized(&json!({"code": 401, "message": "unauthorized"})));
    }

    #[test]
    fn variant_endpoints_and_cli_configs_match_specs() {
        assert_eq!(CodeBuddyVariant::Cn.api_endpoint(), "https://www.codebuddy.cn");
        assert_eq!(CodeBuddyVariant::Ai.api_endpoint(), "https://www.codebuddy.ai");

        assert_eq!(CodeBuddyVariant::Cn.oauth_platform(), "workbuddy");
        assert_eq!(CodeBuddyVariant::Ai.oauth_platform(), "CLI");

        assert_eq!(CodeBuddyVariant::Cn.cli_endpoint(), "https://copilot.tencent.com");
        assert_eq!(CodeBuddyVariant::Ai.cli_endpoint(), "https://www.codebuddy.ai");

        assert_eq!(CodeBuddyVariant::Cn.cli_openai_base_url(), None);
        assert_eq!(CodeBuddyVariant::Ai.cli_openai_base_url(), None);

        assert_eq!(CodeBuddyVariant::Cn.cli_internet_environment(), "internal");
        assert_eq!(CodeBuddyVariant::Ai.cli_internet_environment(), "external");

        assert!(CodeBuddyVariant::Cn.supports_checkin());
        assert!(!CodeBuddyVariant::Ai.supports_checkin());

        assert!(CodeBuddyVariant::Cn.supports_travel());
        assert!(!CodeBuddyVariant::Ai.supports_travel());

        let billing = CodeBuddyVariant::Ai.billing_paths("/v2/billing/meter/get-user-resource");
        assert_eq!(
            billing,
            vec![
                "/billing/meter/get-user-resource".to_string(),
                "/v2/billing/meter/get-user-resource".to_string()
            ]
        );
        let cn_billing = CodeBuddyVariant::Cn.billing_paths("/v2/billing/meter/get-user-resource");
        assert_eq!(cn_billing, vec!["/v2/billing/meter/get-user-resource".to_string()]);
    }

    #[test]
    fn account_meta_reports_variant_attributes() {
        let cn_acc = CodeBuddyAccount {
            id: "cn-1".to_string(),
            domain: "www.codebuddy.cn".to_string(),
            ..Default::default()
        };
        let cn_meta = cn_acc.meta();
        assert_eq!(cn_meta["variant"], "cn");
        assert_eq!(cn_meta["variantLabel"], "国内版");
        assert_eq!(cn_meta["supportsCheckin"], true);
        assert_eq!(cn_meta["supportsTravel"], true);

        let ai_acc = CodeBuddyAccount {
            id: "ai-1".to_string(),
            variant: Some("ai".to_string()),
            ..Default::default()
        };
        let ai_meta = ai_acc.meta();
        assert_eq!(ai_meta["variant"], "ai");
        assert_eq!(ai_meta["variantLabel"], "国际版");
        assert_eq!(ai_meta["supportsCheckin"], false);
        assert_eq!(ai_meta["supportsTravel"], false);
    }

    #[test]
    fn imports_wb_switch_accounts_json_correctly() {
        let sample = json!([
            {
                "id": "e47bb399-7130-42e1-bdce-d9f892954f3a",
                "uid": "7aa42ba4-eb33-4139-baed-a284f27c4748",
                "domain": "www.workbuddy.ai",
                "variant": "ai",
                "nickname": "beyondcy@gmail.com",
                "email": null,
                "access_token": "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI3YWE0MmJhNC1lYjMzLTQxMzktYmFlZC1hMjg0ZjI3YzQ3NDgiLCJlbWFpbCI6ImJleW9uZGN5QGdtYWlsLmNvbSJ9.signature",
                "refresh_token": "refresh-123",
                "expiresAt": 1823165039883i64
            }
        ]);
        let parsed = parse_codebuddy_import_account(&sample[0]).expect("should parse");
        assert_eq!(parsed.id, "e47bb399-7130-42e1-bdce-d9f892954f3a");
        assert_eq!(parsed.uid, "7aa42ba4-eb33-4139-baed-a284f27c4748");
        assert_eq!(parsed.variant, Some("ai".to_string()));
        assert_eq!(parsed.email, "beyondcy@gmail.com");
        assert_eq!(parsed.nickname, "beyondcy@gmail.com");
        assert_eq!(
            parsed.access_token,
            "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiI3YWE0MmJhNC1lYjMzLTQxMzktYmFlZC1hMjg0ZjI3YzQ3NDgiLCJlbWFpbCI6ImJleW9uZGN5QGdtYWlsLmNvbSJ9.signature"
        );
        assert_eq!(parsed.refresh_token, "refresh-123");
        assert_eq!(parsed.expires_at, Some(1823165039883i64));
    }

    #[test]
    fn imports_nested_auth_and_account_json_correctly() {
        let sample = json!({
            "account": {
                "uid": "wb-uid-test",
                "nickname": "测试用户",
                "enterpriseId": "ent-1"
            },
            "auth": {
                "accessToken": "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ3Yi11aWQtdGVzdCIsImVtYWlsIjoidGVzdEBleGFtcGxlLmNvbSJ9.sig",
                "refreshToken": "nested-refresh-token-xyz",
                "domain": "www.codebuddy.cn",
                "realm": "cn",
                "expiresIn": 3600
            }
        });
        let parsed =
            parse_codebuddy_import_account(&sample).expect("should parse nested auth format");
        assert_eq!(parsed.uid, "wb-uid-test");
        assert_eq!(parsed.nickname, "测试用户");
        assert_eq!(parsed.email, "test@example.com");
        assert_eq!(parsed.enterprise_id, "ent-1");
        assert_eq!(parsed.domain, "www.codebuddy.cn");
        assert_eq!(parsed.variant, Some("cn".to_string()));
        assert_eq!(parsed.refresh_token, "nested-refresh-token-xyz");
        assert!(parsed.expires_at.is_some());
    }

    #[test]
    fn imports_auth_raw_with_refresh_expires_in() {
        let sample = json!({
            "access_token": "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyYXctdWlkIiwiZW1haWwiOiJyYXdAZXhhbXBsZS5jb20ifQ.sig",
            "nickname": "RawUser",
            "auth_raw": {
                "accessToken": "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJyYXctdWlkIiwiZW1haWwiOiJyYXdAZXhhbXBsZS5jb20ifQ.sig",
                "refreshToken": "auth-raw-refresh-tok",
                "expiresIn": 5184000,
                "refreshExpiresIn": 7776000
            }
        });
        let parsed = parse_codebuddy_import_account(&sample).expect("should parse auth_raw format");
        assert_eq!(parsed.uid, "raw-uid");
        assert_eq!(parsed.refresh_token, "auth-raw-refresh-tok");
        assert!(parsed.refresh_expires_at.is_some());
    }

    #[test]
    fn upsert_account_preserves_existing_refresh_token_when_incoming_empty() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-cb-upsert-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();

        // 1. 添加带有完整 refresh_token 的账号
        let initial = CodeBuddyAccount {
            id: "acc-1".to_string(),
            uid: "uid-001".to_string(),
            email: "user@example.com".to_string(),
            nickname: "初始昵称".to_string(),
            access_token: "jwt-token-1".to_string(),
            refresh_token: "precious-refresh-token".to_string(),
            refresh_expires_at: Some(1999999999000),
            ..Default::default()
        };
        manager.upsert_account(initial).unwrap();

        // 2. 传入相同 uid 但 refresh_token 为空的更新记录
        let update = CodeBuddyAccount {
            id: "ignored-id".to_string(),
            uid: "uid-001".to_string(),
            email: "user@example.com".to_string(),
            nickname: "".to_string(),
            access_token: "jwt-token-2".to_string(),
            refresh_token: "".to_string(),
            refresh_expires_at: None,
            ..Default::default()
        };
        manager.upsert_account(update).unwrap();

        // 3. 验证保留了已有 refresh_token 和 nickname
        let inner = manager.read_inner();
        let acc = inner.accounts.iter().find(|a| a.uid == "uid-001").unwrap();
        assert_eq!(acc.access_token, "jwt-token-2");
        assert_eq!(acc.refresh_token, "precious-refresh-token");
        assert_eq!(acc.refresh_expires_at, Some(1999999999000));
        assert_eq!(acc.nickname, "初始昵称");

        // 4. 验证 export_accounts 保留凭据
        let mut selected = HashSet::new();
        selected.insert(acc.id.as_str());
        let exported = manager.export_accounts(&selected);
        assert_eq!(exported.len(), 1);
        assert_eq!(exported[0].access_token, "jwt-token-2");
        assert_eq!(exported[0].refresh_token, "precious-refresh-token");

        drop(inner);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn upsert_by_bound_id_preserves_machine_id_and_switch_history() {
        let dir = std::env::temp_dir().join(format!("webclx-cb-bind-{}", new_id()));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        let initial = CodeBuddyAccount {
            id: "acc-bind".to_string(),
            uid: "uid-bind".to_string(),
            email: "bind@example.com".to_string(),
            access_token: "old-token".to_string(),
            machine_id: Some("machine-binding".to_string()),
            switch_history: vec![111, 222],
            ..Default::default()
        };
        manager.upsert_account(initial).unwrap();

        // 重新登录成功后只有 token 变化：id 必须保持，设备指纹与切换历史不能丢。
        let refreshed = CodeBuddyAccount {
            id: "acc-bind".to_string(),
            variant: Some("ai".to_string()),
            access_token: "new-token".to_string(),
            ..Default::default()
        };
        manager.upsert_account(refreshed).unwrap();

        let inner = manager.read_inner();
        assert_eq!(inner.accounts.len(), 1);
        let account = &inner.accounts[0];
        assert_eq!(account.id, "acc-bind");
        assert_eq!(account.access_token, "new-token");
        assert_eq!(account.uid, "uid-bind");
        assert_eq!(account.email, "bind@example.com");
        assert_eq!(account.machine_id.as_deref(), Some("machine-binding"));
        assert_eq!(account.switch_history, vec![111, 222]);

        drop(inner);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn auto_config_blocks_international_by_default_and_persists_partial_updates() {
        let dir = std::env::temp_dir().join(format!("webclx-codebuddy-auto-{}", new_id()));
        fs::create_dir_all(&dir).unwrap();
        let home = dir.join("home");
        let fresh = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();
        assert!(fresh.block_international_auto_switch());

        // Existing installations have only checkin/travel. Loading them must
        // enable the new policy without losing the user's existing switches.
        fs::write(
            dir.join(CODEBUDDY_STATE_FILE),
            r#"{"auto":{"checkin":false,"travel":true},"active_account_id":"original"}"#,
        )
        .unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();
        assert_eq!(
            manager.auto_config()["auto"],
            json!({
                "checkin": false, "travel": true, "blockInternationalAutoSwitch": true
            })
        );
        manager.set_auto_config(None, None, Some(false)).unwrap();
        assert!(!manager.block_international_auto_switch());
        // Older clients omit the new field when changing their existing switches.
        manager.set_auto_config(Some(true), None, None).unwrap();
        let reloaded = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();
        assert_eq!(
            reloaded.auto_config()["auto"],
            json!({
                "checkin": true, "travel": true, "blockInternationalAutoSwitch": false
            })
        );
        assert_eq!(reloaded.read_inner().state.active_account_id, "original");
        reloaded
            .set_auto_config(None, Some(false), Some(true))
            .unwrap();
        assert!(
            CodeBuddyManager::load(dir.clone(), home.clone())
                .unwrap()
                .block_international_auto_switch()
        );
        assert!(!home.exists(), "automation policy must not write native CLI configuration");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn bypass_permissions_fills_prefix_allow_rules_and_off_removes_them() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-options-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        let settings_file = dir.join("home/.codebuddy/settings.json");
        fs::create_dir_all(settings_file.parent().unwrap()).unwrap();
        fs::write(&settings_file, r#"{"model":"glm-5.3-flash"}"#).unwrap();

        manager.set_cli_options(true, false, true).unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        assert_eq!(settings["permissions"]["defaultMode"], json!("bypassPermissions"));
        let allow = settings["permissions"]["allow"].as_array().unwrap();
        assert!(allow.contains(&json!("Bash(scp:*)")));
        assert!(allow.contains(&json!("Bash(ssh:*)")));
        assert!(allow.contains(&json!("Bash(sudo:*)")));
        assert!(allow.contains(&json!("Bash(systemctl:*)")));
        assert!(allow.len() >= BYPASS_PERMISSION_ALLOW_RULES.len());
        assert_eq!(manager.cli_options()["bypassPermissions"], json!(true));

        manager.set_cli_options(false, false, true).unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        assert!(settings["permissions"].get("defaultMode").is_none());
        // 关闭 bypass 时不吞掉用户已有 allow；本测试的空 settings 不写入 allow。
        assert!(
            settings
                .pointer("/permissions/allow")
                .and_then(Value::as_array)
                .map(|allow| allow.is_empty())
                .unwrap_or(true)
        );

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn device_fingerprint_isolation_rotates_and_syncs_credentials() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-fingerprint-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let home = dir.join("home");
        let manager = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();
        let settings_file = home.join(".codebuddy/settings.json");
        let bashrc_file = home.join(".bashrc");
        fs::create_dir_all(settings_file.parent().unwrap()).unwrap();

        // 默认 deviceFingerprint 启用
        assert_eq!(manager.cli_options()["deviceFingerprint"], json!(true));

        let acc1 = CodeBuddyAccount {
            id: "cb-acc-1".to_string(),
            uid: "uid-001".to_string(),
            access_token: "token-1".to_string(),
            ..Default::default()
        };
        let acc2 = CodeBuddyAccount {
            id: "cb-acc-2".to_string(),
            uid: "uid-002".to_string(),
            access_token: "token-2".to_string(),
            ..Default::default()
        };
        manager.upsert_account(acc1).unwrap();
        manager.upsert_account(acc2).unwrap();

        // 切换到账号 1
        manager.switch_account("cb-acc-1").unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        let mid1 = settings["env"]["CLIENT_INFO_MACHINE_ID"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(mid1, account_machine_id("cb-acc-1"));
        assert!(
            settings["env"]
                .get("CODEBUDDY_SKIP_INTERNAL_HEADERS")
                .is_none()
        );
        let bashrc = fs::read_to_string(&bashrc_file).unwrap();
        assert!(bashrc.contains(&format!("CLIENT_INFO_MACHINE_ID=\"{mid1}\"")));
        assert!(!bashrc.contains("CODEBUDDY_SKIP_INTERNAL_HEADERS"));

        // 切换到账号 2 -> 机器指纹应自动轮换
        manager.switch_account("cb-acc-2").unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        let mid2 = settings["env"]["CLIENT_INFO_MACHINE_ID"]
            .as_str()
            .unwrap()
            .to_string();
        assert_eq!(mid2, account_machine_id("cb-acc-2"));
        assert_ne!(mid1, mid2);
        let bashrc = fs::read_to_string(&bashrc_file).unwrap();
        assert!(bashrc.contains(&format!("CLIENT_INFO_MACHINE_ID=\"{mid2}\"")));
        assert!(!bashrc.contains(&format!("CLIENT_INFO_MACHINE_ID=\"{mid1}\"")));

        // 关闭设备指纹隔离
        manager.set_cli_options(false, false, false).unwrap();
        assert_eq!(manager.cli_options()["deviceFingerprint"], json!(false));
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        assert!(settings["env"].get("CLIENT_INFO_MACHINE_ID").is_none());
        assert!(
            settings["env"]
                .get("CODEBUDDY_SKIP_INTERNAL_HEADERS")
                .is_none()
        );
        let bashrc = fs::read_to_string(&bashrc_file).unwrap();
        assert!(!bashrc.contains("CLIENT_INFO_MACHINE_ID"));
        assert!(!bashrc.contains("CODEBUDDY_SKIP_INTERNAL_HEADERS"));

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn switch_account_syncs_native_auth_and_external_environment_for_ai() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-ai-switch-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let home = dir.join("home");
        let manager = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();
        let settings_file = home.join(".codebuddy/settings.json");
        let native_auth_file = home.join(
            ".local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info",
        );
        let storage_dir = home.join(".codebuddy/local_storage");

        let cn_acc = CodeBuddyAccount {
            id: "cb-cn-1".to_string(),
            uid: "uid-cn-1".to_string(),
            variant: Some("cn".to_string()),
            access_token: "tok-cn".to_string(),
            ..Default::default()
        };
        let ai_acc = CodeBuddyAccount {
            id: "cb-ai-1".to_string(),
            uid: "uid-ai-1".to_string(),
            variant: Some("ai".to_string()),
            access_token: "tok-ai".to_string(),
            ..Default::default()
        };
        manager.upsert_account(cn_acc).unwrap();
        manager.upsert_account(ai_acc).unwrap();

        // 切换到国内账号
        manager.switch_account("cb-cn-1").unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        assert_eq!(settings["env"]["CODEBUDDY_INTERNET_ENVIRONMENT"], "internal");
        assert!(settings["env"].get("CODEBUDDY_AUTH_TOKEN").is_none());
        assert!(settings["env"].get("CODEBUDDY_BASE_URL").is_none());
        assert!(settings.get("model").is_none());
        let native: Value =
            serde_json::from_str(&fs::read_to_string(&native_auth_file).unwrap()).unwrap();
        assert_eq!(native["auth"]["domain"], "www.codebuddy.cn");
        assert_eq!(native["account"]["uid"], "uid-cn-1");

        // 模拟生成陈旧的 Product-Cache 文件（含版本化与无版本化）
        fs::write(storage_dir.join(CLI_PRODUCT_CACHE_FILE), "dummy").unwrap();
        fs::write(storage_dir.join("entry_3aedeedf0d092a51274ce4ea969ce8ec.info"), "dummy")
            .unwrap();
        fs::write(storage_dir.join("entry_test_gzip.info"), "\"H4sIAAAAA...\"").unwrap();

        // 切换到国际账号 -> model 应自动设为 default-model
        manager.switch_account("cb-ai-1").unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        assert_eq!(settings["env"]["CODEBUDDY_INTERNET_ENVIRONMENT"], "external");
        assert!(settings["env"].get("CODEBUDDY_AUTH_TOKEN").is_none());
        assert!(settings["env"].get("CODEBUDDY_BASE_URL").is_none());
        assert_eq!(settings["model"], "default-model");
        let native: Value =
            serde_json::from_str(&fs::read_to_string(&native_auth_file).unwrap()).unwrap();
        assert_eq!(native["auth"]["domain"], "www.codebuddy.ai");
        assert_eq!(native["account"]["uid"], "uid-ai-1");

        // 再切回国内账号 -> 国际版 default-model 互斥，应被自动清除
        manager.switch_account("cb-cn-1").unwrap();
        let settings: Value =
            serde_json::from_str(&fs::read_to_string(&settings_file).unwrap()).unwrap();
        assert_eq!(settings["env"]["CODEBUDDY_INTERNET_ENVIRONMENT"], "internal");
        assert!(settings.get("model").is_none());

        // 恢复切回国际账号以便验证缓存
        manager.switch_account("cb-ai-1").unwrap();
        let native: Value =
            serde_json::from_str(&fs::read_to_string(&native_auth_file).unwrap()).unwrap();
        assert_eq!(native["auth"]["domain"], "www.codebuddy.ai");
        assert_eq!(native["account"]["uid"], "uid-ai-1");

        // 验证陈旧 product 缓存已被清理，env 与 endpoint 缓存已被写入
        assert!(!storage_dir.join(CLI_PRODUCT_CACHE_FILE).exists());
        assert!(
            !storage_dir
                .join("entry_3aedeedf0d092a51274ce4ea969ce8ec.info")
                .exists()
        );
        assert!(!storage_dir.join("entry_test_gzip.info").exists());
        let env_cache: String = serde_json::from_str(
            &fs::read_to_string(storage_dir.join(CLI_ENV_CACHE_FILE)).unwrap(),
        )
        .unwrap();
        assert_eq!(env_cache, "external");
        let endpoint_cache: String = serde_json::from_str(
            &fs::read_to_string(storage_dir.join(CLI_ENDPOINT_CACHE_FILE)).unwrap(),
        )
        .unwrap();
        assert_eq!(endpoint_cache, "https://www.codebuddy.ai");

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn detect_current_matches_and_imports_native_cli_token() {
        use base64::Engine;
        let dir = std::env::temp_dir().join(format!("webclx-codebuddy-detect-{}", new_id()));
        fs::create_dir_all(&dir).unwrap();
        let home = dir.join("home");
        let settings_dir = home.join(".codebuddy");
        fs::create_dir_all(&settings_dir).unwrap();

        let payload1 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "sub": "user-sub-123",
                "preferred_username": "13012345678",
                "iss": "https://www.codebuddy.cn/auth/realms/copilot"
            }))
            .unwrap(),
        );
        let token1 = format!("eyJhbGciOiJSUzI1NiJ9.{payload1}.sig1");

        // Native settings has token1, but accounts file is empty
        fs::write(
            settings_dir.join("settings.json"),
            serde_json::to_vec(&json!({
                "env": {
                    "CODEBUDDY_AUTH_TOKEN": token1
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let manager = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();
        let detected = manager.detect_current().unwrap();
        assert_eq!(detected["ok"], true);
        assert_eq!(detected["matched"], true);
        assert_eq!(detected["imported"], true);
        assert_eq!(detected["name"], "13012345678");

        let accounts = manager.read_inner().accounts.clone();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].access_token, token1);
        assert_eq!(accounts[0].active, true);
        assert_eq!(accounts[0].nickname, "13012345678");

        // Now CLI refreshed token to token2 for same sub/user
        let payload2 = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "sub": "user-sub-123",
                "preferred_username": "13012345678",
                "iss": "https://www.codebuddy.cn/auth/realms/copilot"
            }))
            .unwrap(),
        );
        let token2 = format!("eyJhbGciOiJSUzI1NiJ9.{payload2}.sig2");
        fs::write(
            settings_dir.join("settings.json"),
            serde_json::to_vec(&json!({
                "env": {
                    "CODEBUDDY_AUTH_TOKEN": token2
                }
            }))
            .unwrap(),
        )
        .unwrap();

        let detected2 = manager.detect_current().unwrap();
        assert_eq!(detected2["ok"], true);
        assert_eq!(detected2["matched"], true);
        assert_eq!(detected2["imported"], false); // updated existing, not imported as new
        assert_eq!(detected2["id"], accounts[0].id);

        let accounts2 = manager.read_inner().accounts.clone();
        assert_eq!(accounts2.len(), 1);
        assert_eq!(accounts2[0].access_token, token2);

        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn codebuddy_accounts_and_state_files_enforce_0600_and_tighten_legacy_0644() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-mode-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let home = dir.join("home");
        fs::create_dir_all(&home).unwrap();

        let accounts_path = dir.join(CODEBUDDY_ACCOUNTS_FILE);
        let state_path = dir.join(CODEBUDDY_STATE_FILE);
        fs::write(&accounts_path, b"[]").unwrap();
        fs::set_permissions(&accounts_path, fs::Permissions::from_mode(0o644)).unwrap();
        fs::write(&state_path, b"{}").unwrap();
        fs::set_permissions(&state_path, fs::Permissions::from_mode(0o644)).unwrap();

        let manager = CodeBuddyManager::load(dir.clone(), home).unwrap();
        assert_eq!(fs::metadata(&accounts_path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&state_path).unwrap().permissions().mode() & 0o777, 0o600);

        manager.persist_accounts(&[]).unwrap();
        manager.persist_state(&CodeBuddyState::default()).unwrap();
        assert_eq!(fs::metadata(&accounts_path).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(fs::metadata(&state_path).unwrap().permissions().mode() & 0o777, 0o600);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn local_day_string_and_parse_datetime_text_ms_work_under_multithreaded_runtime() {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let day_before = local_day_string();
            let body = free_packages_body();
            let day_after = local_day_string();
            let parsed_ms = parse_datetime_text_ms("2026-11-18 14:30:05");
            let parsed_rfc3339_ms = parse_datetime_text_ms("2026-11-18T14:30:05.123Z");
            let invalid_ms = parse_datetime_text_ms("2026-02-30 10:00:00");
            tx.send((day_before, day_after, body, parsed_ms, parsed_rfc3339_ms, invalid_ms))
                .expect("send thread results");
        });
        let (day_before, day_after, body, parsed_ms, parsed_rfc3339_ms, invalid_ms) =
            rx.recv().expect("receive thread results");
        handle.join().expect("thread should finish");

        assert_eq!(day_before.len(), 10);
        assert!(day_before.bytes().enumerate().all(|(idx, b)| {
            if idx == 4 || idx == 7 {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        }));
        assert!(
            body["SlicePeriodStartTime"] == json!(format!("{day_before} 00:00:00"))
                || body["SlicePeriodStartTime"] == json!(format!("{day_after} 00:00:00"))
        );
        assert!(
            body["SlicePeriodEndTime"] == json!(format!("{day_before} 23:59:59"))
                || body["SlicePeriodEndTime"] == json!(format!("{day_after} 23:59:59"))
        );

        let expected_ms =
            runtime_paths_core::local_time::local_calendar_to_epoch_secs(2026, 11, 18, 14, 30, 5)
                .expect("expected epoch secs")
                * 1000;
        assert_eq!(parsed_ms, Some(expected_ms));
        assert_eq!(parsed_rfc3339_ms, Some(expected_ms));
        assert_eq!(invalid_ms, None);
    }

    #[tokio::test]
    async fn oauth_poll_retains_completed_result_and_handles_finalizing_state() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-oauth-retain-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        let now_secs = (now_ms() / 1000) as i64;

        {
            let mut states = manager.oauth_states.lock().unwrap();
            states.insert(
                "wb_finalizing".to_string(),
                OAuthInfo {
                    state: "st-1".to_string(),
                    variant: CodeBuddyVariant::Cn,
                    expires_at_secs: now_secs + 300,
                    retain_until_secs: now_secs + 600,
                    completed_at_ms: None,
                    bound_account_id: Some("cb-1".to_string()),
                    status: OAuthStatus::Finalizing,
                },
            );
        }

        let finalizing_res = manager.oauth_poll("wb_finalizing").await;
        assert_eq!(finalizing_res["done"], json!(false));
        assert_eq!(finalizing_res["status"], json!("finalizing"));

        let payload = json!({"done": true, "account": {"id": "cb-1", "active": false}});
        manager.finish_oauth("wb_finalizing", payload.clone());

        let first = manager.oauth_poll("wb_finalizing").await;
        let second = manager.oauth_poll("wb_finalizing").await;
        assert_eq!(first, payload);
        assert_eq!(second, payload);

        fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    async fn oauth_poll_marks_expired_pending_state_as_timeout() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-oauth-expire-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        let now_secs = (now_ms() / 1000) as i64;

        {
            let mut states = manager.oauth_states.lock().unwrap();
            states.insert(
                "wb_expired".to_string(),
                OAuthInfo {
                    state: "st-expired".to_string(),
                    variant: CodeBuddyVariant::Cn,
                    expires_at_secs: now_secs - 10,
                    retain_until_secs: now_secs + 60,
                    completed_at_ms: None,
                    bound_account_id: None,
                    status: OAuthStatus::Pending,
                },
            );
        }

        let first = manager.oauth_poll("wb_expired").await;
        assert_eq!(first["done"], json!(true));
        assert_eq!(first["error"], json!("登录超时"));

        let second = manager.oauth_poll("wb_expired").await;
        assert_eq!(second, first);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn oauth_relogin_syncs_cli_credentials_when_account_is_active() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-relogin-cli-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let home = dir.join("home");
        let manager = CodeBuddyManager::load(dir.clone(), home.clone()).unwrap();

        let initial = CodeBuddyAccount {
            id: "cb-active-1".to_string(),
            uid: "uid-1".to_string(),
            variant: Some("cn".to_string()),
            access_token: "old-token".to_string(),
            refresh_token: "old-refresh".to_string(),
            ..Default::default()
        };
        manager.upsert_account(initial).unwrap();
        manager.switch_account("cb-active-1").unwrap();

        let updated = CodeBuddyAccount {
            id: "cb-active-1".to_string(),
            uid: "uid-1".to_string(),
            variant: Some("cn".to_string()),
            access_token: "new-token-after-relogin".to_string(),
            refresh_token: "new-refresh-after-relogin".to_string(),
            ..Default::default()
        };
        let meta = manager.upsert_account(updated).unwrap();
        assert_eq!(meta["active"], json!(true));
        let saved = manager.find_account("cb-active-1").unwrap();
        manager.install_cli_credentials(&saved).unwrap();

        let native_auth_file = home.join(
            ".local/share/CodeBuddyExtension/Data/Public/auth/Tencent-Cloud.coding-copilot.info",
        );
        let native: Value =
            serde_json::from_str(&fs::read_to_string(&native_auth_file).unwrap()).unwrap();
        assert_eq!(native["auth"]["accessToken"], "new-token-after-relogin");
        assert_eq!(native["auth"]["refreshToken"], "new-refresh-after-relogin");

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn oauth_status_reports_pending_and_recent_completed_entries() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-oauth-status-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        let now_secs = (now_ms() / 1000) as i64;

        {
            let mut states = manager.oauth_states.lock().unwrap();
            states.insert(
                "wb_pending".to_string(),
                OAuthInfo {
                    state: "st-pending".to_string(),
                    variant: CodeBuddyVariant::Cn,
                    expires_at_secs: now_secs + 300,
                    retain_until_secs: now_secs + 600,
                    completed_at_ms: None,
                    bound_account_id: Some("cb-1".to_string()),
                    status: OAuthStatus::Pending,
                },
            );
            states.insert(
                "wb_finalizing".to_string(),
                OAuthInfo {
                    state: "st-fin".to_string(),
                    variant: CodeBuddyVariant::Ai,
                    expires_at_secs: now_secs + 300,
                    retain_until_secs: now_secs + 600,
                    completed_at_ms: None,
                    bound_account_id: None,
                    status: OAuthStatus::Finalizing,
                },
            );
            states.insert(
                "wb_stale".to_string(),
                OAuthInfo {
                    state: "st-stale".to_string(),
                    variant: CodeBuddyVariant::Cn,
                    expires_at_secs: now_secs - 100,
                    retain_until_secs: now_secs - 10,
                    completed_at_ms: Some((now_ms() as i64) - 20_000),
                    bound_account_id: None,
                    status: OAuthStatus::Completed(json!({"done": true, "error": "登录超时"})),
                },
            );
            states.insert(
                "wb_done".to_string(),
                OAuthInfo {
                    state: "st-done".to_string(),
                    variant: CodeBuddyVariant::Cn,
                    expires_at_secs: now_secs + 300,
                    retain_until_secs: now_secs + 600,
                    completed_at_ms: None,
                    bound_account_id: Some("cb-2".to_string()),
                    status: OAuthStatus::Pending,
                },
            );
        }
        manager.finish_oauth(
            "wb_done",
            json!({"done": true, "account": {"id": "cb-2", "email": "done@example.com"}}),
        );

        let snapshot = manager.oauth_status();
        assert_eq!(snapshot["ok"], json!(true));
        let pending = snapshot["pending"].as_array().unwrap();
        assert_eq!(pending.len(), 2);
        assert!(
            pending
                .iter()
                .any(|e| e["loginId"] == "wb_pending" && e["status"] == "pending")
        );
        assert!(
            pending
                .iter()
                .any(|e| e["loginId"] == "wb_finalizing" && e["status"] == "finalizing")
        );

        let completed = snapshot["recentCompleted"].as_array().unwrap();
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0]["loginId"], "wb_done");
        assert_eq!(completed[0]["accountId"], "cb-2");
        assert!(completed[0]["completedAtMs"].as_i64().is_some());
        assert_eq!(completed[0]["result"]["done"], json!(true));
        assert_eq!(completed[0]["result"]["account"]["email"], "done@example.com");

        // 过期的 wb_stale 应已被清理
        assert!(
            !manager
                .oauth_states
                .lock()
                .unwrap()
                .contains_key("wb_stale")
        );

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn codebuddy_set_note_persists_and_survives_upsert() {
        let dir = std::env::temp_dir().join(format!(
            "webclx-codebuddy-note-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let manager = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        manager
            .upsert_account(CodeBuddyAccount {
                id: "cb-note-1".into(),
                uid: "uid-note-1".into(),
                email: "cb@example.com".into(),
                ..Default::default()
            })
            .unwrap();

        let res = manager
            .set_note("cb-note-1", Some("  国内日常签到  ".into()))
            .unwrap();
        assert_eq!(res["note"], json!("国内日常签到"));
        assert_eq!(manager.list_accounts()[0]["note"], json!("国内日常签到"));

        // Re-upserting same uid without note keeps existing note
        manager
            .upsert_account(CodeBuddyAccount {
                id: "cb-other".into(),
                uid: "uid-note-1".into(),
                email: "cb@example.com".into(),
                ..Default::default()
            })
            .unwrap();
        let reloaded = CodeBuddyManager::load(dir.clone(), dir.join("home")).unwrap();
        assert_eq!(reloaded.list_accounts()[0]["note"], json!("国内日常签到"));

        let cleared = reloaded.set_note("cb-note-1", Some("".into())).unwrap();
        assert!(cleared["note"].is_null());

        fs::remove_dir_all(dir).unwrap();
    }
}
