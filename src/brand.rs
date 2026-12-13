//! Compile-time brand configuration isolating `webClx` (default) and `HQCode` (`hqcode-brand` feature).

use std::{env, ffi::OsString};

#[cfg(not(feature = "hqcode-brand"))]
mod spec {
    pub const APP_NAME: &str = "webClx";
    pub const BIN_NAME: &str = "webclx";
    pub const BIN_EXE_NAME: &str = "webclx.exe";
    pub const DEFAULT_BIND_ADDR: &str = "0.0.0.0:11111";
    pub const DEFAULT_LOCAL_URL: &str = "http://127.0.0.1:11111";
    pub const DEFAULT_USERNAME: &str = "webclx";
    pub const SESSION_COOKIE_NAME: &str = "webclx_session";
    pub const SESSION_COOKIE_ALT_PREFIX: &str = "webclx_session_";
    pub const SECRET_FILE_NAME: &str = ".webclx-session-secret";
    pub const CREDENTIALS_FILE_NAME: &str = ".webclx-login-credentials.json";
    pub const INITIAL_PASSWORD_FILE_NAME: &str = ".webclx-initial-password";
    pub const TRUST_SECRET_FILE_NAME: &str = ".webclx-cross-instance-trust";
    pub const PRIMARY_URL_ENV: &str = "WEBCLX_URL";
    pub const ADDR_ENV: &str = "WEBCLX_ADDR";
    pub const DISABLE_MLOCK_ENV: &str = "WEBCLX_DISABLE_MLOCK";
    pub const SOURCE_REPO_DIR_ENV: &str = "WEBCLX_SOURCE_REPO_DIR";
    pub const COMPILE_WORK_DIR_ENV: &str = "WEBCLX_COMPILE_WORK_DIR";
    pub const DEFAULT_COMPILE_WORK_DIR: &str = "/data/cargo-target/webclx-compile";
    pub const DEFAULT_BIN_DIR: &str = "/home/bin/webclx";
    pub const DEFAULT_LOG_FILTER: &str = "webclx=info,tower_http=info";
    pub const TMUX_SOCKET_PREFIX: &str = "webclx";
    pub const TMUX_SCOPE_PREFIX: &str = "webclx-tmux";
    pub const TMUX_SCOPE_GLOB: &str = "webclx-tmux-*.scope";
    pub const SERVICE_UNIT: &str = "webclx.service";
}

#[cfg(feature = "hqcode-brand")]
mod spec {
    pub const APP_NAME: &str = "HQCode";
    pub const BIN_NAME: &str = "hqcode";
    pub const BIN_EXE_NAME: &str = "hqcode.exe";
    pub const DEFAULT_BIND_ADDR: &str = "0.0.0.0:19900";
    pub const DEFAULT_LOCAL_URL: &str = "http://127.0.0.1:19900";
    pub const DEFAULT_USERNAME: &str = "hqcode";
    pub const SESSION_COOKIE_NAME: &str = "hqcode_session";
    pub const SESSION_COOKIE_ALT_PREFIX: &str = "hqcode_session_";
    pub const SECRET_FILE_NAME: &str = ".hqcode-session-secret";
    pub const CREDENTIALS_FILE_NAME: &str = ".hqcode-login-credentials.json";
    pub const INITIAL_PASSWORD_FILE_NAME: &str = ".hqcode-initial-password";
    pub const TRUST_SECRET_FILE_NAME: &str = ".hqcode-cross-instance-trust";
    pub const PRIMARY_URL_ENV: &str = "HQCODE_URL";
    pub const ADDR_ENV: &str = "HQCODE_ADDR";
    pub const DISABLE_MLOCK_ENV: &str = "HQCODE_DISABLE_MLOCK";
    pub const SOURCE_REPO_DIR_ENV: &str = "HQCODE_SOURCE_REPO_DIR";
    pub const COMPILE_WORK_DIR_ENV: &str = "HQCODE_COMPILE_WORK_DIR";
    pub const DEFAULT_COMPILE_WORK_DIR: &str = "/data/cargo-target/hqcode-compile";
    pub const DEFAULT_BIN_DIR: &str = "/home/bin/hqcode";
    pub const DEFAULT_LOG_FILTER: &str = "hqcode=info,tower_http=info";
    pub const TMUX_SOCKET_PREFIX: &str = "hqcode";
    pub const TMUX_SCOPE_PREFIX: &str = "hqcode-tmux";
    pub const TMUX_SCOPE_GLOB: &str = "hqcode-tmux-*.scope";
    pub const SERVICE_UNIT: &str = "hqcode.service";
}

#[allow(unused_imports)]
pub use spec::*;

/// Reads `<BRAND_PREFIX>_<suffix>` with `WEBCLX_<suffix>` fallback under `hqcode-brand`.
#[allow(dead_code)]
pub fn env_var(suffix: &str) -> Result<String, env::VarError> {
    #[cfg(feature = "hqcode-brand")]
    {
        match env::var(format!("HQCODE_{suffix}")) {
            Ok(value) => Ok(value),
            Err(env::VarError::NotPresent) => env::var(format!("WEBCLX_{suffix}")),
            Err(err) => Err(err),
        }
    }
    #[cfg(not(feature = "hqcode-brand"))]
    {
        env::var(format!("WEBCLX_{suffix}"))
    }
}

/// Reads an optional `OsString` env var with `HQCODE_*` -> `WEBCLX_*` fallback under `hqcode-brand`.
#[allow(dead_code)]
pub fn env_var_os(suffix: &str) -> Option<OsString> {
    #[cfg(feature = "hqcode-brand")]
    {
        env::var_os(format!("HQCODE_{suffix}")).or_else(|| env::var_os(format!("WEBCLX_{suffix}")))
    }
    #[cfg(not(feature = "hqcode-brand"))]
    {
        env::var_os(format!("WEBCLX_{suffix}"))
    }
}

/// Returns the `terminal_core::TerminalBrand` matching the compiled binary brand.
pub fn terminal_brand() -> terminal_core::TerminalBrand {
    terminal_core::TerminalBrand::new(TMUX_SOCKET_PREFIX, TMUX_SCOPE_PREFIX, SERVICE_UNIT)
}

/// Builds the isolated tmux `-L` socket name for `session_id`.
pub fn tmux_socket_name(session_id: &str) -> String {
    format!("{TMUX_SOCKET_PREFIX}_{session_id}")
}

/// Builds the transient systemd scope unit filename for `session_id`.
pub fn tmux_scope_unit_file(session_id: &str) -> String {
    format!("{TMUX_SCOPE_PREFIX}-{session_id}.scope")
}

/// Returns `true` when `program_name` is an un-subcommanded serve executable name.
pub fn is_serve_program_name(program_name: &str) -> bool {
    #[cfg(feature = "hqcode-brand")]
    {
        program_name.eq_ignore_ascii_case("hqcode")
            || program_name.eq_ignore_ascii_case("hqcode.exe")
    }
    #[cfg(not(feature = "hqcode-brand"))]
    {
        program_name.eq_ignore_ascii_case("webClx")
            || program_name.eq_ignore_ascii_case("webClx.exe")
    }
}
