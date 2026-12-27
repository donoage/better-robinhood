# Feature 06 — Equities (Shares) Trading, Flatten All Modal & Audit Log

## How to reach it
- UI: Switch the Quick Order Ticket to `Shares` (`EquityTicket`), open the `Equities` tab in `HoldingsPanel` (shows seeded `40 SPY`, `120 NVDA`, `35 AAPL` on `RH-AG-4821`), or hold `Flatten All` (`300ms`) to open `FlattenAllModal` listing both tradable options and stocks.
- API: `POST /api/v1/equity-orders/preview`, `POST /api/v1/equity-orders` (or `/submit`), `POST /api/v1/equity-orders/cancel`, `POST /api/v1/equity-orders/walk`, `POST /api/v1/equity-orders/flatten`, `POST /api/v1/equity-orders/unlock`, `GET /api/v1/audit`.

## How to drive it
1. Ensure `policy.mode === "LIVE"` on `RH-AG-4821`.
2. Preview a 1-share `buy` order for `AAPL` via `POST /api/v1/equity-orders/preview` (`intent.orderType: "smart_chase"`, `timeInForce: "gfd"`, `marketHours: "regular_hours"`) and verify `evaluation.allowed === true`.
3. Submit via `POST /api/v1/equity-orders` with a fresh UUIDv4 `refId`, verify HTTP `201`, and re-submit the identical `refId` + payload to verify HTTP `200` (`idempotentReplay: true`).
4. Flatten the seeded `AAPL` equity position via `POST /api/v1/equity-orders/flatten` (`{ "accountNumber": "RH-AG-4821", "symbol": "AAPL" }`) and verify `ok: true` with `order.state === "FILLED"`.
5. Query `GET /api/v1/audit?limit=10` and confirm recent audit events are returned (`200`, non-empty `events`).
6. Run the deterministic equities suites:
   ```bash
   cd "$REPO_ROOT"
   npx vitest run \
     packages/server/src/execution/equityGuardrails.test.ts \
     packages/server/src/execution/equityExecutionEngine.test.ts
   ```

## Result that proves it works
- `equity-orders/preview` returns `200` with `evaluation.allowed === true`.
- `equity-orders` returns `201` on first submit and `200` with `idempotentReplay: true` on identical replay without duplicating SQLite rows.
- `equity-orders/flatten` returns `200` with `ok: true`, fills the closing sell order, and disarms any protective equity triggers on `eq:<SYMBOL>`.
- `GET /api/v1/audit` returns persisted ledger events matching the executed orders.

## Known gotchas
- `POST /api/v1/orders/cancel-all` cancels both open option orders and open equity orders on the active account.
- Extended-hours / overnight equity trading enforces limit-only and session guardrails covered in `packages/server/src/execution/equityGuardrails.test.ts`.
- `EquityTicket` displays an inline `FROZEN` banner (`data-testid="equity-ticket-frozen-banner"`) when trading is frozen or blocked.
- `handleFlattenEquityPosition` routes through `getExecutionBoundaryBlock` and handles `alreadyFlat` responses cleanly.
- `Flatten All` partitions options via `partitionFlattenAllOptions` to protect against stale overnight RTH quotes and covered-call collateral exposure.
