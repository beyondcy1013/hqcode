# Single-Source Workspace & Multi-Language Architecture

HQCode serves as the public MIT-licensed release repository derived from the shared `webClx` codebase. Instead of manually copying patches between two diverging trees, shared Rust crates, routes, frontend assets, tests, and translations are authored once in `webClx` and exported deterministically into `/home/codes/tools/hqcode`.

## Workspace Crates (`crates/`)

| Crate | Responsibility |
|---|---|
| `i18n_core` | Zero-dependency locale resolution (`X-Locale` > `hqcode_locale`/`webclx_locale` cookie > `Accept-Language`), embedded JSON catalogs (`locales/en.json`), `translate_with_vars`, and backend error/message translation (`zh-CN`, `zh-TW`, `en`, `ja`, `ko`) |
| `terminal_core` | Persistent `tmux` session abstractions, `TerminalBrand` naming (`set_terminal_brand`), terminal title/resume parsers, process/scope helpers |
| `auth_core` | Provider presets, OAuth helpers, model catalog, `config.toml` / `auth.json` reconciliation, and `hqcode-brand` port/URL feature support |
| `settings_core` | Strongly-typed workspace settings schema, validation, and serialization |
| `api_catalog_core` | Model provider catalog and metadata helpers |
| `codex_proxy_core` | Local upstream protocol translation & proxy forwarding primitives |
| `runtime_paths_core` | Cross-platform process/directory path helpers |

## Compile-Time Brand Parameterization (`hqcode-brand` & `src/brand.rs`)

Both binaries share the exact same Rust modules under `src/`:

- **`webClx` (default build)**: Uses `WEBCLX_*` environment variables, port `11111`, cookie `webclx_session`, tmux prefix `webclx`, and includes host-specific diagnostics (`cymusic_diagnostics`).
- **`HQCode` (`default = ["hqcode-brand"]` feature)**: Activated automatically in `/home/codes/tools/hqcode/Cargo.toml`. Switches `src/brand.rs`, `auth_core`, and `terminal_core::TerminalBrand` to `HQCODE_*` defaults (with `WEBCLX_*` env fallback), port `19900`, cookie `hqcode_session`, tmux prefix `hqcode`, and compiles out host-specific private modules.

## Declarative Sanitized Sync (`scripts/sync-to-hqcode.py`)

Exporting upstream updates from `webClx` into `HQCode` runs a single command in `webClx`:

```bash
python3 /home/codes/tools/webClx/scripts/sync-to-hqcode.py --target /home/codes/tools/hqcode
```

Controlled by `scripts/hqcode-sync-manifest.json`, the exporter:
1. Syncs whitelisted `crates/`, `src/`, `static/`, `tests/`, `patches/`, `build-assets/`, `builtin-skills/`, and public `scripts/`.
2. Preserves HQCode-owned brand, docs, installer, and GitHub Release workflow files (`icon.ico`, `static/favicon.ico`, `README*`, `CHANGELOG.md`, `AGENTS.md`, `install.sh`, `install.ps1`, `.github/workflows/release.yml`, `docs/`).
3. Purges private logs/backups/scripts/assistant directories and neutralizes example/test hostnames and LAN IPs.
4. Generates `Cargo.toml` (`name = "hqcode"`, `default = ["hqcode-brand"]`) and updates HTML titles/logos.
5. Fails immediately if the final **Sanitization Gate** detects any private file, hostname, or LAN IP inside the public tree.

## Multi-Language (`i18n`) Workflow

- **Backend (`crates/i18n_core`)**: Looks up flat UTF-8 JSON dictionaries under `crates/i18n_core/locales/` first (compiled in via `include_str!`), then falls back to `src/messages.rs`. Contributors can add languages simply by adding a JSON catalog without editing translation match arms.
- **Frontend (`static/i18n.js` + `static/i18n-*.js`)**: Supports arbitrary locales via `packsByLocale` in `registerPack(locale, entries, templates, meta)` and parameterized templates via `webclxI18n.t("... {key} ...", { key: value })`.
- **Incremental Audit Gate (`scripts/i18n-audit.py`)**: Scans `static/*.html`, `static/*.js`, and `src/**/*.rs`, tests HTML/JS strings through Node's real `i18n.js` runtime, exports missing keys via `--export-missing`, and fails CI/releases on any untranslated HTML string via `--check-html`.
