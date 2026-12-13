#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod agent;
mod agy;
mod api_catalog;
mod artifacts;
mod atomic_file;
mod auth;
mod auth_guard;
mod brand;
mod builtin_skills;
mod cli;
mod codebuddy;
mod codex_conversation_model;
mod codex_launch;
mod codex_proxy;
mod codex_task;
mod collaboration;
mod compile_service;
mod config_files;
#[cfg(not(feature = "hqcode-brand"))]
mod cymusic_diagnostics;
mod deploy_service;
mod devin;
mod filesystem;
mod frpc;
mod host;
mod instance_identity;
mod llm;
mod login;
mod preset_sync;
mod private_file;
mod process_exec;
mod proxy;
mod proxy_bridge;
mod qoder;
mod quota;
mod quota_reset_cache;
mod routes;
mod runtime_paths;
mod settings;
mod shell_env;
mod startup_tools;
mod static_bundle;
mod system;
mod terminal;
mod upstream_proxy;
mod windows_desktop;
mod workflow_scheduler;

use std::{
    env, fmt,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use axum::{
    extract::{Path as AxumPath, Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{Html, IntoResponse, Redirect, Response},
};
use include_dir::{Dir, include_dir};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::net::TcpListener;
use tracing::{info, warn};

const NO_STORE_CACHE_CONTROL: &str = "no-store, max-age=0, must-revalidate";
/// Assets require conditional revalidation on every request unless requested with
/// a verified content-hash `?v=<hex>` matching the current ETag.
pub(crate) const STATIC_ASSET_CACHE_CONTROL: &str = "no-cache, must-revalidate";
pub(crate) const STATIC_ASSET_IMMUTABLE_CACHE_CONTROL: &str = "public, max-age=31536000, immutable";
const MAX_BIND_PORT_ATTEMPTS: u16 = 100;
static EMBEDDED_STATIC_DIR: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/static");

#[derive(Clone, Debug, PartialEq, Eq)]
struct CachedStaticAssetEtag {
    modified: std::time::SystemTime,
    len: u64,
    etag: String,
}

static STATIC_ASSET_ETAG_CACHE: std::sync::LazyLock<
    std::sync::RwLock<std::collections::HashMap<PathBuf, CachedStaticAssetEtag>>,
> = std::sync::LazyLock::new(|| std::sync::RwLock::new(std::collections::HashMap::new()));

/// 获取 std::sync 锁的 guard，遇到 poison（持有者 panic）时恢复内层数据而非
/// panic 整个进程。单个请求的 panic 不应把配置/终端状态管理升级为全服务崩溃；
/// 恢复的 guard 可能读到部分写入的中间状态，但这对配置/会话存储而言严格优于宕机。
macro_rules! lock_or_recover {
    ($lock_expr:expr) => {
        match $lock_expr {
            Ok(guard) => guard,
            Err(poison) => poison.into_inner(),
        }
    };
}
pub(crate) use lock_or_recover;

#[derive(Clone)]
struct AppState {
    static_dir: PathBuf,
    listen_addr: SocketAddr,
    version: String,
    app_dir: PathBuf,
    local_api_token: Arc<str>,
    workspace_settings: settings::SettingsManager,
    auth_manager: auth::AuthPresetManager,
    codebuddy_manager: codebuddy::CodeBuddyManager,
    agy_manager: agy::Manager,
    devin_manager: devin::DevinManager,
    qoder_manager: qoder::QoderManager,
    codex_oauth_manager: auth::CodexOAuthManager,
    codex_proxy_history: codex_proxy::CodexProxyHistory,
    proxy_manager: proxy::ProxyManager,
    quota_reset_cache: quota_reset_cache::QuotaResetCache,
    quota_manager: quota::QuotaConfigManager,
    frpc_manager: frpc::FrpcManager,
    frps_manager: frpc::FrpsManager,
    frp_role_manager: frpc::FrpRoleManager,
    terminal_manager: terminal::TerminalManager,
    preset_test_scheduler: auth::PresetTestScheduler,
    workflow_scheduler: workflow_scheduler::WorkflowScheduler,
    #[cfg_attr(not(any(test, feature = "legacy-agent-loop")), allow(dead_code))]
    agent_manager: agent::AgentManager,
    agent_config: agent::AgentConfigManager,
    collaboration_manager: collaboration::CollaborationManager,
}

#[derive(Debug)]
struct AppError {
    status: StatusCode,
    message: String,
}

#[derive(Clone, Copy)]
struct EmbeddedStaticAsset {
    bytes: &'static [u8],
    content_type: &'static str,
}

type ApiResult<T> = Result<T, AppError>;

#[derive(Debug, Default, Deserialize)]
struct PathQuery {
    #[serde(default)]
    path: String,
}

impl AppError {
    fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: message.into(),
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            message: message.into(),
        }
    }

    fn internal(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: message.into(),
        }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        (self.status, self.message).into_response()
    }
}

impl AppState {
    fn workspace_root(&self) -> PathBuf {
        self.workspace_settings.current_root()
    }

    fn workspace_display_root(&self) -> PathBuf {
        self.workspace_settings.display_root()
    }

    fn show_dot_entries(&self) -> bool {
        self.workspace_settings.show_dot_entries()
    }
}

