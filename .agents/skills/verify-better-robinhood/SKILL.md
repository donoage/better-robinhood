---
name: verify-better-robinhood
description: Verify Better Robinhood (local Fastify BFF, node:sqlite WAL ledger, execution guardrails, price triggers, React Desk/ToS Grid UI, Discord entitlement control plane, and Electron desktop shell guards) end-to-end against isolated local RH_SIM_MODE=1 instances with captured evidence and exact-PID cleanup.
---

# Verify `better-robinhood`

Prove changes to `better-robinhood` against the real compiled Fastify BFF (`packages/server/dist/index.js`), real React production bundle (`packages/web/dist/`), real `node:sqlite` ledger, real local `FakeRobinhoodMcpServer` (`RH_SIM_MODE=1`), and the compiled Discord entitlement control plane (`packages/control-plane/dist/index.js`) — **never pointing at live `https://agent.robinhood.com/mcp/trading`, never touching production Discord/R2/Postgres, and never touching `~/.better-robinhood` or OS Keychain credentials.**

Multiple verification runs can execute side by side because each run allocates free ephemeral loopback ports (`RH_PORT`, `CP_PORT`), uses an isolated SQLite data directory (`RH_DATA_DIR`, `RH_DB_PATH`), spawns its own ephemeral `FakeRobinhoodMcpServer` on port `0`, and uses an `InMemoryTokenStore`.

## 1. Launch

### Build the real workspace artifacts
```bash
export REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
npm run build
```
If `npm run build` fails, stop and fix or report the build error before continuing.

### Create an isolated runtime root and a separate evidence directory
Keep runtime state (`RUN_DIR`) and captured evidence (`EVIDENCE_DIR`) separate so cleanup deletes only `RUN_DIR` and never removes evidence.

```bash
export RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/better-rh-verify-run.XXXXXX")"
export EVIDENCE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/better-rh-verify-evidence.XXXXXX")"
export RH_DATA_DIR="$RUN_DIR/data"
export RH_DB_PATH="$RH_DATA_DIR/cockpit-sim.sqlite"
export RH_PORT="$(node -e '
  const net = require("node:net");
  const s = net.createServer();
  s.listen(0, "127.0.0.1", () => {
    console.log(s.address().port);
    s.close();
  });
')"
export BASE_URL="http://127.0.0.1:${RH_PORT}"
echo "RUN_DIR=$RUN_DIR EVIDENCE_DIR=$EVIDENCE_DIR BASE_URL=$BASE_URL"
```

### Start from an empty data directory and wait for usable readiness
Starting with an empty `$RH_DATA_DIR` creates `$RH_DB_PATH` with all SQLite tables (`orders`, `sagas`, `risk_policy`, `audit_events`, `price_triggers`, `watchlist_overrides`, `ui_preferences` in WAL mode) and seeds `FakeRobinhoodMcpServer` with 2 accounts (Agentic `RH-AG-4821` + Read-Only Primary `RH-PR-9104`), 4 option positions (`5x SPY 600C`, `-3x NVDA 140P`, `4x QQQ 520P`, `-2x TSLA 360C`), 3 equity holdings (`40 SPY`, `120 NVDA`, `35 AAPL`), working orders, and 6 option chains (`SPY`, `QQQ`, `NVDA`, `TSLA`, `AAPL`, `IWM`).

