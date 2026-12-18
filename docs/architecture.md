# Better Robinhood — Open-Core Desktop & Control Plane Architecture

This document explains how the local desktop trading workstation (`packages/desktop` + `packages/server` + `packages/web`) pairs with the optional Discord membership control plane (`packages/control-plane`).

For the low-latency SMART execution pipeline, rate governor lanes, and WebSocket delta design, see [execution-architecture.md](execution-architecture.md).

---

## Security & Trust Boundary

| Plane | Where It Runs | What It Holds | What It NEVER Touches |
| --- | --- | --- | --- |
| **Execution Plane** (`packages/desktop`, `packages/server`, `packages/web`) | User's own macOS or Windows computer (`127.0.0.1`) | User's Robinhood OAuth tokens (OS Keychain / AES-256-GCM), local `node:sqlite` order/trigger/audit ledger, active SMART chase sagas | Other users' data, Discord Bot token, Ed25519 private signing key |
| **Control Plane** (`packages/control-plane`) | Operator's HTTPS server + PostgreSQL + S3/R2 | Discord user IDs, cached guild-role status, Ed25519 private signing key (`/run/secrets`), release metadata, optional synced UI layouts | **Never** receives Robinhood OAuth tokens, brokerage account numbers, positions, or orders |

---

## Desktop Auth & Update Lifecycle (Official Signed Builds)

1. **Member portal download:** Member visits `https://<control-plane>/login`, signs in via Discord OAuth2 (`identify`), and the control plane checks guild role membership via the Discord Bot API (`GET /api/v10/guilds/{guildId}/members/{userId}`). Eligible members receive short-lived (60s) presigned R2/S3 URLs to download signed `.dmg` or `.exe` installers.
2. **Local desktop startup:** Electron (`packages/desktop`) spawns `@better-robinhood/server` as a child process using `ELECTRON_RUN_AS_NODE=1`, binds strictly to `127.0.0.1` (`41973`, falling back to an ephemeral loopback port if occupied), and loads the local SPA via a one-time `#code=...` bootstrap token.
3. **Discord membership verification (PKCE S256):**
   - Local BFF generates PKCE `code_verifier` / `code_challenge` and opens `https://<control-plane>/auth/discord?mode=desktop&desktop_port=<port>&desktop_state=<state>&code_challenge=<s256>` in the user's system browser.
   - Control plane validates Discord guild roles and redirects strictly to `http://127.0.0.1:<port>/auth/control-plane/callback` with a single-use 2-minute code.
   - Local BFF exchanges `code` + `code_verifier` at `POST /api/v1/entitlement/exchange`, verifies the returned Ed25519 JWT offline against the pinned public key, and stores the encrypted bundle locally.
4. **Lapsed membership protection (Exit-Only Recovery Mode):**
   - Entitlement tokens refresh automatically; if Discord reports the member's role was removed, the control plane issues a signed JWT with `entitlementActive: false`.
   - Local BFF enters **Exit-Only Recovery Mode**: new opening orders (`BTO`/`STO`) and entry triggers (`ENTRY_BUY`/`ENTRY_SELL`) are rejected (`403 MEMBERSHIP_EXPIRED`), while closing orders (`STC`/`BTC`), Flatten, Cancel, armed `EXIT` triggers, and Robinhood Disconnect remain available so no trader is ever trapped in live risk.
   - If the Discord API suffers a transient 5xx outage, already-entitled members retain active access during a 15-minute grace window.
5. **Robinhood MCP connection:** Runs 100% locally between the user's machine (`http://127.0.0.1:<port>/oauth/callback`) and `https://agent.robinhood.com/mcp/trading`.

---

## Building From Source vs Official Signed Builds

- **Source builds (`RH_ENTITLEMENT_REQUIRED` unset):** Entitlement checking is disabled (`mode: 'disabled'`). Anyone can audit, modify, and run Better Robinhood locally with their own Robinhood MCP account.
- **Official signed builds (`packages/desktop/build-config.json`):** Generated during CI release builds with `entitlementRequired: true`, `controlPlaneUrl`, `entitlementPublicKeyPem`, and `updateFeedUrl`.