#[cfg(target_os = "linux")]
fn lock_process_memory() {
    if brand::env_var_os("DISABLE_MLOCK")
        .is_some_and(|v| matches!(v.to_string_lossy().trim(), "1" | "true" | "TRUE" | "yes"))
    {
        tracing::info!("{} 内存锁定已按 {} 跳过", brand::APP_NAME, brand::DISABLE_MLOCK_ENV);
        return;
    }
    unsafe {
        let rlim = libc::rlimit {
            rlim_cur: libc::RLIM_INFINITY,
            rlim_max: libc::RLIM_INFINITY,
        };
        let _ = libc::setrlimit(libc::RLIMIT_MEMLOCK, &rlim);
        if libc::mlockall(libc::MCL_CURRENT | libc::MCL_FUTURE) == 0 {
            tracing::info!(
                "{} 内存锁定成功：服务主进程已锁定常驻物理内存（防换出到 Swap）",
                brand::APP_NAME
            );
        } else {
            let err = std::io::Error::last_os_error();
            tracing::warn!(
                "{} 内存锁定未生效({}): 进程在极端内存压力下可能被换出",
                brand::APP_NAME,
                err
            );
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let _ = terminal_core::set_terminal_brand(brand::terminal_brand());

    let cli_action = cli::parse_process_args().map_err(anyhow::Error::msg)?;
    if !matches!(cli_action, cli::CliAction::Serve) {
        return cli::execute(cli_action).await;
    }

    let _single_instance = windows_desktop::SingleInstance::acquire()
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;

    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| brand::DEFAULT_LOG_FILTER.into()),
        )
        .init();

    #[cfg(target_os = "linux")]
    lock_process_memory();

    let app_dir = env::current_dir()?.canonicalize()?;
    login::initialize_session_secret(&app_dir)
        .map_err(|error| anyhow::anyhow!("初始化会话密钥失败: {error}"))?;
    login::initialize_credentials(&app_dir)
        .map_err(|error| anyhow::anyhow!("初始化登录凭据失败: {error}"))?;
    login::initialize_cross_instance_trust_secret(&app_dir)
        .map_err(|error| anyhow::anyhow!("初始化跨实例信任密钥失败: {error}"))?;
    let local_api_token = auth_guard::load_or_create_local_api_token(&app_dir)
        .map_err(|error| anyhow::anyhow!("初始化本地 API 令牌失败: {error}"))?;
    let local_api_token: Arc<str> = Arc::from(local_api_token);
    auth_guard::set_server_local_api_token(local_api_token.clone());
    startup_tools::spawn_startup_tool_bootstrap(app_dir.clone());
    let requested_addr = configured_listen_addr()?;
    let workspace_settings = settings::SettingsManager::load(&app_dir)?;
    // 终端首屏回放的 tmux 抓取深度跟随回滚行数设置；必须在终端管理器创建
    // （含会话恢复 attach）之前设置，恢复路径才会用该深度写入回放种子。
    terminal::set_terminal_initial_snapshot_line_limit(
        workspace_settings.terminal_scrollback_lines(),
    );
    let terminal_user_profile = workspace_settings
        .terminal_user_profile()
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    let codebuddy_user_home = terminal_user_profile.home.clone();
    let skip_builtin_skills = brand::env_var_os("SKIP_BUILTIN_SKILLS")
        .is_some_and(|v| matches!(v.to_string_lossy().trim(), "1" | "true" | "TRUE" | "yes"));
    if !skip_builtin_skills {
        builtin_skills::install_for_user(&app_dir, &terminal_user_profile)
            .map_err(|error| anyhow::anyhow!("安装内置 Skills 失败: {error}"))?;
    }
    let (listener, listen_addr) =
        bind_server_listener(requested_addr, workspace_settings.server_port_auto_increment())
            .await?;
    auth_core::set_local_webclx_origin(format!("http://127.0.0.1:{}", listen_addr.port()));
    let auth_manager = auth::AuthPresetManager::load(&app_dir)?;
    let codebuddy_manager =
        codebuddy::CodeBuddyManager::load(app_dir.clone(), codebuddy_user_home.clone())?;
    let agy_manager = agy::Manager::load(app_dir.clone(), codebuddy_user_home.clone());
    let devin_manager = devin::DevinManager::load(app_dir.clone(), codebuddy_user_home.clone());
    let qoder_manager = qoder::QoderManager::load(app_dir.clone(), codebuddy_user_home);
    let proxy_manager = proxy::ProxyManager::load(&app_dir)?;
    let https_proxy_bridge_addr =
        proxy_bridge::spawn_https_proxy_bridge(proxy_manager.clone(), listen_addr).await?;
    proxy_manager.set_https_proxy_bridge_addr(https_proxy_bridge_addr);
    let quota_manager = quota::QuotaConfigManager::load(&app_dir);
    let frpc_manager = frpc::FrpcManager::load(&app_dir, listen_addr.port())?;
    let frps_manager = frpc::FrpsManager::load(&app_dir)?;
    let frp_role_manager = frpc::FrpRoleManager::load(&app_dir, listen_addr.port())?;
    let workspace_root = workspace_settings.current_root();
    let workspace_display_root = workspace_settings.display_root();
    let static_dir = resolve_static_dir(&app_dir);
    let terminal_env_snapshot = terminal::TerminalEnvironmentSnapshot {
        workspace_root: workspace_root.clone(),
        display_root: workspace_display_root.clone(),
        user_profile: terminal_user_profile,
        proxy_env: proxy_manager.get_terminal_proxy_env(),
    };

    let quota_reset_cache = quota_reset_cache::QuotaResetCache::new();
    let state = AppState {
        static_dir: static_dir.clone(),
        listen_addr,
        version: env!("CARGO_PKG_VERSION").to_string(),
        app_dir: app_dir.clone(),
        local_api_token,
        workspace_settings,
        auth_manager,
        codebuddy_manager,
        agy_manager,
        devin_manager,
        qoder_manager,
        codex_oauth_manager: auth::CodexOAuthManager::new(),
        codex_proxy_history: codex_proxy::CodexProxyHistory::new(),
        proxy_manager,
        quota_reset_cache: quota_reset_cache.clone(),
        quota_manager,
        frpc_manager,
        frps_manager,
        frp_role_manager,
        terminal_manager: terminal::TerminalManager::new_with_environment_deferred_restore(
            app_dir.join(".webclx-terminal-sessions.json"),
            terminal_env_snapshot,
            quota_reset_cache,
        ),
        preset_test_scheduler: auth::PresetTestScheduler::new(
            &app_dir.join(".webclx-terminal-sessions.json"),
        ),
        workflow_scheduler: workflow_scheduler::WorkflowScheduler::new(
            &app_dir.join(".webclx-terminal-sessions.json"),
        ),
        agent_manager: agent::AgentManager::new(&app_dir),
        agent_config: agent::AgentConfigManager::new(&app_dir),
        collaboration_manager: collaboration::CollaborationManager::new(&app_dir),
    };
    artifacts::enforce_artifact_retention(&state.app_dir)
        .await
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    codex_task::recover_interrupted_tasks(&state).await;
    state.terminal_manager.spawn_error_auto_continue_runner(
        state.workspace_settings.clone(),
        state.auth_manager.clone(),
        state.codebuddy_manager.clone(),
        state.agy_manager.clone(),
        state.qoder_manager.clone(),
    );
    state.preset_test_scheduler.spawn_runner(
        state.auth_manager.clone(),
        state.proxy_manager.clone(),
        state.workspace_settings.clone(),
    );
    state.agy_manager.set_workflow_scheduler(state.workflow_scheduler.clone());
    state.workflow_scheduler.spawn_runner(state.clone());
    state.codebuddy_manager.spawn_auto_runner();

    let app = routes::app(state.clone());

    info!("app dir: {}", app_dir.display());
    if workspace_display_root == workspace_root {
        info!("workspace root: {}", workspace_root.display());
    } else {
        info!(
            "workspace root: {} (canonical: {})",
            workspace_display_root.display(),
            workspace_root.display()
        );
    }
    if static_dir.join("index.html").is_file() {
        info!("static dir: {}", static_dir.display());
    } else {
        warn!(
            "static dir {} is missing; embedded static assets will be used",
            static_dir.display()
        );
    }
    info!("server listening on http://{}", listen_addr);
    windows_desktop::spawn_tray(listen_addr, _single_instance.notification_event());

    let shutdown_manager = Arc::new(state.terminal_manager.clone());
    if let Err(error) =
        axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(shutdown_signal(shutdown_manager))
            .await
    {
        warn!("server stopped: {error}");
    }

    Ok(())
}

