# Feature 01 — Live Holdings, Account Switch & Instant Exit / Cancel All

## How to reach it
- UI: Open `$BASE_URL` in Chromium; the center Holdings & Orders pane (below the Hero Chart in `packages/web/src/App.tsx:3474,3681,3743`) displays the active Agentic account (`RH-AG-4821`) with 4 seeded option positions and working orders.
- API: `GET /api/v1/snapshot`, `PATCH /api/v1/policy`, `POST /api/v1/account/select`, `POST /api/v1/orders/flatten`, `POST /api/v1/orders/cancel-all`.

## How to drive it
1. Capture `$EVIDENCE_DIR/holdings-before.json` from `GET /api/v1/snapshot`.
2. Switch `policy.mode` from `READ_ONLY` to `LIVE` via `PATCH /api/v1/policy` (`{ "mode": "LIVE" }`) with valid session cookie + `X-CSRF-Token`.
3. Flatten one seeded long position via `POST /api/v1/orders/flatten` (e.g., `SPY 600C`) and capture `$EVIDENCE_DIR/holdings-action.json`.
4. Capture `$EVIDENCE_DIR/holdings-after.json` and query `$RH_DB_PATH` (`orders` + `audit_events`) into `$EVIDENCE_DIR/holdings-sqlite.json`.
5. Optionally switch to Read-Only Primary (`RH-PR-9104`) via `POST /api/v1/account/select` and verify `POST /api/v1/orders/flatten` is rejected with HTTP `422` (`ACCOUNT_READ_ONLY`) (and `POST /api/v1/orders` / `POST /api/v1/equity-orders` with HTTP `422` `GUARD_REJECTED`, check `AGENTIC_TRADING_DISABLED`).

## Result that proves it works
- `POST /api/v1/orders/flatten` returns HTTP `200` with `ok: true` and `qtyClosed > 0`.
- `holdings-after.json` shows the flattened contract removed (or reduced) from `optionPositions`.
- `holdings-sqlite.json` contains both the persisted `orders` row (`FILLED`) and matching `ORDER_FILLED` row in `audit_events`.

## Known gotchas
- Default `policy.mode` is `READ_ONLY`; mutating orders fail with `422` (`READ_ONLY_MODE`) until `LIVE` is explicitly enabled.
- High-risk UI exit controls (`Snap BID/ASK`, short `Flat`) require press-and-hold (`220ms`); `Flatten All` requires a `300ms` hold that opens `FlattenAllModal` to review and confirm closing all tradable options and stocks.
- Frontend option-flatten and execution-boundary guards live in `packages/web/src/lib/executionGuards.ts` (`getOptionFlattenGuard`, `getExecutionBoundaryBlock`, covered by `packages/web/src/lib/executionGuards.test.ts`); MCP position/order payload normalization lives in `packages/server/src/mcp/mcpNormalizers.ts` (`packages/server/src/mcp/mcpNormalizers.test.ts`).
