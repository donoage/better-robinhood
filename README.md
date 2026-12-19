<div align="center">

<a href="https://github.com/donoage/better-robinhood">
  <img src="docs/assets/hero-banner.jpg" alt="Better Robinhood — Local-First Desktop Options Workstation for Robinhood MCP" width="100%" />
</a>

<br />

<h3>Institutional-grade, local-first desktop options workstation built on official Robinhood MCP</h3>

<p>
  <a href="https://github.com/donoage/better-robinhood/releases/latest">
    <img src="https://img.shields.io/github/v/release/donoage/better-robinhood?style=flat-square&color=10B981&label=Release" alt="Latest Release" />
  </a>
  <a href="https://github.com/donoage/better-robinhood/releases">
    <img src="https://img.shields.io/github/downloads/donoage/better-robinhood/total?style=flat-square&color=26A69A&label=Downloads" alt="GitHub Downloads" />
  </a>
  <a href="https://github.com/donoage/better-robinhood/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/donoage/better-robinhood/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status" />
  </a>
  <a href="https://github.com/donoage/better-robinhood/actions/workflows/release-desktop.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/donoage/better-robinhood/release-desktop.yml?style=flat-square&label=Installers" alt="Desktop Installers" />
  </a>
  <a href="https://github.com/donoage/better-robinhood/stargazers">
    <img src="https://img.shields.io/github/stars/donoage/better-robinhood?style=flat-square&color=F59E0B&logo=github" alt="GitHub Stars" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/donoage/better-robinhood?style=flat-square&color=3B82F6" alt="MIT License" />
  </a>
</p>

<p>
  <img src="https://img.shields.io/badge/Platform-macOS%20(ARM64%20%2F%20x64)%20%7C%20Windows%20(x64)-181A1E?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node 22+" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB" alt="React 19" />
  <img src="https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron" />
</p>

<p>
  <a href="#download-installers"><strong>Download</strong></a> &nbsp;·&nbsp;
  <a href="#interface-showcase"><strong>Screenshots</strong></a> &nbsp;·&nbsp;
  <a href="#key-features"><strong>Features</strong></a> &nbsp;·&nbsp;
  <a href="#getting-started"><strong>User Guide</strong></a> &nbsp;·&nbsp;
  <a href="#keyboard-shortcuts"><strong>Shortcuts</strong></a> &nbsp;·&nbsp;
  <a href="#architecture"><strong>Architecture</strong></a> &nbsp;·&nbsp;
  <a href="#star-history"><strong>Star History</strong></a>
</p>

<br />

<img src="docs/assets/screenshot-desk.png" alt="Better Robinhood Desk View — Dark Matte Charcoal Theme" width="100%" />

<sub><strong>Desk Workspace (<code>Alt+1</code>)</strong> — 0DTE option chain with ATM laser bar &amp; POP%, dual synchronized underlying + contract charts, NBBO depth gauge, SMART midpoint chase ticket, payoff curve, instant exit holdings ladder, and live portfolio Greeks.</sub>

</div>

<br />

> [!WARNING]
> **Disclaimer:** Better Robinhood is an independent, unofficial open-source project and is **not** affiliated with, endorsed by, or sponsored by Robinhood Markets, Inc. Options trading involves substantial risk of loss. All orders are routed directly from your own computer under your own Robinhood credentials via the official **Robinhood MCP** endpoint (`https://agent.robinhood.com/mcp/trading`).

---

## Why Better Robinhood?

Robinhood's official MCP OAuth 2.1 flow is built for local user-run clients (`127.0.0.1` loopback callbacks), not shared multi-tenant cloud bots. Running a dedicated workstation natively on your own machine gives you desktop-grade execution speed without ever handing broker tokens to a third party.