async fn shutdown_signal(terminal_manager: Arc<terminal::TerminalManager>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut signal) = signal(SignalKind::terminate()) {
            let _ = signal.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    // 收到关机/重启信号时自动保存会话恢复记录（与「保存会话并关机/重启服务」菜单
    // 写同一份注册表），不再依赖用户先点菜单。必须在 finalize 断开 tmux client、
    // systemd 停掉 tmux scope 之前完成探测与写盘；自动保存不打断工作中的 agent。
    let signal_save_manager = terminal_manager.clone();
    let signal_save = tokio::task::spawn_blocking(move || {
        signal_save_manager.save_shutdown_restore_registry_for_signal()
    });
    match signal_save.await {
        Ok(Ok(saved)) => {
            info!("signal shutdown save persisted {saved} terminal session restore records");
        }
        Ok(Err(error)) => warn!("signal shutdown save failed: {error}"),
        Err(error) => warn!("signal shutdown save task failed: {error}"),
    }

    terminal_manager.finalize_output_observations_for_shutdown();
}

fn configured_listen_addr() -> anyhow::Result<SocketAddr> {
    let bind_addr =
        brand::env_var("ADDR").unwrap_or_else(|_| brand::DEFAULT_BIND_ADDR.to_string());
    let parsed: SocketAddr = bind_addr
        .parse()
        .map_err(|error| anyhow::anyhow!("{} `{bind_addr}` is invalid: {error}", brand::ADDR_ENV))?;
    Ok(force_unspecified_listen_host(parsed))
}

fn force_unspecified_listen_host(addr: SocketAddr) -> SocketAddr {
    if !addr.ip().is_unspecified() {
        warn!(
            "{} host {} is ignored; {} listens on 0.0.0.0",
            brand::ADDR_ENV,
            addr.ip(),
            brand::APP_NAME
        );
    }
    SocketAddr::new(IpAddr::V4(Ipv4Addr::UNSPECIFIED), addr.port())
}

async fn bind_server_listener(
    preferred_addr: SocketAddr,
    port_auto_increment: bool,
) -> anyhow::Result<(TcpListener, SocketAddr)> {
    let attempts = if port_auto_increment {
        MAX_BIND_PORT_ATTEMPTS
    } else {
        1
    };
    let mut last_error = None;
    let mut last_addr = preferred_addr;

    for offset in 0..attempts {
        let Some(port) = preferred_addr.port().checked_add(offset) else {
            break;
        };
        let candidate = SocketAddr::new(preferred_addr.ip(), port);
        match TcpListener::bind(candidate).await {
            Ok(listener) => {
                let bound_addr = listener.local_addr().unwrap_or(candidate);
                if candidate != preferred_addr {
                    warn!(
                        "preferred listen address {} was in use; using {}",
                        preferred_addr, bound_addr
                    );
                }
                return Ok((listener, bound_addr));
            }
            Err(error) if port_auto_increment && error.kind() == std::io::ErrorKind::AddrInUse => {
                warn!("listen address {} is in use; trying next port", candidate);
                last_addr = candidate;
                last_error = Some(error);
            }
            Err(error) => {
                return Err(anyhow::anyhow!("failed to bind {candidate}: {error}"));
            }
        }
    }

    let message = match last_error {
        Some(error) => format!(
            "failed to bind {} or the next {} ports; last attempt {} failed: {}",
            preferred_addr, attempts, last_addr, error
        ),
        None => format!("failed to bind {preferred_addr}: no valid port candidates"),
    };
    Err(anyhow::anyhow!(message))
}

fn resolve_static_dir(app_dir: &Path) -> PathBuf {
    let mut candidates = Vec::new();

    if let Some(path) = brand::env_var_os("STATIC_DIR")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    {
        push_unique_path(&mut candidates, path);
    }

    push_unique_path(&mut candidates, app_dir.join("static"));

    if let Ok(exe_path) = env::current_exe()
        && let Some(exe_dir) = exe_path.parent()
    {
        for ancestor in exe_dir.ancestors().take(4) {
            push_unique_path(&mut candidates, ancestor.join("static"));
        }
    }

    candidates
        .into_iter()
        .find(|candidate| {
            candidate.join("index.html").is_file() && candidate.join("app.js").is_file()
        })
        .unwrap_or_else(|| app_dir.join("static"))
}

fn push_unique_path(paths: &mut Vec<PathBuf>, candidate: PathBuf) {
    if !paths.iter().any(|existing| existing == &candidate) {
        paths.push(candidate);
    }
}

