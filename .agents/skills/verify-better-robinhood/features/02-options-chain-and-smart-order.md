# Feature 02 — Options Chain, Desk/ToS Grid & SMART Order Execution

## How to reach it
- UI: `Desk` (`Alt+1`) shows the straddle option chain + `QuickTicket` / `TradeLadder` + `SpreadBuilderModal`; `ToS Grid` (`Alt+2`) shows `1`, `2`, `4`, or `6` paired `[Chart | Active Trader]` pods with 81-rung option DOM ladders and equity `L2 Book`; `Charts Workspace` (`Alt+3`) shows the dedicated multi-chart view with `ChartBottomDock` (`HoldConfirmButton`).
- API: `POST /api/v1/chain/select`, `POST /api/v1/quotes/focus`, `POST /api/v1/orders/preview`, `POST /api/v1/orders`, `POST /api/v1/orders/multi-leg`.

## How to drive it
1. Call `POST /api/v1/chain/select` with `{ "symbol": "SPY", "strikeRadius": 12 }` and pick an ATM call contract (`optionId`, `strikeSubCents`, `expirationDate`).
2. Call `POST /api/v1/quotes/focus` with `{ "optionIds": [optionId] }`.
3. Preview a 1-contract `BTO` order with `POST /api/v1/orders/preview` (`intent.orderType: "smart_chase"`), verify `evaluation.allowed === true` once `policy.mode === "LIVE"`.
4. Submit via `POST /api/v1/orders` with a fresh UUIDv4 `refId` and confirm `201` + persisted SQLite `orders` and `audit_events` rows.
5. For UI changes, run `npm run test:e2e` to exercise `Desk`, `ToS Grid` (`1/2/4/6` pods), `Charts Workspace` (`Alt+3`), Dark/Paper themes, and responsive viewports (`1440×900`, `1280×800`, `900×800`).
6. For multi-leg spreads (`SpreadBuilderModal` → `POST /api/v1/orders/multi-leg`), verify pre-submit stale quote refresh + quote guards via `npx vitest run packages/server/src/api/routes/multiLegOrder.test.ts`.

## Result that proves it works
- `chain/select` returns `{ ok: true, activeChain }` with non-empty `activeChain.strikes` containing bid/ask/mark/greeks.
- `orders` returns `201` with `order.refId === refId` and transitions to `ACCEPTED_WORKING` or `FILLED`.
- Re-submitting the identical `refId` + payload returns `200` (`idempotentReplay: true`) without duplicating the order row in SQLite.

## Known gotchas
- Always build `@better-robinhood/shared` before typechecking `@better-robinhood/web` after contract edits.
- Never place `@container` on `w-auto shrink-0` flex items in `packages/web`.
- `TosActiveTraderCell` gates high-risk actions with `HoldConfirmButton` (`220ms`, `requireHoldEvenWhenOneClick`) and enforces the equity capability gate; `ChartBottomDock` in `Charts Workspace` (`Alt+3`) likewise uses `HoldConfirmButton`.
- Charts and clocks display 12-hour AM/PM US Eastern Time, and overnight marks render with `GTH 1.5s` labels.
