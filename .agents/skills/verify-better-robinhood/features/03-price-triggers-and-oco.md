# Feature 03 — Underlying & Option-Mark Price Triggers & OCO Brackets

## How to reach it
- UI: Open `PriceTriggerPopover` from Holdings or Chart Pick (dismissible via capture-phase `Escape`); armed triggers appear on the Holdings row and on the chart price line.
- API: `POST /api/v1/triggers`, `GET /api/v1/triggers`, `PATCH /api/v1/triggers/:id`, `DELETE /api/v1/triggers/:id`.

## How to drive it
1. Ensure `policy.mode === "LIVE"` and capture `$EVIDENCE_DIR/triggers-before.json` (`GET /api/v1/triggers`).
2. Create an OCO bracket (`stopLossUnderlyingSubCents` + `takeProfitUnderlyingSubCents`) for a seeded long position (e.g., `SPY 600C`) via `POST /api/v1/triggers`.
3. Move one leg with `PATCH /api/v1/triggers/:id` and verify updated `targetUnderlyingSubCents`.
4. Cancel the OCO group via `DELETE /api/v1/triggers/:id?cancelGroup=1`.
5. Read `$RH_DB_PATH` table `price_triggers` into `$EVIDENCE_DIR/triggers-sqlite.json`.

## Result that proves it works
- `POST /api/v1/triggers` returns HTTP `201` with 2 linked triggers sharing a non-null `ocoGroupId` and `status: "ARMED"`.
- `PATCH` updates the target price and persists it in SQLite `price_triggers`.
- `DELETE ...?cancelGroup=1` transitions both OCO siblings to `CANCELLED` in SQLite.

## Known gotchas
- `MAX_ARMED_TRIGGERS_PER_ACCOUNT` is capped at `50`.
- `POST /api/v1/triggers` also supports equity triggers (`assetClass: "equity"` or `optionId: "eq:<SYMBOL>"`).
- Omit `Content-Type: application/json` on bodyless `DELETE /api/v1/triggers/:id?cancelGroup=1` requests (Fastify rejects an empty JSON body with HTTP `400`).
- Trigger single-fire atomicity, Wave 2 crossed-quote guards, and equity entry spread/collar guards are covered deterministically in `packages/server/src/execution/triggerEngine.test.ts`.