#[derive(Default, Deserialize)]
pub(crate) struct StaticAssetQuery {
    pub(crate) v: Option<String>,
}

async fn index_page(State(state): State<AppState>) -> Response {
    html_page_response(&state.static_dir, "index.html", include_str!("../static/index.html")).await
}

async fn spa_fallback(State(state): State<AppState>, uri: axum::http::Uri) -> Response {
    let path = uri.path();
    // Real backend/asset namespaces must keep 404-ing; only UI paths get the shell.
    if path.starts_with("/api/") || path.starts_with("/assets/") || path == "/desktop" {
        return StatusCode::NOT_FOUND.into_response();
    }
    index_page(State(state)).await
}

async fn login_page(State(state): State<AppState>) -> Response {
    html_page_response(&state.static_dir, "login.html", include_str!("../static/login.html")).await
}

async fn collaboration_page(State(state): State<AppState>) -> Response {
    html_page_response(
        &state.static_dir,
        "collaboration.html",
        include_str!("../static/collaboration.html"),
    )
    .await
}

async fn terminal_page(State(state): State<AppState>, Query(query): Query<PathQuery>) -> Response {
    match filesystem::resolve_directory_path(&state.workspace_root(), &query.path) {
        Ok(_) => {
            html_page_response(
                &state.static_dir,
                "terminal.html",
                include_str!("../static/terminal.html"),
            )
            .await
        }
        Err(_) if !query.path.trim().is_empty() => Redirect::to("/terminal").into_response(),
        Err(error) => error.into_response(),
    }
}

async fn static_asset(
    State(state): State<AppState>,
    request_headers: HeaderMap,
    Query(query): Query<StaticAssetQuery>,
    AxumPath(asset_path): AxumPath<String>,
) -> Response {
    let Some(normalized_path) = normalize_static_asset_path(&asset_path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let normalized_path = if normalized_path == Path::new("favicon.svg") {
        PathBuf::from(instance_identity::icon_path(&host::current_host_name()))
    } else {
        normalized_path
    };
    let normalized_asset_path = normalized_path.to_string_lossy().replace('\\', "/");
    let disk_path = state.static_dir.join(&normalized_path);
    let content_type = static_asset_content_type(&normalized_asset_path);

    let pre_meta = match tokio::fs::metadata(&disk_path).await {
        Ok(meta) if meta.is_file() => meta.modified().ok().map(|modified| (modified, meta.len())),
        _ => None,
    };

    if let Some((modified, len)) = pre_meta {
        let cached_etag = {
            let cache = lock_or_recover!(STATIC_ASSET_ETAG_CACHE.read());
            cache
                .get(&disk_path)
                .filter(|entry| entry.modified == modified && entry.len == len)
                .map(|entry| entry.etag.clone())
        };
        if let Some(etag) = cached_etag
            && if_none_match_matches(&request_headers, &etag)
        {
            let cache_control = static_asset_cache_control(query.v.as_deref(), &etag);
            return static_asset_not_modified_response_with_cache_control(
                content_type,
                &etag,
                cache_control,
            );
        }
    }

    match tokio::fs::read(&disk_path).await {
        Ok(contents) => {
            let etag = static_asset_etag(&contents);
            if let Ok(post_meta) = tokio::fs::metadata(&disk_path).await
                && post_meta.is_file()
                && let Ok(post_modified) = post_meta.modified()
                && post_meta.len() == contents.len() as u64
                && pre_meta.is_none_or(|(m, l)| m == post_modified && l == post_meta.len())
            {
                let mut cache = lock_or_recover!(STATIC_ASSET_ETAG_CACHE.write());
                cache.insert(
                    disk_path,
                    CachedStaticAssetEtag {
                        modified: post_modified,
                        len: post_meta.len(),
                        etag: etag.clone(),
                    },
                );
            }
            let cache_control = static_asset_cache_control(query.v.as_deref(), &etag);
            static_asset_response_with_etag_and_cache_control(
                &request_headers,
                contents,
                content_type,
                etag,
                cache_control,
            )
        }
        Err(error) => {
            let has_cached = {
                let cache = lock_or_recover!(STATIC_ASSET_ETAG_CACHE.read());
                cache.contains_key(&disk_path)
            };
            if has_cached {
                let mut cache = lock_or_recover!(STATIC_ASSET_ETAG_CACHE.write());
                cache.remove(&disk_path);
            }
            if let Some(asset) = embedded_static_asset(&normalized_asset_path) {
                warn!(
                    "failed to read {} from disk: {error}; serving embedded fallback",
                    disk_path.display()
                );
                let etag = static_asset_etag(asset.bytes);
                let cache_control = static_asset_cache_control(query.v.as_deref(), &etag);
                return static_asset_response_with_etag_and_cache_control(
                    &request_headers,
                    asset.bytes.to_vec(),
                    asset.content_type,
                    etag,
                    cache_control,
                );
            }

            if error.kind() != std::io::ErrorKind::NotFound {
                warn!("failed to read {} from disk: {error}", disk_path.display());
            }
            StatusCode::NOT_FOUND.into_response()
        }
    }
}

pub(crate) fn normalize_static_asset_path(raw: &str) -> Option<PathBuf> {
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\\') {
        return None;
    }

    let mut normalized = PathBuf::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            _ => return None,
        }
    }

    (!normalized.as_os_str().is_empty()).then_some(normalized)
}

pub(crate) fn embedded_static_asset(asset_path: &str) -> Option<EmbeddedStaticAsset> {
    let file = EMBEDDED_STATIC_DIR.get_file(asset_path)?;
    Some(EmbeddedStaticAsset {
        bytes: file.contents(),
        content_type: static_asset_content_type(asset_path),
    })
}

