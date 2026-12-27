# Better Robinhood — Local-First Desktop Architecture

This document explains the system boundaries and runtime lifecycle of the local desktop trading workstation (`packages/desktop` + `packages/server` + `packages/web` + `packages/shared`).

For the low-latency SMART execution pipeline, rate governor lanes, and WebSocket delta design, see [execution-architecture.md](execution-architecture.md).

---

## Security & Trust Boundary

Better Robinhood runs **100% locally** on the user's computer with zero cloud backend or third-party token custody:

| Layer | Where It Runs | Responsibilities |
| --- | --- | --- |
| **Desktop Shell** (`packages/desktop`) | User's macOS, Windows, or Linux machine | Spawns the local BFF (`ELECTRON_RUN_AS_NODE=1`), seals the `safeStorage` master key in OS Keychain / Credential Manager, delivers the master key to the BFF over private `stdin` (never env vars), enforces strict renderer isolation (`sandbox: true`, `contextIsolation: true`), restricts `shell.openExternal` to HTTPS Robinhood, GitHub, and official companion tool (`bigearnings.ai`, `bigtape.app`) URLs, and runs jittered GitHub Releases auto-update checks. |
| **Local Fastify BFF** (`packages/server`) | `127.0.0.1` loopback | Negotiates Robinhood OAuth 2.1 + PKCE directly with `https://agent.robinhood.com/mcp/trading`, enforces `Host`/`Origin`/`Sec-Fetch-Site` + `SameSite=Strict` cookies + `X-CSRF-Token`, runs the 3-lane `RateGovernor`, `ExecutionEngine`, `EquityExecutionEngine`, `TriggerEngine`, and persists local audit/orders/triggers in `node:sqlite` WAL (`0600`). |
| **Workstation SPA** (`packages/web`) | Sandboxed Electron renderer / local browser | React 19 UI consuming loopback HTTP + `ORDER_STATE_DELTA`/`QUOTE_DELTA` WebSocket streams, deterministic local ticker monograms (zero external logo API requests), and privacy redaction (`Shift+P`). |

---

## Desktop Startup & Update Lifecycle

1. **Public GitHub Releases installers:** Signed macOS (`.dmg` / `.zip` for arm64 & x64), Windows (`.exe` NSIS), and Linux (`.AppImage` / `.deb`) builds are published directly to GitHub Releases with `SHA256SUMS.txt` and `electron-updater` manifests (`latest-mac.yml`, `latest.yml`, `latest-linux.yml`).
2. **Local desktop startup:** Electron (`packages/desktop`) spawns `@better-robinhood/server` as a child process using `ELECTRON_RUN_AS_NODE=1`, binds strictly to `127.0.0.1` (`41973`, falling back to an ephemeral loopback port if occupied), passes the OS `safeStorage` master key over private `stdin`, and loads the local SPA via a one-time `#code=...` bootstrap token.
3. **Robinhood MCP connection:** Runs 100% locally between the user's machine (`http://127.0.0.1:<port>/oauth/callback`) and `https://agent.robinhood.com/mcp/trading`.
4. **Auto-updates:** Packaged builds poll GitHub Releases via `electron-updater` on a ±20% jittered schedule (hourly base interval, 5-minute retry on error) and download updates in the background (`autoDownload: true`, `autoInstallOnAppQuit: true`). Once the download and platform verification complete (including native Squirrel.Mac `update-downloaded` confirmation on macOS), the main process notifies the renderer over a main-frame loopback-validated IPC channel (`desktop:update:*`) to show an in-app **Restart & Update** banner and adds a matching **Restart to Install Update** action to the system tray menu. Triggering restart stops the local BFF and releases the single-instance lock before invoking `quitAndInstall` so SQLite/loopback/file handles release cleanly; dismissing the banner defers installation until the next full app quit.
