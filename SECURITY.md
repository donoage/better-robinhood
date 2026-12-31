# Security Policy

Better Robinhood is a **local-first** desktop options workstation. Protecting brokerage credentials and preventing unintended order execution are core design invariants.

## Security Architecture Summary

- **Zero Third-Party Broker Token Custody:** Robinhood OAuth 2.1 + PKCE flows run directly between your computer (or your own self-hosted container) and `https://agent.robinhood.com/mcp/trading`. Better Robinhood operates no central cloud backend.
- **Encrypted Credential Storage:** Tokens are persisted locally via Electron `safeStorage` / OS Keychain (macOS Keychain and Windows Credential Manager) or AES-256-GCM (`0600`) on your own self-hosted `/data` volume.
- **Fail-Closed Binding & Session Auth:** The Fastify BFF binds exclusively to `127.0.0.1` by default and authenticates sessions via a one-time `#code=...` bootstrap handshake, `Host`/`Origin`/`Sec-Fetch-Site` checks, and `X-CSRF-Token` validation. Opt-in non-loopback container deployments (`RH_HOST=0.0.0.0`) refuse to start unless `RH_ACCESS_TOKEN` (16+ chars) is configured.
- **Zero External Telemetry or Logo Proxies:** Better Robinhood runs 100% locally with no backend control plane or external logo API; ticker badges render deterministically in the browser.
- **Defense-in-Depth Execution Guardrails:** Launches in `READ-ONLY` mode by default and enforces explicit hold confirmations on high-risk actions (`STO`, opening `MKT`, Snap BID/ASK, short `Flat`, `Flatten All`).

## Supported Versions

Security fixes are released on `main` and shipped in the latest desktop release (`v0.2.x`).

| Version | Supported |
| :--- | :---: |
| Latest (`0.2.x`) | Yes |
| Older releases | Upgrade to latest |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues or Discussions.**

Instead, please report them privately via **[GitHub Security Advisories](https://github.com/donoage/better-robinhood/security/advisories/new)** on `donoage/better-robinhood`.

Include as much of the following as possible:
- Affected package(s) (`packages/desktop`, `packages/server`, `packages/web`, `packages/shared`, etc.)
- Steps to reproduce or proof-of-concept (please scrub any real account numbers, tokens, or PII — you can use the app's **Tools → Copy Redacted Diagnostics** helper)
- Potential impact and any suggested remediation

### Response Expectations

- **Acknowledgement:** Within 48 hours
- **Triage & Fix Plan:** Within 5 business days
- **Coordinated Disclosure:** We will credit reporters (unless anonymity is preferred) once a patched release is published.