fn static_asset_content_type(asset_path: &str) -> &'static str {
    let lower = asset_path.to_ascii_lowercase();
    if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "text/javascript; charset=utf-8"
    } else if lower.ends_with(".json") || lower.ends_with(".map") {
        "application/json; charset=utf-8"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".ico") {
        "image/x-icon"
    } else if lower.ends_with(".wasm") {
        "application/wasm"
    } else if lower.ends_with(".woff2") {
        "font/woff2"
    } else if lower.ends_with(".woff") {
        "font/woff"
    } else if lower.ends_with(".txt") {
        "text/plain; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

pub(crate) fn static_asset_etag(contents: &[u8]) -> String {
    let digest = Sha256::digest(contents);
    format!("\"{}\"", hex::encode(&digest[..16]))
}

pub(crate) fn static_asset_cache_control(version_query: Option<&str>, etag: &str) -> &'static str {
    let bare = etag.trim_matches('"');
    if let Some(version) = version_query
        && version.len() >= 12
        && version.bytes().all(|b| b.is_ascii_hexdigit())
        && bare.starts_with(version)
    {
        STATIC_ASSET_IMMUTABLE_CACHE_CONTROL
    } else {
        STATIC_ASSET_CACHE_CONTROL
    }
}

pub(crate) async fn static_asset_etag_for_path(
    static_dir: &Path,
    normalized_path: &Path,
) -> Option<String> {
    let disk_path = static_dir.join(normalized_path);
    let pre_meta = match tokio::fs::metadata(&disk_path).await {
        Ok(meta) if meta.is_file() => meta.modified().ok().map(|modified| (modified, meta.len())),
        _ => None,
    };

    if let Some((modified, len)) = pre_meta {
        let cache = lock_or_recover!(STATIC_ASSET_ETAG_CACHE.read());
        if let Some(entry) = cache
            .get(&disk_path)
            .filter(|entry| entry.modified == modified && entry.len == len)
        {
            return Some(entry.etag.clone());
        }
    }

    match tokio::fs::read(&disk_path).await {
        Ok(contents) => {
            let etag = static_asset_etag(&contents);
            if let Ok(post_meta) = tokio::fs::metadata(&disk_path).await
                && post_meta.is_file()
                && let Ok(post_modified) = post_meta.modified()
                && post_meta.len() == contents.len() as u64
                && pre_meta.is_none_or(|(m, l)| m == post_modified && l == post_meta.len())
            {
                let mut cache = lock_or_recover!(STATIC_ASSET_ETAG_CACHE.write());
                cache.insert(
                    disk_path,
                    CachedStaticAssetEtag {
                        modified: post_modified,
                        len: post_meta.len(),
                        etag: etag.clone(),
                    },
                );
            }
            Some(etag)
        }
        Err(_) => {
            let asset_path = normalized_path.to_string_lossy().replace('\\', "/");
            embedded_static_asset(&asset_path).map(|asset| static_asset_etag(asset.bytes))
        }
    }
}

pub(crate) fn if_none_match_matches(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .any(|candidate| {
            candidate == "*" || candidate.strip_prefix("W/").unwrap_or(candidate) == etag
        })
}

pub(crate) fn apply_static_asset_headers_with_cache_control(
    response: &mut Response,
    content_type: &'static str,
    etag: &str,
    cache_control: &'static str,
) {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static(cache_control));
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type));
    if let Ok(etag_value) = HeaderValue::from_str(etag) {
        headers.insert(header::ETAG, etag_value);
    }
}

pub(crate) fn static_asset_not_modified_response_with_cache_control(
    content_type: &'static str,
    etag: &str,
    cache_control: &'static str,
) -> Response {
    let mut response = StatusCode::NOT_MODIFIED.into_response();
    apply_static_asset_headers_with_cache_control(&mut response, content_type, etag, cache_control);
    response
}

fn static_asset_response(
    request_headers: &HeaderMap,
    contents: Vec<u8>,
    content_type: &'static str,
) -> Response {
    let etag = static_asset_etag(&contents);
    static_asset_response_with_etag_and_cache_control(
        request_headers,
        contents,
        content_type,
        etag,
        STATIC_ASSET_CACHE_CONTROL,
    )
}

fn static_asset_response_with_etag_and_cache_control(
    request_headers: &HeaderMap,
    contents: Vec<u8>,
    content_type: &'static str,
    etag: String,
    cache_control: &'static str,
) -> Response {
    if if_none_match_matches(request_headers, &etag) {
        return static_asset_not_modified_response_with_cache_control(
            content_type,
            &etag,
            cache_control,
        );
    }
    let mut response = contents.into_response();
    apply_static_asset_headers_with_cache_control(
        &mut response,
        content_type,
        &etag,
        cache_control,
    );
    response
}

async fn html_page_response(
    static_dir: &Path,
    html_filename: &str,
    fallback: &'static str,
) -> Response {
    let path = static_dir.join(html_filename);
    let contents = match tokio::fs::read_to_string(&path).await {
        Ok(contents) => contents,
        Err(error) => {
            warn!("failed to read {} from disk: {error}", path.display());
            fallback.to_string()
        }
    };
    let contents = inject_host_name_into_title(contents);
    let contents =
        static_bundle::rewrite_html_with_bundles(static_dir, html_filename, contents).await;
    ([(header::CACHE_CONTROL, NO_STORE_CACHE_CONTROL)], Html(contents)).into_response()
}

fn inject_host_name_into_title(contents: String) -> String {
    let Some(title_start) = contents.find("<title>") else {
        return contents;
    };
    let title_content_start = title_start + "<title>".len();
    let Some(title_end_offset) = contents[title_content_start..].find("</title>") else {
        return contents;
    };
    let title_content_end = title_content_start + title_end_offset;
    let title = &contents[title_content_start..title_content_end];
    let updated_title = format!("{title} - {}", host::current_host_name());

    let mut next = String::with_capacity(contents.len() + updated_title.len() + 3);
    next.push_str(&contents[..title_content_start]);
    next.push_str(&updated_title);
    next.push_str(&contents[title_content_end..]);
    next
}

#[cfg(test)]
mod tests {
    use super::{embedded_static_asset, normalize_static_asset_path, static_asset_content_type};
    use std::path::PathBuf;

    #[test]
    fn normalize_static_asset_path_accepts_nested_assets() {
        assert_eq!(
            normalize_static_asset_path("/vendor/xterm.js"),
            Some(PathBuf::from("vendor/xterm.js"))
        );
    }

