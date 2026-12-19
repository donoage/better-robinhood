# Security Policy

Better Robinhood is a **local-first** desktop options workstation. Protecting brokerage credentials and preventing unintended order execution are core design invariants.

## Security Architecture Summary

- **Zero Third-Party Broker Token Custody:** Robinhood OAuth 2.1 + PKCE flows run exclusively on `127.0.0.1` loopback between your computer and `https://agent.robinhood.com/mcp/trading`.
- **OS-Native Credential Encryption:** Tokens are persisted locally via Electron `safeStorage` / OS Keychain (macOS Keychain and Windows Credential Manager, with AES-256-GCM fallback).
- **Strict Loopback Binding:** The local Fastify BFF binds only to `127.0.0.1` and authenticates browser/desktop sessions via a one-time `#code=...` bootstrap handshake.
- **No Broker Data on Control Plane:** When using the optional open-core Discord entitlement server (`packages/control-plane`), the server **never** receives Robinhood OAuth tokens, brokerage account numbers, positions, balances, or order payloads.
- **Exit-Only Safety Invariant:** Even if an optional membership entitlement expires while you hold live options positions, closing (`STC`/`BTC`), `Flatten`, `Cancel`, armed `EXIT` triggers, and `Disconnect` remain enabled so you are never trapped in live risk.
- **Defense-in-Depth Execution Guardrails:** Launches in `READ-ONLY` mode by default and enforces explicit hold confirmations on high-risk actions (`STO`, opening `MKT`, Snap BID/ASK, short `Flat`, `Flatten All`).

## Supported Versions

Security fixes are released on `main` and shipped in the latest desktop release (`v0.1.x`).

| Version | Supported |
| :--- | :---: |
| Latest (`0.1.x`) | Yes |
| Older releases | Upgrade to latest |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues or Discussions.**

Instead, please report them privately via **[GitHub Security Advisories](https://github.com/donoage/better-robinhood/security/advisories/new)** on `donoage/better-robinhood`.

Include as much of the following as possible:
- Affected package(s) (`packages/desktop`, `packages/server`, `packages/web`, `packages/control-plane`, etc.)
- Steps to reproduce or proof-of-concept (please scrub any real account numbers, tokens, or PII — you can use the app's **Tools → Copy Redacted Diagnostics** helper)
- Potential impact and any suggested remediation

### Response Expectations

- **Acknowledgement:** Within 48 hours
- **Triage & Fix Plan:** Within 5 business days
- **Coordinated Disclosure:** We will credit reporters (unless anonymity is preferred) once a patched release is published.