```bash
cd "$REPO_ROOT"
RH_SIM_MODE=1 RH_PG_DISABLED=1 RH_HOST=127.0.0.1 RH_PORT="$RH_PORT" \
  RH_DATA_DIR="$RH_DATA_DIR" RH_DB_PATH="$RH_DB_PATH" \
  node packages/server/dist/index.js > "$RUN_DIR/server.log" 2>&1 &
SERVER_PID=$!
echo "$SERVER_PID" > "$RUN_DIR/server.pid"

node --input-type=module -e '
  const baseUrl = process.env.BASE_URL;
  const deadline = Date.now() + 15_000;
  let lastErr = "timeout";
  while (Date.now() < deadline) {
    try {
      const health = await fetch(`${baseUrl}/healthz`);
      if (!health.ok) {
        lastErr = `healthz HTTP ${health.status}`;
      } else {
        const res = await fetch(`${baseUrl}/api/v1/session`, {
          headers: { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" },
        });
        if (res.ok) {
          const body = await res.json();
          const snap = body.snapshot;
          if (
            body.authenticated === true &&
            typeof body.csrfToken === "string" &&
            snap?.isSimServer === true &&
            snap?.transportState === "READY" &&
            Array.isArray(snap?.optionPositions) &&
            snap.optionPositions.length > 0 &&
            snap?.activeChain?.strikes?.length > 0
          ) {
            console.log(JSON.stringify({
              ready: true,
              baseUrl,
              isSimServer: snap.isSimServer,
              transportState: snap.transportState,
              activeAccountNumber: snap.activeAccountNumber,
              optionPositions: snap.optionPositions.length,
              activeChainSymbol: snap.activeChain.symbol,
              strikes: snap.activeChain.strikes.length,
            }, null, 2));
            process.exit(0);
          }
          lastErr = `not usable yet: transport=${snap?.transportState} positions=${snap?.optionPositions?.length}`;
        } else {
          lastErr = `session HTTP ${res.status}`;
        }
      }
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  console.error("Readiness failed:", lastErr);
  process.exit(1);
'
```

## 2. Doctor

Run these read-only checks before driving any feature. Record the JSON output to `$EVIDENCE_DIR/doctor.json`. Never weaken a check to make it pass.

```bash
# 1. Node runtime supports native node:sqlite (>=22.5)
node -e '
  const { DatabaseSync } = require("node:sqlite");
  if (typeof DatabaseSync !== "function") process.exit(1);
  console.log("node:sqlite ok:", process.versions.node);
'

# 2. Exact server PID is alive
PID="$(cat "$RUN_DIR/server.pid")"
kill -0 "$PID"

# 3. Verify simulation-only safety boundary, /healthz, READY transport, session/CSRF, entitlement mode, and SQLite tables
node --input-type=module -e '
  import { DatabaseSync } from "node:sqlite";
  import { writeFileSync } from "node:fs";

  const baseUrl = process.env.BASE_URL;
  const expectedPort = Number(process.env.RH_PORT);
  const healthRes = await fetch(`${baseUrl}/healthz`);
  if (!healthRes.ok) throw new Error(`healthz HTTP ${healthRes.status}`);
  const health = await healthRes.json();
  if (health.ok !== true || health.port !== expectedPort) {
    throw new Error(`Unexpected /healthz payload: ${JSON.stringify(health)}`);
  }

  const res = await fetch(`${baseUrl}/api/v1/session`, {
    headers: { Origin: baseUrl, "Sec-Fetch-Site": "same-origin" },
  });
  if (!res.ok) throw new Error(`session HTTP ${res.status}`);
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  const body = await res.json();
  const snap = body.snapshot;
  if (snap?.isSimServer !== true) {
    throw new Error("SAFETY ABORT: instance is NOT in RH_SIM_MODE=1!");
  }
  if (snap.transportState !== "READY") {
    throw new Error(`Expected READY transport, got ${snap.transportState}`);
  }
  if (!cookie.includes("rh_cockpit_session=") || !body.csrfToken) {
    throw new Error("Missing session cookie or CSRF token");
  }

  const entRes = await fetch(`${baseUrl}/api/v1/entitlement`, {
    headers: { Origin: baseUrl, "Sec-Fetch-Site": "same-origin", Cookie: cookie },
  });
  if (!entRes.ok) throw new Error(`entitlement HTTP ${entRes.status}`);
  const entBody = await entRes.json();

  const db = new DatabaseSync(process.env.RH_DB_PATH, { readOnly: true });
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = '\''table'\''").all().map((r) => r.name);
  db.close();
  for (const req of ["orders", "sagas", "risk_policy", "audit_events", "price_triggers", "watchlist_overrides", "ui_preferences"]) {
    if (!tables.includes(req)) throw new Error(`Missing SQLite table: ${req}`);
  }

  const report = {
    doctor: "PASS",
    nodeVersion: process.versions.node,
    baseUrl,
    isSimServer: true,
    transportState: snap.transportState,
    policyMode: snap.policy.mode,
    entitlementMode: entBody.entitlement?.mode,
    accounts: snap.accounts.length,
    tables,
  };
  writeFileSync(`${process.env.EVIDENCE_DIR}/doctor.json`, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
'
```