    #[test]
    fn normalize_static_asset_path_rejects_traversal() {
        assert_eq!(normalize_static_asset_path("../app.js"), None);
        assert_eq!(normalize_static_asset_path("vendor/../app.js"), None);
        assert_eq!(normalize_static_asset_path("vendor\\xterm.js"), None);
    }

    #[test]
    fn embedded_assets_include_page_dependencies() {
        assert!(embedded_static_asset("app.js").is_some());
        assert!(embedded_static_asset("styles.css").is_some());
        assert!(embedded_static_asset("terminal-cursor-guard.js").is_some());
        assert!(embedded_static_asset("terminal-ime-policy.js").is_some());
        assert!(embedded_static_asset("terminal-resume-extract.js").is_some());
        assert!(embedded_static_asset("terminal-selection-geometry.js").is_some());
        assert!(embedded_static_asset("terminal-session-activity.js").is_some());
        assert!(embedded_static_asset("terminal-session-storage.js").is_some());
        assert!(embedded_static_asset("terminal-settings.js").is_some());
        assert!(embedded_static_asset("workspace-project-icons.js").is_some());
        for index in 0..crate::instance_identity::ICON_COUNT {
            assert!(embedded_static_asset(&format!("favicon-{index}.svg")).is_some());
        }
        assert!(embedded_static_asset("terminal-touch-selection-policy.js").is_some());
        assert!(embedded_static_asset("vendor/xterm.js").is_some());
    }

    #[test]
    fn terminal_tools_full_access_controls_are_embedded() {
        let terminal_html =
            embedded_static_asset("terminal.html").expect("terminal.html should be embedded");
        let html =
            std::str::from_utf8(terminal_html.bytes).expect("terminal.html should be valid UTF-8");
        let terminal_tools_js = embedded_static_asset("terminal-tools.js")
            .expect("terminal-tools.js should be embedded");
        let tools_js = std::str::from_utf8(terminal_tools_js.bytes)
            .expect("terminal-tools.js should be valid UTF-8");
        let terminal_mobile_keys_js = embedded_static_asset("terminal-mobile-keys.js")
            .expect("terminal-mobile-keys.js should be embedded");
        let mobile_keys_js = std::str::from_utf8(terminal_mobile_keys_js.bytes)
            .expect("terminal-mobile-keys.js should be valid UTF-8");
        let tools_position = html
            .find("id=\"terminal-tools-button\"")
            .expect("terminal tools button should exist");
        let keyboard_position = html
            .find("id=\"terminal-mobile-keys\"")
            .expect("terminal mobile keyboard should exist");
        let fab_position = html
            .find("id=\"terminal-fab\"")
            .expect("terminal FAB should exist");
        let menu_start = html
            .find("id=\"terminal-tools-menu\"")
            .expect("terminal tools dropdown menu should exist");
        let menu_end = html[menu_start..]
            .find("id=\"terminal-command-collections-menu\"")
            .map(|offset| menu_start + offset)
            .expect("terminal tools dropdown menu should end before collections menu");
        let menu = &html[menu_start..menu_end];

        assert!(keyboard_position < tools_position);
        assert!(tools_position < fab_position);
        assert!(fab_position < menu_start);
        assert!(!html.contains("data-action=\"paste_clipboard\""));
        assert!(menu.contains("id=\"terminal-copy-all\""));
        assert!(menu.contains("data-action=\"copy_all_text\""));
        assert!(!html.contains("id=\"terminal-tools-dialog\""));
        assert!(!html.contains("id=\"terminal-tools-panel\""));
        assert!(html.contains("aria-controls=\"terminal-tools-menu\""));
        assert!(html.contains("aria-haspopup=\"menu\""));
        assert!(html.contains("aria-expanded=\"false\""));
        for id in [
            "session-detail-toggle",
            "session-agent-toggle",
            "session-model-family-toggle",
            "session-context-toggle",
            "session-auto-continue-toggle",
        ] {
            assert_eq!(html.matches(&format!("id=\"{id}\"")).count(), 1);
            assert!(menu.contains(&format!("id=\"{id}\"")));
        }
        assert!(menu.contains("role=\"menu\""));
        assert!(menu.contains("type=\"checkbox\""));
        assert!(!html.contains("terminal-codex-full-access-toggle"));
        assert!(!html.contains("terminal-codex-full-access-start"));
        assert!(embedded_static_asset("terminal-tools.js").is_some());
        assert!(tools_js.contains("terminalToolsRestoringTriggerFocus = true"));
        assert!(
            mobile_keys_js
                .contains("target === terminalToolsButtonEl && terminalToolsRestoringTriggerFocus")
        );
    }

    #[test]
    fn static_asset_content_type_uses_browser_types() {
        assert_eq!(static_asset_content_type("terminal.js"), "text/javascript; charset=utf-8");
        assert_eq!(static_asset_content_type("module.mjs"), "text/javascript; charset=utf-8");
        assert_eq!(static_asset_content_type("favicon.svg"), "image/svg+xml");
        assert_eq!(static_asset_content_type("icon.png"), "image/png");
        assert_eq!(static_asset_content_type("app.ico"), "image/x-icon");
        assert_eq!(static_asset_content_type("manifest.json"), "application/json; charset=utf-8");
        assert_eq!(static_asset_content_type("font.woff2"), "font/woff2");
        assert_eq!(static_asset_content_type("core.wasm"), "application/wasm");
    }

