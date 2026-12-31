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
  <a href="https://github.com/donoage/better-robinhood/discussions">
    <img src="https://img.shields.io/github/discussions/donoage/better-robinhood?style=flat-square&color=8B5CF6&label=Discussions" alt="GitHub Discussions" />
  </a>
  <a href="LICENSE">
    <img src="https://img.shields.io/github/license/donoage/better-robinhood?style=flat-square&color=3B82F6" alt="MIT License" />
  </a>
</p>

<p>
  <img src="https://img.shields.io/badge/Platform-macOS%20(ARM64%20%2F%20x64)%20%7C%20Windows%20(x64)%20%7C%20Linux%20(x64)-181A1E?style=flat-square" alt="Platforms" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node 22+" />
  <img src="https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB" alt="React 19" />
  <img src="https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron" />
</p>

<p>
  <a href="https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-mac-Apple-Silicon.dmg">
    <img src="https://img.shields.io/badge/Download_for_Mac-Apple_Silicon_(M1--M4)-10B981?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Mac (Apple Silicon M1-M4)" />
  </a>
  &nbsp;
  <a href="https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-mac-Intel.dmg">
    <img src="https://img.shields.io/badge/Download_for_Mac-Intel-1E293B?style=for-the-badge&logo=apple&logoColor=white" alt="Download for Mac (Intel)" />
  </a>
  &nbsp;
  <a href="https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-Windows.exe">
    <img src="https://img.shields.io/badge/Download_for_Windows-64--bit_PC-2563EB?style=for-the-badge&logo=windows&logoColor=white" alt="Download for Windows (64-bit)" />
  </a>
</p>

<p><sub><strong>No coding or terminal required.</strong> Click your computer above to download, then follow the <a href="#download--install-no-terminal-required">30-second Mac / Windows install guide</a>.</sub></p>

<p>
  <a href="#download--install-no-terminal-required"><strong>Download &amp; Install</strong></a> &nbsp;·&nbsp;
  <a href="#247-self-hosting-one-click-deploy"><strong>24/7 Self-Hosting</strong></a> &nbsp;·&nbsp;
  <a href="#interface-showcase"><strong>Live Demo &amp; Screenshots</strong></a> &nbsp;·&nbsp;
  <a href="#key-features"><strong>Features</strong></a> &nbsp;·&nbsp;
  <a href="#keyboard-shortcuts"><strong>Shortcuts</strong></a> &nbsp;·&nbsp;
  <a href="#architecture"><strong>Architecture</strong></a> &nbsp;·&nbsp;
  <a href="#faq"><strong>FAQ</strong></a> &nbsp;·&nbsp;
  <a href="#roadmap"><strong>Roadmap</strong></a> &nbsp;·&nbsp;
  <a href="#companion-trading-tools"><strong>Companion Tools</strong></a> &nbsp;·&nbsp;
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
| **On-Chart Stops, Limits & OCO Drag-to-Modify** | No | Rarely | **Built-in (Desk & ToS Grid)** |
| **161-Rung Active Trader DOM & 40-Level L2 Book** | No | Rarely | **Built-in** |
| **Multi-Pod Flexible Grid (`2×1` / `2×2` / `2×3`)** | No | No | **Built-in (`Alt+2`)** |
| **Midpoint-Seeking SMART Order Chase** | Manual | Varies | **Adaptive wire-aware dwell** |
| **Price Triggers, Trailing Stops & OCO Brackets** | Basic | Cloud-hosted | **Local BFF + atomic SQLite lock** |
| **Broker OAuth Token Custody** | Robinhood | Third-party servers | **Strictly your OS Keychain** |
| **Rate-Limit & IP Isolation** | Your IP | Shared datacenter IPs | **Your own residential IP** |
| **Deterministic Offline Simulation Mode** | No | No | **Built-in (`npm run dev:sim`)** |
| **Open Source & Auditable** | Closed | Closed | **MIT Licensed** |

---

## Interface Showcase

### Interactive Walkthrough (Simulation Mode)

Live capture of strike navigation, 1-Click Roll staging, `Alt+2` ToS Flexible Grid, `Cmd/Ctrl+K` Command Palette, `Shift+P` Privacy Mode, and Warm Paper Light Theme switching — running 100% locally in Simulation Mode:

<p align="center">
  <img src="docs/assets/demo.gif" alt="Better Robinhood Live Walkthrough Demo" width="100%" />
</p>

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
    <td width="50%" valign="top">
      <img src="docs/assets/screenshot-roll-modal.png" alt="1-Click Roll Position Modal" width="100%" />
      <p align="center"><strong>1-Click Roll Position</strong><br /><sub>Pick target expiration &amp; strike with live net roll credit/debit mid estimates, then close &amp; stage the next leg sequentially.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshot-tp-sl.png" alt="OCO Bracket, Trailing Stop & Single Price Triggers" width="100%" />
      <p align="center"><strong>OCO Brackets &amp; Trailing Stops</strong><br /><sub>Arm Take-Profit / Stop-Loss brackets, trailing stops, partial exit sizing (<code>50%</code> / <code>100%</code>), anti-wick confirmation, and SMART/MKT/Flatten exit styles.</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshot-command-palette.png" alt="Command Palette (Cmd/Ctrl+K)" width="100%" />
      <p align="center"><strong>Command Palette (<code>Cmd/Ctrl+K</code>)</strong><br /><sub>Jump across tickers, switch Desk / ToS Grid workspaces, open the Setup Guide, toggle Privacy Mode, or open the Execution Audit Ledger without touching the mouse.</sub></p>
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshot-audit-drawer.png" alt="Execution Audit Ledger & CSV Export" width="100%" />
      <p align="center"><strong>Execution Audit Ledger &amp; CSV Export</strong><br /><sub>Inspect every local order event, risk-policy change, fill, cancel, and reject stored in SQLite WAL — with one-click CSV export.</sub></p>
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

### Workspaces, On-Chart Trading & Ladders
- **On-Chart Stops, Limits & OCO Brackets (Desk & ToS Grid):** Hover the right price axis (`+`), right-click, `Shift+Click`, or click `+ Order` on any underlying or option contract chart to place resting Limits, Stops, Stop-Limits, and OCO Brackets with live projected P&L and shaded Risk/Reward bands. Drag working limit and trigger pills vertically to move/walk them, or cancel in 1 click.
- **Desk (`Alt+1`), ToS Flexible Grid (`Alt+2`) & Charts (`Alt+3`):** Switch instantaneously between a 3-column workstation, a `1`/`2`/`4`/`6`-pod paired `[Chart | Active Trader]` grid, and a full-screen charting workspace.
- **Active Trader DOM & L2 Book:** Centered `±80` tick (`161`-rung) Active Trader DOM ladder in Grid pods, `201`-rung expandable Desk ladder, and `40`-level equity L2 book.
- **Payoff Curve, Greeks & Holdings Exit Bar:** Interactive payoff curve/heat view, live portfolio Net Delta & Theta/Day footer, and inline `TP/SL`, partial scale-out, `Flatten`, and **1-Click Roll** modal on every open option position.