## 3. Drive

Pick the check matching the change:
- **All workspaces build, typecheck, and deterministic Vitest suite (server, shared, control-plane, desktop, integration):**
  ```bash
  cd "$REPO_ROOT" && npm run build && npm run typecheck && npm test
  ```
- **Real Chromium Playwright E2E suite (Sim Mode):**
  ```bash
  cd "$REPO_ROOT" && npm run test:e2e
  ```
- **Live local HTTP + Browser driving against `$BASE_URL`:** Follow the specific feature file in `features/` below. Always send `Origin: $BASE_URL`, `Sec-Fetch-Site: same-origin`, `Cookie: <rh_cockpit_session>`, and `X-CSRF-Token: <csrfToken>` on mutating `/api/v1/*` requests (omit `Content-Type: application/json` on bodyless `DELETE` requests so Fastify does not return HTTP `400`).

## 4. Evidence

Store all captured artifacts in `$EVIDENCE_DIR` (never inside `$RUN_DIR`):
- `doctor.json` — read-only doctor output proving `isSimServer: true`, `READY` transport, `/healthz`, entitlement status, and SQLite schema.
- `<feature>-before.json` & `<feature>-after.json` — API snapshots before and after the real action.
- `<feature>-action.json` — exact HTTP status and response payload from the user-triggered route.
- `<feature>-sqlite.json` — side-effect verification read directly from `$RH_DB_PATH` (`orders`, `audit_events`, `price_triggers`).
- `<feature>-1440.png` — Chromium screenshot with zero `console.error`, zero `pageerror`, and zero HTTP `>=400` responses when driving UI changes.

## 5. Cleanup

Tear down **only** exact PIDs started by this run and delete **only** `$RUN_DIR`. Never kill by process name (`pkill`/`killall`), and never remove `$EVIDENCE_DIR`.

```bash
for pidfile in "$RUN_DIR"/*.pid; do
  [ -f "$pidfile" ] || continue
  PID="$(cat "$pidfile")"
  if kill -0 "$PID" 2>/dev/null; then
    kill -TERM "$PID"
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$PID" 2>/dev/null || break
      sleep 0.2
    done
    kill -0 "$PID" 2>/dev/null && kill -KILL "$PID"
  fi
done
rm -rf "$RUN_DIR"

# Confirm evidence survived cleanup intact
ls -la "$EVIDENCE_DIR"
```

## 6. Feature Map

| Feature | File |
| --- | --- |
| Live Holdings, Account Switch & Instant Exit / Cancel All | [01-holdings-and-instant-exit.md](features/01-holdings-and-instant-exit.md) |
| Options Chain, Desk/ToS Grid & SMART Order Execution | [02-options-chain-and-smart-order.md](features/02-options-chain-and-smart-order.md) |
| Underlying & Option-Mark Price Triggers & OCO Brackets | [03-price-triggers-and-oco.md](features/03-price-triggers-and-oco.md) |
| Discord Entitlement Control Plane, R2 Downloads & Exit-Only Mode | [04-discord-entitlement-and-exit-only.md](features/04-discord-entitlement-and-exit-only.md) |
| Security Boundaries, Desktop URL Guards & Cross-Platform Boot | [05-security-and-desktop-guards.md](features/05-security-and-desktop-guards.md) |
| Equities (Shares) Trading, Flatten All Modal & Audit Log | [06-equities-trading-and-flatten-all.md](features/06-equities-trading-and-flatten-all.md) |