    #[test]
    fn static_asset_response_supports_etag_and_304() {
        use axum::http::{HeaderMap, StatusCode, header};

        let body = b"console.log('ok');".to_vec();
        let empty = HeaderMap::new();
        let first =
            super::static_asset_response(&empty, body.clone(), "text/javascript; charset=utf-8");
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(
            first.headers().get(header::CACHE_CONTROL).unwrap(),
            super::STATIC_ASSET_CACHE_CONTROL
        );
        let etag = first
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(etag.starts_with('"') && etag.ends_with('"'));

        let mut conditional = HeaderMap::new();
        conditional.insert(header::IF_NONE_MATCH, format!("W/{etag}, \"other\"").parse().unwrap());
        let cached = super::static_asset_response(
            &conditional,
            body.clone(),
            "text/javascript; charset=utf-8",
        );
        assert_eq!(cached.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            cached
                .headers()
                .get(header::ETAG)
                .unwrap()
                .to_str()
                .unwrap(),
            etag
        );

        let mut stale = HeaderMap::new();
        stale.insert(header::IF_NONE_MATCH, "\"stale-etag\"".parse().unwrap());
        let refreshed =
            super::static_asset_response(&stale, body, "text/javascript; charset=utf-8");
        assert_eq!(refreshed.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn static_asset_metadata_cache_hits_304_without_rereading_disk_file() {
        use axum::{
            body::to_bytes,
            extract::{Path as AxumPath, State},
            http::{HeaderMap, HeaderValue, StatusCode, header},
        };

        let temp_dir = TestTempDir::new("webclx-static-asset-cache-hit-test");
        let static_dir = temp_dir.path().join("static");
        std::fs::create_dir_all(&static_dir).unwrap();
        let disk_path = static_dir.join("cached.js");
        let payload = b"console.log('cached-v1');";
        tokio::fs::write(&disk_path, payload).await.unwrap();

        let state = test_state(temp_dir.path(), static_dir);

        let first = super::static_asset(
            State(state.clone()),
            HeaderMap::new(),
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("cached.js".to_string()),
        )
        .await;
        assert_eq!(first.status(), StatusCode::OK);
        assert_eq!(
            first.headers().get(header::CACHE_CONTROL).unwrap(),
            super::STATIC_ASSET_CACHE_CONTROL
        );
        assert_eq!(
            first.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/javascript; charset=utf-8"
        );
        let etag = first
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        let first_body = to_bytes(first.into_body(), usize::MAX).await.unwrap();
        assert_eq!(first_body.as_ref(), payload);

        {
            let cache = super::lock_or_recover!(super::STATIC_ASSET_ETAG_CACHE.read());
            let entry = cache
                .get(&disk_path)
                .expect("cache entry should be populated");
            assert_eq!(entry.etag, etag);
            assert_eq!(entry.len, payload.len() as u64);
        }

        let mut conditional = HeaderMap::new();
        conditional.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&etag).unwrap());
        let hit = super::static_asset(
            State(state.clone()),
            conditional,
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("cached.js".to_string()),
        )
        .await;
        assert_eq!(hit.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(hit.headers().get(header::ETAG).unwrap(), etag.as_str());
        assert!(
            to_bytes(hit.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );

        // Replace only the cached ETag in-memory while keeping disk (modified, len) unchanged.
        // A 304 matching the sentinel proves `static_asset` avoided reading and hashing the file.
        let sentinel = "\"sentinel-from-meta-cache\"";
        {
            let mut cache = super::lock_or_recover!(super::STATIC_ASSET_ETAG_CACHE.write());
            let entry = cache.get_mut(&disk_path).unwrap();
            entry.etag = sentinel.to_string();
        }
        let mut sentinel_headers = HeaderMap::new();
        sentinel_headers.insert(header::IF_NONE_MATCH, HeaderValue::from_static(sentinel));
        let cached_304 = super::static_asset(
            State(state),
            sentinel_headers,
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("cached.js".to_string()),
        )
        .await;
        assert_eq!(cached_304.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(
            cached_304.headers().get(header::CACHE_CONTROL).unwrap(),
            super::STATIC_ASSET_CACHE_CONTROL
        );
        assert_eq!(
            cached_304.headers().get(header::CONTENT_TYPE).unwrap(),
            "text/javascript; charset=utf-8"
        );
        assert_eq!(cached_304.headers().get(header::ETAG).unwrap(), sentinel);
        assert!(
            to_bytes(cached_304.into_body(), usize::MAX)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn static_asset_invalidates_immediately_on_length_or_mtime_change_and_deletion() {
        use axum::{
            body::to_bytes,
            extract::{Path as AxumPath, State},
            http::{HeaderMap, HeaderValue, StatusCode, header},
        };
        use std::time::Duration;

        let temp_dir = TestTempDir::new("webclx-static-asset-invalidation-test");
        let static_dir = temp_dir.path().join("static");
        std::fs::create_dir_all(&static_dir).unwrap();
        let disk_path = static_dir.join("app.js");
        let v1 = b"console.log('v1');";
        tokio::fs::write(&disk_path, v1).await.unwrap();

        let state = test_state(temp_dir.path(), static_dir);

        let r1 = super::static_asset(
            State(state.clone()),
            HeaderMap::new(),
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("app.js".to_string()),
        )
        .await;
        assert_eq!(r1.status(), StatusCode::OK);
        let etag1 = r1
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();

        // Modify with different length.
        let v2 = b"console.log('v2-longer');";
        assert_ne!(v1.len(), v2.len());
        tokio::fs::write(&disk_path, v2).await.unwrap();
        let mut h1 = HeaderMap::new();
        h1.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&etag1).unwrap());
        let r2 = super::static_asset(
            State(state.clone()),
            h1,
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("app.js".to_string()),
        )
        .await;
        assert_eq!(r2.status(), StatusCode::OK);
        let etag2 = r2
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert_ne!(etag2, etag1);
        assert_eq!(to_bytes(r2.into_body(), usize::MAX).await.unwrap().as_ref(), v2);

        // Modify with identical length and bumped mtime.
        let prev_mtime = std::fs::metadata(&disk_path).unwrap().modified().unwrap();
        let v3 = b"console.log('v3-edited');";
        assert_eq!(v2.len(), v3.len());
        tokio::fs::write(&disk_path, v3).await.unwrap();
        std::fs::File::options()
            .write(true)
            .open(&disk_path)
            .unwrap()
            .set_modified(prev_mtime + Duration::from_secs(2))
            .unwrap();

        let mut h2 = HeaderMap::new();
        h2.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&etag2).unwrap());
        let r3 = super::static_asset(
            State(state.clone()),
            h2,
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("app.js".to_string()),
        )
        .await;
        assert_eq!(r3.status(), StatusCode::OK);
        let etag3 = r3
            .headers()
            .get(header::ETAG)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert_ne!(etag3, etag2);
        assert_eq!(to_bytes(r3.into_body(), usize::MAX).await.unwrap().as_ref(), v3);

        let mut h3 = HeaderMap::new();
        h3.insert(header::IF_NONE_MATCH, HeaderValue::from_str(&etag3).unwrap());
        let hit3 = super::static_asset(
            State(state.clone()),
            h3.clone(),
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("app.js".to_string()),
        )
        .await;
        assert_eq!(hit3.status(), StatusCode::NOT_MODIFIED);

        // Delete file from disk -> must evict cache and fall back to embedded asset (not stale 304).
        tokio::fs::remove_file(&disk_path).await.unwrap();
        let fallback = super::static_asset(
            State(state),
            h3,
            axum::extract::Query(super::StaticAssetQuery::default()),
            AxumPath("app.js".to_string()),
        )
        .await;
        assert_eq!(fallback.status(), StatusCode::OK);
        let embedded = embedded_static_asset("app.js").unwrap();
        assert_eq!(
            to_bytes(fallback.into_body(), usize::MAX)
                .await
                .unwrap()
                .as_ref(),
            embedded.bytes
        );
        let cache = super::lock_or_recover!(super::STATIC_ASSET_ETAG_CACHE.read());
        assert!(!cache.contains_key(&disk_path));
    }

    #[tokio::test]
    async fn static_asset_version_query_controls_immutable_caching() {
        use axum::{
            extract::{Path as AxumPath, Query, State},
            http::{HeaderMap, StatusCode, header},
        };

        let temp_dir = TestTempDir::new("webclx-static-asset-immutable-test");
        let static_dir = temp_dir.path().join("static");
        std::fs::create_dir_all(&static_dir).unwrap();
        let disk_path = static_dir.join("theme-init.js");
        let payload = b"console.log('theme');";
        tokio::fs::write(&disk_path, payload).await.unwrap();
        let state = test_state(temp_dir.path(), static_dir);

        let etag = super::static_asset_etag(payload);
        let ver = etag.trim_matches('"')[..16].to_string();

        let matched = super::static_asset(
            State(state.clone()),
            HeaderMap::new(),
            Query(super::StaticAssetQuery { v: Some(ver) }),
            AxumPath("theme-init.js".to_string()),
        )
        .await;
        assert_eq!(matched.status(), StatusCode::OK);
        assert_eq!(
            matched.headers().get(header::CACHE_CONTROL).unwrap(),
            super::STATIC_ASSET_IMMUTABLE_CACHE_CONTROL
        );

        let mismatched = super::static_asset(
            State(state),
            HeaderMap::new(),
            Query(super::StaticAssetQuery {
                v: Some("20261127-ui-unify".to_string()),
            }),
            AxumPath("theme-init.js".to_string()),
        )
        .await;
        assert_eq!(mismatched.status(), StatusCode::OK);
        assert_eq!(
            mismatched.headers().get(header::CACHE_CONTROL).unwrap(),
            super::STATIC_ASSET_CACHE_CONTROL
        );
    }

    pub(crate) fn test_state(app_dir: &std::path::Path, static_dir: PathBuf) -> super::AppState {
        std::fs::create_dir_all(app_dir).unwrap();
        super::AppState {
            static_dir,
            listen_addr: std::net::SocketAddr::from(([127, 0, 0, 1], 0)),
            version: "test".to_string(),
            app_dir: app_dir.to_path_buf(),
            local_api_token: std::sync::Arc::from("test-local-api-token"),
            workspace_settings: crate::settings::SettingsManager::load(app_dir).unwrap(),
            auth_manager: crate::auth::AuthPresetManager::load(app_dir).unwrap(),
            codebuddy_manager: crate::codebuddy::CodeBuddyManager::load(
                app_dir.to_path_buf(),
                std::env::temp_dir(),
            )
            .unwrap(),
            agy_manager: crate::agy::Manager::load(app_dir.to_path_buf(), std::env::temp_dir()),
            devin_manager: crate::devin::DevinManager::load(
                app_dir.to_path_buf(),
                std::env::temp_dir(),
            ),
            qoder_manager: crate::qoder::QoderManager::load(
                app_dir.to_path_buf(),
                std::env::temp_dir(),
            ),
            codex_oauth_manager: crate::auth::CodexOAuthManager::new(),
            codex_proxy_history: crate::codex_proxy::CodexProxyHistory::new(),
            proxy_manager: crate::proxy::ProxyManager::load(app_dir).unwrap(),
            quota_reset_cache: crate::quota_reset_cache::QuotaResetCache::new(),
            quota_manager: crate::quota::QuotaConfigManager::load(app_dir),
            frpc_manager: crate::frpc::FrpcManager::load(app_dir, 0).unwrap(),
            frps_manager: crate::frpc::FrpsManager::load(app_dir).unwrap(),
            frp_role_manager: crate::frpc::FrpRoleManager::load(app_dir, 0).unwrap(),
            terminal_manager: crate::terminal::TerminalManager::new(
                app_dir.join(".webclx-terminal-sessions.json"),
            ),
            preset_test_scheduler: crate::auth::PresetTestScheduler::new(
                &app_dir.join(".webclx-terminal-sessions.json"),
            ),
            workflow_scheduler: crate::workflow_scheduler::WorkflowScheduler::new(
                &app_dir.join(".webclx-terminal-sessions.json"),
            ),
            agent_manager: crate::agent::AgentManager::new(app_dir),
            agent_config: crate::agent::AgentConfigManager::new(app_dir),
            collaboration_manager: crate::collaboration::CollaborationManager::new(app_dir),
        }
    }

    pub(crate) struct TestTempDir(PathBuf);

    impl TestTempDir {
        pub(crate) fn new(label: &str) -> Self {
            use std::sync::atomic::{AtomicU64, Ordering};
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            Self(std::env::temp_dir().join(format!("{label}-{nanos}-{seq}")))
        }

        pub(crate) fn path(&self) -> &std::path::Path {
            &self.0
        }
    }

    impl Drop for TestTempDir {
        fn drop(&mut self) {
            let mut cache = super::lock_or_recover!(super::STATIC_ASSET_ETAG_CACHE.write());
            cache.retain(|path, _| !path.starts_with(&self.0));
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}
