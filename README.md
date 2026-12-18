# Better Robinhood

Open-source desktop options workstation built on top of the official **Robinhood MCP** trading endpoint (`https://agent.robinhood.com/mcp/trading`).

> **Disclaimer:** Better Robinhood is an independent, unofficial open-source project and is not affiliated with, endorsed by, or sponsored by Robinhood Markets, Inc. Options trading involves substantial risk of loss. All orders are placed directly from your own computer under your own Robinhood credentials.

---

## Download Installers

Prebuilt macOS (Apple Silicon & Intel) and Windows (x64) installers are published publicly on **[GitHub Releases](https://github.com/donoage/better-robinhood/releases/latest)** with `SHA256SUMS.txt` checksums:

- **macOS (Apple Silicon / M1–M4):** `Better-Robinhood-*-mac-arm64.dmg`
- **macOS (Intel):** `Better-Robinhood-*-mac-x64.dmg`
- **Windows (64-bit):** `Better-Robinhood-*-win-x64.exe`

> **First launch (unsigned preview builds):** Until platform code-signing certificates are added, macOS Gatekeeper may require opening via **Right-click → Open** (or **System Settings → Privacy & Security → Open Anyway**), and Windows SmartScreen may require **More info → Run anyway**.

---

## Why Local-First?

Robinhood's official MCP OAuth flow is designed for local user-run clients (`127.0.0.1` loopback callbacks), not third-party multi-tenant web servers. Running Better Robinhood locally on your own macOS or Windows machine means:

- **Native 1-click Robinhood OAuth 2.1 + PKCE:** Connects straight to `http://127.0.0.1:41973/oauth/callback` with zero copy-paste workarounds.
- **Zero third-party broker token custody:** Your Robinhood OAuth tokens stay strictly in your OS Keychain (macOS Keychain / Windows Credential Manager, with AES-256-GCM fallback).
- **Your own residential IP & full rate budget:** No shared datacenter IP rate-limit collisions or multi-account WAF triggers.
- **Auditable open-core code:** Anyone can inspect, audit, and build from source. Official signed macOS (`.dmg`) and Windows (`.exe`) installers + auto-updates can optionally pair with the included open-core Discord membership control plane (`packages/control-plane`).

---

## Key Capabilities

- **Desk (`Alt+1`) & ToS Flexible Grid (`Alt+2`):** Single-symbol Desk workspace plus `2` (`2×1`), `4` (`2×2`), or `6` (`2×3`) paired `[Chart | Active Trader]` pods with draggable splitters.
- **Full 81-rung Active Trader DOM ladder & L2 book:** Centered `±40` tick option ladder (`TosActiveTraderCell`), 41-rung Desk ladder (`TradeLadder`), and 40-level equity depth (`L2 Book`).
- **Midpoint-seeking SMART execution:** Wire-aware dwell (`computeAdaptiveSmartDwellMs`), `110ms` touch-verify, `t=0ms` optimistic UI acknowledgement, lightweight `ORDER_STATE_DELTA` WebSocket frames, and multi-pod quote focus pinning.
- **Local server-side price triggers & OCO brackets:** Evaluated in the local BFF process (never throttled by background browser tabs) with atomic SQLite single-fire locks.
- **Safety guardrails:** Defaults to `READ-ONLY` mode, enforces explicit press-and-hold confirmation on high-risk actions (`STO`, opening `MKT`, Snap BID/ASK, short `Flat`, `Flatten All`), contract locks, collar checks, and single-owner cancel epochs.
- **Deterministic Simulation Mode (`npm run dev:sim`):** Runs offline against an in-process `FakeRobinhoodMcpServer` with zero real broker calls.

---

## Workspaces

| Package | Role |
| --- | --- |
| `packages/shared` | Zod contracts, WebSocket schemas, sub-cent money math, tick rounding, US market-hours logic, and entitlement types (`@better-robinhood/shared`). |
| `packages/server` | Local loopback Fastify BFF, OAuth 2.1 + MCP client, 3-lane `RateGovernor`, `ExecutionEngine`, `TriggerEngine`, `node:sqlite` WAL ledger, and optional Ed25519 entitlement gate (`@better-robinhood/server`). |
| `packages/web` | React 19 + Vite + Tailwind v4 workstation UI (`@better-robinhood/web`). |
| `packages/desktop` | Cross-platform Electron desktop shell (macOS `.dmg` & Windows `.exe`) with tray persistence and strict external-URL allowlisting (`@better-robinhood/desktop`). |
| `packages/control-plane` | Optional open-core Discord OAuth2 + guild role entitlement server, Ed25519 JWT/JWKS issuer, and presigned R2/S3 installer & auto-update server (`@better-robinhood/control-plane`). |
| `packages/fake-robinhood-mcp` | Deterministic in-process mock Robinhood MCP server for simulation mode, unit tests, and Playwright E2E (`@better-robinhood/fake-mcp`). |

---

## Quick Start (Build & Run Locally From Source)

Prerequisites: **Node.js 22+** and **npm**.

```bash
npm install
npm run build
```

### 1. Simulation Mode (No Robinhood account needed)

```bash
npm run dev:sim
```

Open `http://127.0.0.1:41974` in your browser.

### 2. Live Local Mode (Your own Robinhood MCP account)

```bash
npm run build
npm start
```

Open the one-time bootstrap URL saved to `~/.better-robinhood/launch-url.txt` (chmod `0600`), click **Connect Robinhood**, and sign in with your Robinhood account.

> **Note:** Robinhood MCP permits placing and cancelling orders only on your **Agentic** account (`agenticAllowed: true`). Your Primary account connects read-only.

### 3. Run the Desktop App (Electron)

```bash
npm run build
npm run dev:desktop
```

Package installers:

```bash
# macOS (.dmg + .zip for arm64 & x64)
npm run package:mac -w @better-robinhood/desktop

# Windows (.exe NSIS installer for x64)
npm run package:win -w @better-robinhood/desktop
```

---

## Open-Core Control Plane (Optional Self-Hosted Discord Gate & Updates)

Operators distributing signed macOS/Windows builds to a Discord community can host `packages/control-plane` on any Linux server behind HTTPS (e.g., Caddy + PostgreSQL + Cloudflare R2):

- **Discord OAuth2 (`identify` only)** + Bot API guild role check (`DISCORD_GUILD_ID`, `DISCORD_ALLOWED_ROLE_IDS`)
- **Offline-verifiable Ed25519 JWTs** (`/.well-known/jwks.json`) with atomic refresh token rotation
- **Safe Exit-Only Recovery Mode:** If a member's Discord role expires while they hold an open options position, official desktop builds block new opening orders (`BTO`/`STO`) and entry triggers while keeping closing (`STC`/`BTC`), Flatten, Cancel, and Disconnect fully enabled
- **Member-gated presigned R2/S3 downloads & `electron-updater` feed**

See [packages/control-plane/.env.example](packages/control-plane/.env.example) and [docs/architecture.md](docs/architecture.md) for deployment details.

---

## Verification

```bash
# Build, typecheck, and run all deterministic Vitest tests
npm run build && npm run typecheck && npm test

# Run Playwright browser E2E suite against FakeRobinhoodMcpServer
npm run test:e2e
```

---

## License

[MIT](LICENSE)