### Automation & Risk Guardrails
- **Price Triggers, Trailing Stops & OCO Brackets:** Evaluated inside the Fastify BFF (never throttled by browser tabs) with atomic SQLite single-fire locks. Plain equity `limit`/`stop`/`stop_limit` and option `limit` `GTC` orders rest natively at Robinhood; for 24/7 always-on triggers and OCO brackets while your laptop is closed, deploy your own private container via [24/7 Self-Hosting](#247-self-hosting-one-click-deploy).
- **Defense-in-Depth Safety:** Always launches in `READ-ONLY` mode; disarms safety & Direct Fire on account switches; blocks walking equity stop/stop-limit orders (`ORDER_NOT_WALKABLE`); and enforces explicit press-and-hold confirmations on high-risk actions (`STO`, opening `MKT`, Snap BID/ASK, short `Flat`, `Flatten All`), contract collars, and single-owner cancel epochs (`Shift+X` Cancel All).
- **Encrypted Credential Storage:** Robinhood OAuth tokens stay strictly on your own machine via Electron `safeStorage` / OS Keychain, or AES-256-GCM encrypted (`0600`) on your own self-hosted `/data` volume.
- **Desktop Fill Alerts & Audit CSV Export:** Native OS notifications on fills/rejections, one-click **Audit Trail CSV** export, and zero-PII **Copy Redacted Diagnostics**.

---

## Download & Install (No Terminal Required)

You do **not** need Node.js, Git, or any command-line tools. Pick the one-click download for your computer below — macOS builds are **Apple Developer signed & notarized** with automatic in-app updates, and Windows builds auto-update via GitHub Releases.

### Step 1 — Download the Right Installer

| Your Computer | Which One Is Mine? | Direct 1-Click Download |
| :--- | :--- | :--- |
| **Mac (Apple Silicon)** | Most Macs bought in **late 2020 or newer** (M1, M2, M3, M4 chip) | [**Download for Mac (Apple Silicon)**](https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-mac-Apple-Silicon.dmg) |
| **Mac (Intel)** | Older Macs with an **Intel** processor | [**Download for Mac (Intel)**](https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-mac-Intel.dmg) |
| **Windows PC** | Any standard **Windows 10 / 11 (64-bit)** computer | [**Download for Windows (.exe)**](https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-Windows.exe) |
| **Linux (x64)** | Ubuntu, Debian, Fedora, Arch, etc. | [**Download AppImage (x64)**](https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-Linux-x64.AppImage) · [**Download .deb (x64)**](https://github.com/donoage/better-robinhood/releases/latest/download/Better-Robinhood-Linux-x64.deb) |

> [!TIP]
> **Not sure which Mac you have?** Click the **Apple menu ()** in the top-left corner of your screen → **About This Mac**.
> - If **Chip** says **Apple M1 / M2 / M3 / M4** → download **Mac (Apple Silicon)**.
> - If **Processor** says **Intel** → download **Mac (Intel)**.

---

### Step 2 — Install & Open (Zero Terminal Commands)

#### On Mac (macOS — Apple Signed & Notarized)
1. Double-click the downloaded `.dmg` file (`Better-Robinhood-mac-Apple-Silicon.dmg` or `Better-Robinhood-mac-Intel.dmg`).
2. Drag **Better Robinhood** into your **Applications** folder.
3. Open **Applications** and double-click **Better Robinhood** — it's signed with an Apple Developer ID certificate and notarized by Apple, so it opens cleanly with zero Gatekeeper workarounds and updates automatically!

#### On Windows (Windows 10 / 11)
1. Double-click the downloaded **`Better-Robinhood-Windows.exe`** file.
2. When release builds are signed with Windows Authenticode (`WIN_CSC_LINK`), Windows SmartScreen validates the publisher automatically. For unsigned local/preview builds, click **More info** → **Run anyway**.
3. The one-click installer finishes automatically and adds **Better Robinhood** to your Desktop and Start Menu.

#### On Linux (`.AppImage` & `.deb`)
- **AppImage (any distro, x64):**
  ```bash
  chmod +x Better-Robinhood-Linux-x64.AppImage
  ./Better-Robinhood-Linux-x64.AppImage
  ```
- **Debian / Ubuntu (`.deb`):**
  ```bash
  sudo apt install ./Better-Robinhood-Linux-x64.deb
  ```

<details>
<summary><strong>All Release Files &amp; Optional SHA-256 Checksum Verification</strong></summary>

<br />

Browse every release, versioned installer, and `SHA256SUMS.txt` on **[GitHub Releases](https://github.com/donoage/better-robinhood/releases/latest)**.

```bash
# macOS (optional integrity check)
shasum -a 256 Better-Robinhood-mac-Apple-Silicon.dmg

# Windows PowerShell (optional integrity check)
Get-FileHash .\Better-Robinhood-Windows.exe -Algorithm SHA256
```

</details>

### How Automatic Updates Work

Better Robinhood has **no cloud backend** serving the UI or trading engine — both run 100% locally on your computer, so updates are delivered through versioned **GitHub Releases** rather than pushed from a remote server.

- **Automatic background download:** Whenever you open the desktop app (and roughly every hour while it stays open), it checks GitHub Releases for a newer version and downloads it silently in the background. You can also click **Check for Updates…** anytime from the system tray menu.
- **One-click restart when ready:** Once downloaded, an in-app **Update ready — Restart & Update** banner appears at the top of the window (and a **Restart to Install Update** item appears in the system tray menu). Clicking it cleanly stops the local engine, applies the update, and relaunches the app.
- **Or install on next quit:** If you dismiss the banner (for example while armed local price triggers are active), the update installs automatically the next time you **fully quit** the app (**`Cmd+Q`** on macOS or **Quit Better Robinhood** in the tray menu — closing the window only minimizes it to the tray so local triggers stay running).
- **Supported auto-update installers:** macOS (`.dmg`, Apple signed & notarized), Windows (`.exe` NSIS), and Linux (`.AppImage` and `.deb`; `.deb` updates prompt for system credentials via `pkexec`/`sudo` when applying, or you can upgrade manually with `sudo apt install`).

---

### Step 3 — Connect Robinhood & Start Trading (2 Minutes)

When Better Robinhood opens, it starts safely in **`READ-ONLY`** mode (so you can click around charts, chains, and ladders without any chance of placing an accidental trade). Click **Tools → Setup Guide** (or press `Cmd/Ctrl+K`) to walk through the live-checked 4-step checklist:

1. **Connect Robinhood:** Click **Connect Robinhood** in the app. Your browser opens Robinhood's official login page and connects straight back to your computer (`127.0.0.1`) — your password and tokens never touch any third-party server.
2. **Select & Fund Your Agentic Account:** Robinhood only allows MCP desktop apps to place and cancel orders on your dedicated **Agentic Brokerage** account. *(Your Primary account still connects in view-only mode. If you haven't enabled Agentic yet, turn it on and fund it in the Robinhood mobile app, then click **Switch to Agentic Account** inside Better Robinhood.)*
3. **Turn Off Per-Order Trade Approvals:** On your phone, open the **Robinhood app → Settings → Agentic Settings** and toggle **Trade Approvals** to **OFF**. This lets SMART chase and stop-loss/take-profit brackets execute immediately instead of waiting for manual phone approvals.
4. **Unlock `LIVE` Mode When Ready:** Click **`READ-ONLY`** in the top-left bar and switch to **`LIVE`**. Better Robinhood still defaults to **`SAFE` (2-step confirmation)** — you can optionally switch to **`ARMED · Hold 160ms`** or **`ARMED · 1-Click`** once you're comfortable.

> [!NOTE]
> **Want to practice without a Robinhood account?** Developers can run the built-in offline Simulation Mode (`npm run dev:sim`) — see [For Developers: Build & Run From Source](#for-developers-build--run-from-source) below.

---

## Keyboard Shortcuts

Every critical action in Better Robinhood is reachable from the keyboard (suppressed inside modals except `Esc`, and inside text inputs except `Esc`, `Cmd/Ctrl+K`, and `Cmd/Ctrl+Enter` in Quick Ticket):

| Shortcut | Action |
| :--- | :--- |
| `Cmd/Ctrl + K` | Open Command Palette (jump tickers, workspaces, tools) |
| `Alt + 1` / `Alt + 2` / `Alt + 3` | Switch between **Desk**, **ToS Flexible Grid**, and **Charts** |
| `E` | Toggle Order Blade between **Options** and **Shares** |
| `Right-Click` / `Shift+Click` on Chart | Place Stop, Limit, Stop-Limit, or OCO Bracket at that exact price |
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

Better Robinhood runs **100% locally** on your computer — there is no backend server, cloud proxy, or third-party credential custody.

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

  BFF <-->|"Direct Residential IP<br/>User OAuth Token"| RH
```

### Monorepo Workspaces

| Package | Scope | Role |
| :--- | :--- | :--- |
| [`packages/shared`](packages/shared) | `@better-robinhood/shared` | Zod contracts, WebSocket schemas, sub-cent money math, tick rounding, and US market-hours logic. |
| [`packages/server`](packages/server) | `@better-robinhood/server` | Loopback Fastify BFF, OAuth 2.1 + MCP client, 3-lane `RateGovernor`, `ExecutionEngine`, `TriggerEngine`, and `node:sqlite` WAL ledger. |
| [`packages/web`](packages/web) | `@better-robinhood/web` | React 19 + Vite + Tailwind v4 workstation UI (Dark Matte Charcoal & Warm Paper themes). |
| [`packages/desktop`](packages/desktop) | `@better-robinhood/desktop` | Cross-platform Electron shell (`.dmg`, `.exe`, `.AppImage`, `.deb`), OS `safeStorage`, tray persistence, GitHub Releases auto-updater, and strict external-URL allowlisting. |
| [`packages/fake-robinhood-mcp`](packages/fake-robinhood-mcp) | `@better-robinhood/fake-mcp` | Deterministic in-process mock Robinhood MCP server powering Simulation Mode, integration tests, and Playwright E2E. |

Deep-dive technical references:
- **[System & Trust Boundary Architecture](docs/architecture.md)**
- **[Execution Engine, SMART Chase & Low-Latency Architecture](docs/execution-architecture.md)**

---

## Security & Trust Model

- **Zero third-party broker custody:** OAuth tokens are negotiated directly between your computer (or your own self-hosted container) and Robinhood MCP, stored encrypted via Electron `safeStorage` / OS Keychain or AES-256-GCM (`0600`) on your `/data` volume.
- **Fail-closed binding & session auth:** Binds strictly to `127.0.0.1` by default with one-time `#code=...` bootstrap handshakes, `Host`/`Origin`/`Sec-Fetch-Site` enforcement, and `X-CSRF-Token` validation. Non-loopback container binds refuse to start unless `RH_ACCESS_TOKEN` is configured.
- **Defense-in-depth execution guardrails:** Launches in `READ-ONLY` mode by default, disarms safety/Direct Fire on account switch, blocks walking equity stops into plain limits, and enforces explicit hold confirmations on high-risk actions (`STO`, opening `MKT`, Snap BID/ASK, short `Flat`, `Flatten All`).

Read the full policy and vulnerability reporting process in **[SECURITY.md](SECURITY.md)**.

---

## FAQ

<details>
<summary><strong>Why does my Primary Robinhood account show as Read-Only?</strong></summary>

<br />

Robinhood's official MCP trading endpoint (`https://agent.robinhood.com/mcp/trading`) only authorizes placing and cancelling orders on your dedicated **Agentic Brokerage** account (`agenticAllowed: true`). Your Primary account connects safely for read-only viewing. Open **Tools → Setup Guide** inside Better Robinhood for a 1-click Agentic account switcher.

</details>

<details>
<summary><strong>Does Better Robinhood ever see my Robinhood password, OAuth tokens, or positions?</strong></summary>

<br />

**No.** Authentication uses official Robinhood OAuth 2.1 + PKCE directly between your computer (`127.0.0.1`) and Robinhood's servers. Tokens are stored strictly on your machine via OS Keychain / Windows Credential Manager (`safeStorage`), and your broker credentials, account numbers, positions, and orders never leave your device.

</details>

<details>
<summary><strong>How does SMART Midpoint Chase avoid getting bad fills?</strong></summary>

<br />

Instead of immediately crossing the spread with a market order, SMART Chase posts a limit order inside the NBBO spread, uses wire-aware dwell (`computeAdaptiveSmartDwellMs`) so your order rests on the book during network flight, verifies tight 1-tick spreads in `110ms`, and only steps toward touch within your configured risk/collar guardrails. See [docs/execution-architecture.md](docs/execution-architecture.md) for the full state machine.

</details>

<details>
<summary><strong>Will local Price Triggers / OCO Brackets fire if I close my laptop?</strong></summary>

<br />

**Not on a sleeping laptop — unless you self-host the BFF 24/7.** Plain broker-native `GTC` orders (equity `limit`, `stop`, `stop_limit`, and option `limit`) already live on Robinhood's servers and survive shutdown. Local Price Triggers, OCO Brackets, and Trailing Stops run inside your BFF process; if you want them active 24/7 when your computer is off, spin up your own private container in 2 minutes using the **[24/7 Self-Hosting (One-Click Deploy)](#247-self-hosting-one-click-deploy)** guide below (Render, Fly.io, Railway, DigitalOcean, or Docker + Tailscale).

</details>

<details>
<summary><strong>Can I test everything without connecting a real Robinhood account?</strong></summary>

<br />

Yes — run `npm run dev:sim` and open `http://127.0.0.1:41974`. Simulation Mode uses the in-process `FakeRobinhoodMcpServer` with seeded options positions, live ticking chains, and zero real broker requests.

</details>

---

## 24/7 Self-Hosting (One-Click Deploy)

Want your **Price Triggers, OCO Brackets, and Trailing Stops** to keep watching the market and firing even when your laptop is closed — without ever trusting a third-party cloud bot? Spin up your own private always-on Better Robinhood container in ~2 minutes:

<p>
  <a href="https://render.com/deploy?repo=https://github.com/donoage/better-robinhood">
    <img src="https://render.com/images/deploy-to-render-button.svg" alt="Deploy to Render" height="36" />
  </a>
  &nbsp;
  <a href="https://fly.io/deploy?source=https://github.com/donoage/better-robinhood">
    <img src="https://img.shields.io/badge/Deploy_to_Fly.io-7B3BE2?style=for-the-badge&logo=flydotio&logoColor=white" alt="Deploy to Fly.io" height="36" />
  </a>
  &nbsp;
  <a href="https://cloud.digitalocean.com/apps/new?repo=https://github.com/donoage/better-robinhood/tree/main">
    <img src="https://www.deploytodo.com/do-btn-blue.svg" alt="Deploy to DigitalOcean" height="36" />
  </a>
</p>

- **Render (`render.yaml`)** — Easiest 1-click setup (~$7/mo): auto-provisions an always-on Docker container, mounts a 1 GB persistent disk at `/data`, and auto-generates your `RH_ACCESS_TOKEN`.
- **Fly.io (`fly.toml`)** — Cheapest always-on VM (~$3–5/mo): 512 MB VM with `auto_stop_machines = "off"` and a 1 GB persistent `/data` volume.
- **Railway (`deploy/railway.toml`)** — Import this repo, attach a Volume at `/data`, and set `RH_ACCESS_TOKEN`.
- **Docker Compose + Tailscale (`deploy/docker-compose.yml` + `deploy/docker-compose.tailscale.yml`)** — Free on your own Mac Mini, Raspberry Pi, NAS, Coolify, or VPS with zero public ports exposed (`docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.tailscale.yml up -d --build`).

> **Self-hosted usage notes:** Access your deployed instance directly in your browser (the Electron desktop app does not connect to a remote VPS backend), and run **only 1 instance at a time** — do not run the local desktop app and a remote server simultaneously against the same Robinhood OAuth refresh token.

See the full 3-step setup and OAuth hookup walkthrough in **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)**.

---

## Roadmap

- [x] Local-first Electron desktop shell for macOS (Apple Silicon & Intel) and Windows (x64) with GitHub Releases auto-updater
- [x] Desk (`Alt+1`) & ToS Flexible Grid (`Alt+2`) with 161-rung Active Trader DOM & 40-level L2 Book
- [x] SMART Midpoint Chase, 3-lane `RateGovernor`, and `ORDER_STATE_DELTA` WebSocket frames
- [x] Local Price Triggers, Trailing Stops, OCO Brackets, 1-Click Roll, Privacy Mode (`Shift+P`), OS `safeStorage`, Desktop Fill Alerts & Audit CSV export
- [x] Apple Developer ID code signing & notarization for macOS (Apple Silicon & Intel) with automatic in-app updates
- [x] Full **Shares (Equities)** trading support (Desk ticket, ToS Grid Stock DOM, fractional shares & `$` notional, Extended/24H sessions, covered-call collateral protection & Flatten All confirmation modal)
- [x] Windows Authenticode code-signing in release CI
- [x] Native multi-leg spread order builder & combo payoff analytics
- [x] Linux desktop packaging (`.AppImage` / `.deb`)
- [x] Customizable hotkey remapping & exportable workspace layout presets
- [x] Interactive **On-Chart Stops, Limits, Drag-to-Modify & OCO Brackets** in Desk View (underlying + contract charts) & ToS Grid
- [x] Optional **24/7 One-Click Self-Hosting** kit (Docker, Render, Fly.io, Railway, DigitalOcean, and Tailscale)

Have an idea or want to vote on priorities? Join **[GitHub Discussions](https://github.com/donoage/better-robinhood/discussions)** or see **[CHANGELOG.md](CHANGELOG.md)** for full release history.

---

## For Developers: Build & Run From Source

Prerequisites: **Node.js 22+** and **npm**.

```bash
git clone https://github.com/donoage/better-robinhood.git
cd better-robinhood
npm install
npm run build
```

### Offline Simulation Mode (30 Seconds — No Robinhood Account Needed)

```bash
npm run dev:sim
```

Open **`http://127.0.0.1:41974`**. Runs against the deterministic in-process `FakeRobinhoodMcpServer` with seeded options positions, live ticking chains, and zero external broker requests.

### Live Local Mode, Desktop Dev & Packaging

```bash
# Live Local Mode (open the one-time URL saved to ~/.better-robinhood/launch-url.txt, chmod 0600)
npm start

# Run Electron desktop shell locally
npm run dev:desktop

# Package installers locally
npm run package:mac -w @better-robinhood/desktop   # macOS (.dmg + .zip for host Mac architecture)
npm run package:win -w @better-robinhood/desktop   # Windows (.exe NSIS installer for x64)
npm run package:linux -w @better-robinhood/desktop # Linux (.AppImage + .deb for x64)
```

> [!NOTE]
> **Windows Authenticode CI Secrets:** To enable signed Windows builds in `.github/workflows/release-desktop.yml`, configure repository secrets `WIN_CSC_LINK` (base64 `.pfx`/`.p12` certificate), `WIN_CSC_KEY_PASSWORD`, and optional `WIN_RFC3161_TIME_STAMP_SERVER` / `WIN_PUBLISHER_NAME`. When `WIN_CSC_LINK` is omitted, release CI falls back cleanly to unsigned builds.

### Verification & Tests

```bash
# Build all workspaces, typecheck, and run deterministic Vitest unit + integration tests
npm run build && npm run typecheck && npm test

# Run the full Playwright browser E2E suite against FakeRobinhoodMcpServer
npm run test:e2e
```

Contributions, bug reports, and pull requests are welcome! Please read **[CONTRIBUTING.md](CONTRIBUTING.md)** and our **[Code of Conduct](CODE_OF_CONDUCT.md)**. Open a [bug report](https://github.com/donoage/better-robinhood/issues/new?template=bug_report.yml) with **Tools → Copy Redacted Diagnostics** attached, or join [GitHub Discussions](https://github.com/donoage/better-robinhood/discussions) for setup help and feature ideas.

---

## Companion Trading Tools

Better Robinhood handles local-first execution. Pair it with our companion market intelligence tools built for active traders:

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="https://bigearnings.ai/?utm_source=better-robinhood&amp;utm_medium=readme">
        <img src="docs/assets/companion-bigearnings.png" alt="BigEarnings — Live earnings transcripts, Growth Trajectory Score, EPS surprises, and post-earnings drift" width="100%" />
      </a>
      <h4><a href="https://bigearnings.ai/?utm_source=better-robinhood&amp;utm_medium=readme">BigEarnings</a> &nbsp;<sub><code>bigearnings.ai</code></sub></h4>
      <p><strong>Live earnings transcripts, EPS surprises &amp; analyst estimates.</strong></p>
      <p>Track earnings catalysts, real-time call transcripts, guidance, dark pool signals, and institutional ownership shifts in one dashboard before sizing your options trades.</p>
      <p><a href="https://bigearnings.ai/?utm_source=better-robinhood&amp;utm_medium=readme"><strong>Explore BigEarnings &rarr;</strong></a></p>
    </td>
    <td width="50%" valign="top">
      <a href="https://bigtape.app/?utm_source=better-robinhood&amp;utm_medium=readme">
        <img src="docs/assets/companion-bigtape.png" alt="BigTape — Dark pool prints, lit block trades, and ranked institutional levels since 2016" width="100%" />
      </a>
      <h4><a href="https://bigtape.app/?utm_source=better-robinhood&amp;utm_medium=readme">BigTape</a> &nbsp;<sub><code>bigtape.app</code></sub></h4>
      <p><strong>Dark pool prints &amp; institutional block flow, ranked since 2016.</strong></p>
      <p>Spot unusually large lit and dark-pool block trades on one chart — each ranked against that ticker's own history since 2016 — alongside your live Active Trader DOM.</p>
      <p><a href="https://bigtape.app/?utm_source=better-robinhood&amp;utm_medium=readme"><strong>Explore BigTape &rarr;</strong></a></p>
    </td>
  </tr>
</table>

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
  <sub>Built for traders who want local-first speed, transparent execution, and auditable code.</sub><br />
  <sub>Companion tools: <a href="https://bigearnings.ai/?utm_source=better-robinhood&amp;utm_medium=readme_footer">BigEarnings</a> &middot; <a href="https://bigtape.app/?utm_source=better-robinhood&amp;utm_medium=readme_footer">BigTape</a></sub>
</div>
