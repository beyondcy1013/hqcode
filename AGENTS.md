# HQCode Repository Guidelines

HQCode is the public MIT-licensed Rust + web control plane derived from `webClx`, running persistent isolated `tmux` sessions for Claude Code, Codex, CodeBuddy, OpenCode, and interactive shells.

> The earlier minimal MVP prototype is preserved locally under `legacy-hqcode/` (gitignored and excluded from Cargo workspace).

## Single-Source Architecture & Synchronization

- **Shared Development Upstream (`webClx`)**: Features, bug fixes, and localization dictionaries are developed once in the upstream `webClx` tree and exported deterministically into `/home/codes/tools/hqcode` via `python3 /home/codes/tools/webClx/scripts/sync-to-hqcode.py --target /home/codes/tools/hqcode`.
- **Binary & Workspace**: Root crate `hqcode` (`src/brand.rs`, `src/main.rs`, `src/routes/`, `src/terminal/`, `src/cli.rs`, `src/login.rs`) plus 7 workspace crates (`api_catalog_core`, `auth_core`, `codex_proxy_core`, `i18n_core`, `runtime_paths_core`, `settings_core`, `terminal_core`).
- **Compile-Time Brand Isolation (`default = ["hqcode-brand"]`)**:
  - Default bind: `0.0.0.0:19900` (`HQCODE_ADDR`, fallback `WEBCLX_ADDR`).
  - Session cookie: `hqcode_session`.
  - Auth/credential files: `.hqcode-session-secret`, `.hqcode-login-credentials.json`, `.hqcode-initial-password`, `.hqcode-cross-instance-trust` (default user `hqcode`).
  - `tmux` isolation: `tmux -L hqcode_<session_id>` and transient scope `hqcode-tmux-<session_id>.scope` (`After=hqcode.service`).
- **Static Assets & Multi-Language (`i18n`)**:
  - `static/` is embedded with `include_dir!` (`HQCODE_STATIC_DIR` / `<cwd>/static` overrides at runtime). Keep shared `?v=` query versions across `static/index.html` and `static/terminal.html` aligned per `tests/html-shared-asset-versions.test.mjs`.
  - Backend localization lives in `crates/i18n_core` (`locales/en.json` + compiled `messages.rs`), supporting `zh-CN`, `zh-TW`, `en`, `ja`, and `ko` with `translate_with_vars`. Frontend localization uses `static/i18n.js` (`registerPack(locale, entries, templates, meta)` and `t(source, vars)`) plus `static/i18n-en.js`.
  - Run `python3 scripts/i18n-audit.py --check-html` before commits or releases to verify zero untranslated HTML strings and inspect any new JS/Rust strings.

## Terminal I/O & Preset Semantics

- Terminal ownership is limited to creating/adopting the PTY/`tmux` session and forwarding terminal I/O bytes.
- New login shells must use `runuser -u USER -- SHELL -l` (never `--login`, which breaks `runuser -u` + `tmux` on target Linux hosts).
- Never inject or override `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or bypass env vars for terminal sessions.

## Public Sanitization Gate

- Never commit operator `SKILL.md` skills (other than the bundled runtime `builtin-skills/webclx-terminal-message/`), `.codex/skills/`, `.kiro/`, `.grok/`, `.workbuddy/`, `.zcode/`, private hostnames, internal tunnel endpoints, hardcoded LAN IPs, `.hqcode-*`, `.webclx-*`, `*.log`, `*.bak*`, or credential files into this repository. `scripts/sync-to-hqcode.py` enforces this gate automatically on every export.

## Verification

- `python3 scripts/i18n-audit.py --check-html`
- `node --test tests/i18n-runtime.test.mjs tests/i18n-coverage.test.mjs tests/html-shared-asset-versions.test.mjs`
- `cargo test --offline -p i18n_core -p terminal_core`
- `cargo test --offline --bin hqcode login::tests`
- `cargo test --offline --bin hqcode cli::tests`
- `cargo test --offline --bin hqcode terminal::tmux::tests`
- `cargo test --offline --bin hqcode routes::tests`
- `cargo build --offline --release`