| Capability | Robinhood Web / Mobile | Third-Party Cloud Bots | **Better Robinhood (Local-First)** |
| :--- | :---: | :---: | :---: |
| **161-Rung Active Trader DOM & 40-Level L2 Book** | No | Rarely | **Built-in** |
| **Multi-Pod Flexible Grid (`2×1` / `2×2` / `2×3`)** | No | No | **Built-in (`Alt+2`)** |
| **Midpoint-Seeking SMART Order Chase** | Manual | Varies | **Adaptive wire-aware dwell** |
| **Server-Side Price Triggers, Trailing Stops & OCO** | Basic | Cloud-hosted | **Local BFF + atomic SQLite lock** |
| **Broker OAuth Token Custody** | Robinhood | Third-party servers | **Strictly your OS Keychain** |
| **Rate-Limit & IP Isolation** | Your IP | Shared datacenter IPs | **Your own residential IP** |
| **Deterministic Offline Simulation Mode** | No | No | **Built-in (`npm run dev:sim`)** |
| **Open Source & Auditable** | Closed | Closed | **MIT Licensed** |

---

## Interface Showcase

### ToS Flexible Grid (`Alt+2`) — Multi-Pod `[Chart | Active Trader]` Layout

Monitor and trade `2` (`2×1`), `4` (`2×2`), or `6` (`2×3`) paired chart + Active Trader DOM pods simultaneously with draggable splitters, RSI/MACD overlays, inline position P&L, and 1-click Flatten controls.

<p align="center">
  <img src="docs/assets/screenshot-tos-grid.png" alt="Better Robinhood ToS Flexible Grid — 2x2 Multi-Pod Layout" width="100%" />
</p>

### Built for Every Desk & Workflow

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshot-paper-theme.png" alt="Warm Paper Light Theme" width="100%" />
      <p align="center"><strong>Warm Paper Light Mode</strong><br /><sub>Editorial high-contrast daylight palette alongside Dark Matte Charcoal — toggle anytime from the top bar.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshot-privacy-mode.png" alt="Privacy Mode (Shift+P)" width="100%" />
      <p align="center"><strong>Privacy Mode (<code>Shift+P</code>)</strong><br /><sub>Instantly masks Net Liq, Option BP, account IDs, dollar P&amp;L, and contract sizes for safe screen sharing &amp; streaming.</sub></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <img src="docs/assets/screenshot-command-palette.png" alt="Command Palette (Cmd/Ctrl+K)" width="85%" />
      <p><strong>Keyboard-First Command Palette (<code>Cmd/Ctrl+K</code>)</strong><br /><sub>Jump across tickers, switch Desk / ToS Grid workspaces, open the Guided Setup Wizard, toggle Privacy Mode, or open the Execution Audit Ledger without touching the mouse.</sub></p>
    </td>
  </tr>
</table>

---

## Key Features

### Execution & Low-Latency Routing
- **SMART Midpoint Chase:** Rests limit orders inside the spread to capture midpoint price improvement before stepping toward touch, powered by wire-aware dwell (`computeAdaptiveSmartDwellMs`) and `110ms` touch-verify polling.
- **`t=0ms` Optimistic UI & Delta Frames:** Instant account-scoped `SUBMITTING` acknowledgement paired with lightweight `ORDER_STATE_DELTA` WebSocket frames (~1–3 KB) so ladders stay snappy under rapid fire.
- **3-Lane Rate Governor:** Prioritizes `URGENT_TRADING` (orders/cancels) ahead of `INTERACTIVE` (chain switches/quote warming) and `BACKGROUND` polling within Robinhood MCP's ~4 req/s rate budget.
- **Pre-Click & Hover Quote Warming:** Focus-pins active contracts and warms quotes on hover/press-down so broker submits execute against fresh NBBO data.

### Workspaces, Ladders & Analytics
- **Desk (`Alt+1`) & ToS Flexible Grid (`Alt+2`):** Switch instantaneously between a deep 3-column single-symbol workstation and a `2`, `4`, or `6` pod multi-contract grid.
- **Active Trader DOM & L2 Book:** Centered `±80` tick (`161`-rung) Active Trader DOM ladder in Grid pods, `201`-rung expandable Desk ladder, and `40`-level equity L2 book.
- **Payoff Curve, Greeks & Holdings Exit Bar:** Interactive payoff curve/heat view, live portfolio Net Delta & Theta/Day footer, and inline `TP/SL`, partial scale-out, `Flatten`, and **1-Click Roll** modal directly on every open option position.

