# Security Policy

## Scope & Deployment Guidance

HQCode provides direct shell execution, workspace file editing, and Git operations inside a single host binary.

- Default binding is `0.0.0.0:19900` (port > 10000) for LAN and phone QR access; pass `--addr 127.0.0.1:19900` for loopback-only mode, and expose over the public internet only behind TLS reverse proxy authentication, VPN, or Tailscale.
- Initial bootstrap passwords and session secrets are stored with owner-only permissions (`0600` on Unix) inside the data directory (default `~/.hqcode`).
- Never commit `.hqcode-*` credential files, API keys, or private hostnames.

## Reporting a Vulnerability

Please report security issues privately via GitHub Security Advisories or contact the repository maintainers before disclosing publicly.
