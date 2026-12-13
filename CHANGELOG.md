# Changelog

## v1.10.25 (2026-12-13)

- Added unified scheduled account warmup across `Codex OAuth`, `AGY`, and `API` presets, including a weekly-0% refresh-before-warmup strategy in the scheduler and task UI.
- Enhanced AGY account import & compaction: supports raw `refresh_token`, automatic 2FA note extraction, OAuth email resolution, noisy/nested JSON parsing, recent workspace JSON auto-detection, and AGY status bar context-usage auto-compaction parsing.
- Improved experience-save session close UX with a unified 6-second countdown cancel-close button and message revocation on undo.
- Hardened runtime reliability: target-terminal freeze & strict `ok === true` anti-replay protection for slash commands, UTC+8 weekday peak-hour detection for GLM/DeepSeek, and self-organized group member auto-numbering fix.
- Backported CI/non-root fixes (`runuser` gated on Linux root, writable cache fallback in `scripts/prepare-source-release-dir.sh`), added `--version` and alphabetical `Cargo.lock` sorting to `scripts/sync-to-hqcode.py`, and reached 100% HTML i18n coverage (`1472/1472`).

## v1.10.24 (2026-12-13)

- Upgraded HQCode to the single-source 7-crate workspace architecture (`api_catalog_core`, `auth_core`, `codex_proxy_core`, `i18n_core`, `runtime_paths_core`, `settings_core`, `terminal_core`) with compile-time `hqcode-brand` isolation (`19900`, `hqcode_session`, `hqcode_*` tmux/systemd isolation, and `HQCODE_*` env defaults).
- Added multi-language localization architecture: zero-dependency embedded JSON locale catalogs in `crates/i18n_core` (`locales/en.json` + `zh-CN`/`zh-TW`/`en`/`ja`/`ko` + `translate_with_vars`), generalized `registerPack` + `t(source, vars)` in `static/i18n.js`, incremental `scripts/i18n-audit.py --check-html` coverage gate (`1458/1458` HTML items), and expanded JS/backend English translations.
- Synced upstream workspace features: unified task center, message feed basket & visibility-aware backoff polling, workspace scene snapshots, global quick search (`Ctrl+Shift+K` / `Alt+K`), runtime diagnostics, multi-state scheduled message delivery tracking, countdown close undo (`Ctrl+Alt+Z`), AGY quota scheduling, and responsive mobile tabs.
- Aligned `.github/workflows/release.yml`, `install.sh`, and `install.ps1` for verified 5-platform releases (`linux-x86_64`, `linux-arm64`, `macos-arm64`, `macos-x86_64`, `windows-x86_64`) with embedded `static/` assets and SHA-256 checksums.

## v0.2.0 (2026-11-25)

- Added shared `hq_remote_connect` workspace crate: endpoint auto-discovery (`Public` / `Tailscale` / `LAN` / `Loopback`), one-time pairing tickets (`GET /pair` shell + `POST /api/remote/redeem` anti-prefetch burn), terminal + SVG QR rendering, and `0o600` paired-device registry with instant Cookie revocation (`401`).
- Extended `hq_auth` with device-bound `SessionClaims` (backward-compatible with legacy session cookies) and direct password reset support.
- Added `hqcode serve --lan` / `--public-url` / `--no-qr`, startup diagnostic + scannable terminal QR card, and `hqcode doctor`, `hqcode passwd`, `hqcode pair` CLI subcommands.
- Upgraded desktop and mobile UX: `#connect-modal` remote QR pairing & device management, mobile session selector (`#mobile-session-select`), compact non-overlapping mobile topbar, Enter-to-send quick input (`#mobile-quick-input`), `^D` / arrow mobile soft keys, 3-second two-click confirmation for session close and Git revert, sub-project Quick Launch cwd tracking, and 1-click import/edit of local `~/.codex` and `~/.claude` configs in `hq_presets`.
- Updated GitHub Actions `.github/workflows/release.yml` to use `macos-latest` and portable SHA-256 checksums for all 4 release targets (`linux-x86_64`, `linux-aarch64`, `macos-aarch64`, `macos-x86_64`).

## v0.1.0 (2026-11-25)

- Initial public MIT release of **HQCode**.
- Parameterized shared workspace crates: `hq_fs_atomic`, `hq_runtime_paths`, `hq_workspace`, `hq_tmux`, `hq_auth`, `hq_presets`.
- Persistent `tmux` session engine with `runuser -u USER -- SHELL -l`, 5ms erase-key pacing, backlog replay, and cross-session output search.
- Lightweight Git Review drawer (`status`, line-numbered unified `diff`, `revert`, `commit`) with automatic active-session directory tracking.
- Responsive dark WebUI with EN/中文 language toggle, session tabs, inline rename, `visualViewport`-aware mobile soft-key bar, and zero external frontend build step.
- One-line `install.sh`, release packaging script, GitHub Actions CI/Release workflows, Dockerfile, and systemd unit template.