### Automation & Local Risk Guardrails
- **Local Price Triggers, Trailing Stops & OCO Brackets:** Evaluated inside the local Fastify BFF (never throttled by background browser tabs) with atomic SQLite single-fire locks.
- **Defense-in-Depth Safety:** Always launches in `READ-ONLY` mode; enforces explicit press-and-hold confirmations on high-risk actions (`STO`, opening `MKT`, Snap BID/ASK, short `Flat`, `Flatten All`), contract collars, and single-owner cancel epochs (`Shift+X` Cancel All).
- **OS-Native Credential Encryption:** Robinhood OAuth tokens stay strictly on your machine via Electron `safeStorage` / OS Keychain (macOS Keychain & Windows Credential Manager, with AES-256-GCM fallback).
- **Desktop Fill Alerts & Audit CSV Export:** Native OS notifications on fills/rejections, expandable desk feed telemetry, one-click **Audit Trail CSV** export, and zero-PII **Copy Redacted Diagnostics**.

---

## Download Installers

Prebuilt **macOS** (Apple Silicon & Intel) and **Windows** (x64) installers with built-in auto-updates (`latest-mac.yml` / `latest.yml`) and `SHA256SUMS.txt` verification are published on **[GitHub Releases](https://github.com/donoage/better-robinhood/releases/latest)**:

| Platform | Architecture | Installer Artifact | Download |
| :--- | :--- | :--- | :--- |
| **macOS** | Apple Silicon (M1–M4) | `Better-Robinhood-*-mac-arm64.dmg` | [Latest Release](https://github.com/donoage/better-robinhood/releases/latest) |
| **macOS** | Intel (x64) | `Better-Robinhood-*-mac-x64.dmg` | [Latest Release](https://github.com/donoage/better-robinhood/releases/latest) |
| **Windows** | 64-bit (x64) | `Better-Robinhood-*-win-x64.exe` | [Latest Release](https://github.com/donoage/better-robinhood/releases/latest) |
| **Checksums** | All platforms | `SHA256SUMS.txt` | [Verify Integrity](https://github.com/donoage/better-robinhood/releases/latest) |

<details>
<summary><strong>First-Launch Instructions (Unsigned Preview Builds — macOS Gatekeeper & Windows SmartScreen)</strong></summary>

<br />

Until platform code-signing certificates are enrolled in CI, your OS may show a standard unverified-publisher prompt on first launch:

- **macOS (Gatekeeper):** Drag **Better Robinhood** into `/Applications`, then **Right-click → Open** (or open **System Settings → Privacy & Security → Open Anyway**).
- **Windows (SmartScreen):** Run the `.exe` installer and click **More info → Run anyway**.

Verify installer integrity anytime against `SHA256SUMS.txt`:

```bash
# macOS
shasum -a 256 Better-Robinhood-*-mac-arm64.dmg

# Windows (PowerShell)
Get-FileHash .\Better-Robinhood-*-win-x64.exe -Algorithm SHA256
```

</details>

---

## Getting Started

### Option 1 — Live Trading Setup (Desktop App)

Launch the desktop app and follow the built-in **4-Step Setup Guide** (accessible anytime from **Tools → Setup Guide** or `Cmd/Ctrl+K`):

1. **Connect Robinhood MCP Locally:** Click **Connect Robinhood** to complete native OAuth 2.1 + PKCE via `http://127.0.0.1:41973/oauth/callback`. No tokens leave your machine.
2. **Select & Fund Your Agentic Account:** Robinhood MCP permits placing and cancelling orders exclusively on your **Agentic** brokerage account (`agenticAllowed: true`). Your Primary account connects safely in read-only mode.
3. **Disable Per-Order Trade Approvals:** In the Robinhood mobile app → **Agentic Settings**, toggle **Trade Approvals** OFF so SMART chase and bracket exits route without manual phone prompts.
4. **Unlock Live Mode When Ready:** Better Robinhood always boots in `READ-ONLY`. Switch to `LIVE` in the top bar (and choose `SAFE` 2-step confirmation, `ARMED · Hold 160ms`, or `ARMED · 1-Click` execution) when you're ready to trade.

> [!TIP]
> Want to test every button, ladder, chart, trigger, and SMART chase order with zero real broker calls? Use **Simulation Mode** below — it takes 30 seconds and requires no Robinhood account.

---

### Option 2 — Try in 30 Seconds (Offline Simulation Mode)

Prerequisites: **Node.js 22+** and **npm**.

```bash
git clone https://github.com/donoage/better-robinhood.git
cd better-robinhood
npm install
npm run build
npm run dev:sim
```

Open **`http://127.0.0.1:41974`** in your browser. Simulation Mode runs against the in-process `FakeRobinhoodMcpServer` with seeded options positions, live ticking quotes, realistic chains, and zero external network calls.

---

### Option 3 — Run Live or Package Installers From Source

```bash
# Live Local Mode (connects to official Robinhood MCP)
npm run build
npm start
# Open the one-time bootstrap URL written to ~/.better-robinhood/launch-url.txt (chmod 0600)

# Run the Electron Desktop App locally
npm run dev:desktop
```

<details>
<summary><strong>Build Native macOS / Windows Installers Locally</strong></summary>

```bash
# macOS (.dmg + .zip for Apple Silicon & Intel)
npm run package:mac -w @better-robinhood/desktop

# Windows (.exe NSIS installer for x64)
npm run package:win -w @better-robinhood/desktop
```

</details>

---

## Keyboard Shortcuts

Every critical action in Better Robinhood is reachable from the keyboard (suppressed inside modals except `Esc`, and inside text inputs except `Esc`, `Cmd/Ctrl+K`, and `Cmd/Ctrl+Enter` in Quick Ticket):

| Shortcut | Action |
| :--- | :--- |
| `Cmd/Ctrl + K` | Open Command Palette (jump tickers, workspaces, tools) |
| `Alt + 1` / `Alt + 2` | Switch between **Desk** and **ToS Flexible Grid** |
| `Shift + P` | Toggle **Privacy Mode** (mask balances, P&L, account IDs & sizes) |
| `Shift + X` | **Cancel All** working orders immediately |
| `/` | Focus ticker search |
| `1` – `6` | Quick-switch watchlist tickers (`SPY`, `QQQ`, `NVDA`, `TSLA`, `AAPL`, `IWM`) |
| `0` | Jump to `0DTE` expiration |
| `Alt + ←` / `Alt + →` | Previous / next option expiration |
| `↑` / `↓` | Move selected strike up / down |
| `C` / `P` | Flip selected contract between **Call** and **Put** |
| `S` / `L` / `K` | Set order type: **SMART Chase** / **Limit** / **Market** |
| `B` / `M` / `A` | Peg limit price to **Bid** / **Mid** / **Ask** |
| `-` / `=` | Step limit price down / up by 1 tick |
| `[` / `]` | Decrease / increase contract quantity |
| `Cmd/Ctrl + Enter` | Submit active Quick Ticket order (250ms anti-bounce + distinct keyup) |
| `R` / `?` / `Esc` | Refresh quotes / Toggle Shortcuts Help / Close modal or cancel confirmation |

---

## Architecture

Better Robinhood splits cleanly into a **100% local Execution Plane** running on your computer and an **optional Open-Core Control Plane** for communities distributing signed builds.

```mermaid
flowchart LR
  subgraph Local["User's Machine (127.0.0.1 — Zero Cloud Token Custody)"]
    direction TB
    UI["Electron Shell + React 19 UI<br/>(Desk · ToS Grid · DOM · Charts)"]
    BFF["Local Fastify BFF<br/>(OAuth 2.1 PKCE · 3-Lane RateGovernor<br/>SMART Chase · TriggerEngine)"]
    DB[("node:sqlite WAL<br/>Ledger & Audit")]
    KC[("OS Keychain /<br/>safeStorage")]
    UI <-->|"HTTP + ORDER_STATE_DELTA WS"| BFF
    BFF <--> DB
    BFF <--> KC
  end

  RH["Official Robinhood MCP<br/>agent.robinhood.com/mcp/trading"]
  CP["Optional Control Plane<br/>(Discord OAuth2 · Ed25519 JWKS<br/>R2/S3 Installers)"]

  BFF <-->|"Direct Residential IP<br/>User OAuth Token"| RH
  BFF -.->|"Optional Signed<br/>Entitlement Check"| CP
```

### Monorepo Workspaces

| Package | Scope | Role |
| :--- | :--- | :--- |
| [`packages/shared`](packages/shared) | `@better-robinhood/shared` | Zod contracts, WebSocket schemas, sub-cent money math, tick rounding, US market-hours logic, and entitlement types. |
| [`packages/server`](packages/server) | `@better-robinhood/server` | Loopback Fastify BFF, OAuth 2.1 + MCP client, 3-lane `RateGovernor`, `ExecutionEngine`, `TriggerEngine`, `node:sqlite` WAL ledger, and optional Ed25519 gate. |
| [`packages/web`](packages/web) | `@better-robinhood/web` | React 19 + Vite + Tailwind v4 workstation UI (Dark Matte Charcoal & Warm Paper themes). |
| [`packages/desktop`](packages/desktop) | `@better-robinhood/desktop` | Cross-platform Electron shell (`.dmg` & `.exe`), OS `safeStorage`, tray persistence, auto-updater, and strict external-URL allowlisting. |
| [`packages/control-plane`](packages/control-plane) | `@better-robinhood/control-plane` | Optional self-hosted Discord OAuth2 + guild role entitlement server, Ed25519 JWT/JWKS issuer, and presigned R2/S3 release feed. |
| [`packages/fake-robinhood-mcp`](packages/fake-robinhood-mcp) | `@better-robinhood/fake-mcp` | Deterministic in-process mock Robinhood MCP server powering Simulation Mode, integration tests, and Playwright E2E. |

Deep-dive technical references:
- **[System & Trust Boundary Architecture](docs/architecture.md)**
- **[Execution Engine, SMART Chase & Low-Latency Architecture](docs/execution-architecture.md)**

---

## Security & Trust Model

- **Zero third-party broker custody:** OAuth tokens are negotiated locally on `127.0.0.1` and stored encrypted via Electron `safeStorage` / OS Keychain. The optional control plane never receives Robinhood tokens, account numbers, positions, or orders.
- **Strict loopback binding:** The BFF listens exclusively on `127.0.0.1` with a one-time `#code=...` bootstrap session handshake.
- **Exit-Only Recovery Mode:** Even if an operator uses the optional Discord entitlement plane and a member's role lapses mid-trade, closing orders (`STC`/`BTC`), Flatten, Cancel, armed `EXIT` triggers, and Disconnect remain unlocked so no trader is ever trapped in live risk.

<details>
<summary><strong>Optional Self-Hosted Open-Core Control Plane (Discord Role Gate & Signed Updates)</strong></summary>

<br />

Operators distributing signed macOS/Windows builds to a Discord community can self-host `packages/control-plane` behind HTTPS (e.g., Caddy + PostgreSQL + Cloudflare R2):

- **Discord OAuth2 (`identify` scope only)** + Bot API guild role verification (`DISCORD_GUILD_ID`, `DISCORD_ALLOWED_ROLE_IDS`)
- **Offline-verifiable Ed25519 JWTs** (`/.well-known/jwks.json`) with atomic refresh token rotation and 15-minute Discord 5xx grace window
- **Member-gated presigned R2/S3 downloads** & `electron-updater` feed

See [packages/control-plane/.env.example](packages/control-plane/.env.example) and [docs/architecture.md](docs/architecture.md) for deployment instructions.

</details>

---

## Development & Testing

```bash
# Build all workspaces, typecheck, and run deterministic Vitest unit + integration tests
npm run build && npm run typecheck && npm test

# Run the full Playwright browser E2E suite against FakeRobinhoodMcpServer
npm run test:e2e
```

Contributions, bug reports, and pull requests are welcome! Open an [issue](https://github.com/donoage/better-robinhood/issues) for feature ideas or attach **Copy Redacted Diagnostics** from the TopBar Tools menu when reporting a bug.

---

## Star History

If Better Robinhood saves you a tick on your fills or makes your desk cleaner, consider dropping a star to support development and track releases!

<p align="center">
  <a href="https://www.star-history.com/#donoage/better-robinhood&Date">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=donoage/better-robinhood&type=Date&theme=dark" />
      <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=donoage/better-robinhood&type=Date" />
      <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=donoage/better-robinhood&type=Date" width="100%" />
    </picture>
  </a>
</p>

---

## License

Released under the [MIT License](LICENSE).

<div align="center">
  <sub>Built for traders who want local-first speed, transparent execution, and auditable code.</sub>
</div>
