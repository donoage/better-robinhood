# Execution and low-latency architecture

This reference describes how orders move from the browser to the Robinhood MCP server and back to the UI, and how the cockpit minimizes click-to-fill latency without skipping midpoint price improvement.

## End-to-end order lifecycle

1. **Pre-click quote warming:** The browser pins visible contracts with `POST /api/v1/quotes/focus` (`optionIds` up to 8 contracts in ToS Grid mode, or `[selectedOptionId]` in Desk mode). `createApp.ts` refreshes stale pinned contracts on a `500ms` tick (`350ms` RTH staleness threshold, `4500ms` overnight GTH threshold) whenever `RateGovernor` has at least `3.5` total tokens available.
2. **Hover and press-down warming:** Moving over active trading buttons or ladders sends `POST /api/v1/quotes/warm` with `source: 'hover'` (throttled per contract at `500ms` and globally at `150ms`). Pressing down sends `source: 'intent'` on a separate throttle map so a skipped hover warm never blocks an intent warm. The server skips hover warms during an active urgent saga, during `CLOSED` market sessions, or when tokens fall below `3.5`.
3. **Click at `t=0ms`:** `App.tsx` inserts an account-scoped optimistic `SUBMITTING` entry keyed by `refId` into `localOrders` and guards `QuickTicket` against firing a redundant mid-submit `/api/v1/orders/preview`.
4. **Server submit path:** `ExecutionEngine.submitOrder` checks the quote cache (`ensureFreshQuote` returns in `0ms` when warm), runs local guardrails, writes a single WAL `synchronous = NORMAL` transaction in `SqliteLedger`, and sends `place_option_order` on `RequestLane.URGENT_TRADING` (`skipBrokerReview: true`).
5. **Broker ACK (`<2ms` local broadcast):** Immediately after broker ACK (including when SMART chase starts), `ExecutionEngine` updates the server broker order and position caches and calls `onOptimisticStateChanged`. `createApp.ts` broadcasts a compact `ORDER_STATE_DELTA` WebSocket frame (`brokerOrders` and `optionPositions`, ~1–3 KB) without running `buildSnapshot()`, SQLite queries, or full-chain serialization.
6. **Client apply:** `client.ts` validates trusted same-origin frames with `parseWsServerMessageFast`, `useCockpitWebSocket.ts` invokes `App.tsx`'s `onOrderUpdateRefId` callback to clear `optimisticOrdersRef` on `ORDER_UPDATE` and merges `ORDER_STATE_DELTA` via `applyOrderStateDeltaToSnapshot` (`quoteDelta.ts`) with structural sharing, and `TosActiveTraderCell` / `TradeLadder` custom `React.memo` comparators skip unrelated re-renders.
7. **Post-trade & periodic broker reconciliation:** `executeRefreshAfterTradeOnce` and periodic polls explicitly fetch open orders (`stateGroup: 'open'` for options, open equity orders) and merge them deduplicated by `brokerOrderId` with the recent mixed-state page, ensuring older open GTC orders on page 3+ are never dropped and `workingCloseQty` / `availableQty` remain accurate.
8. **On-chart order & stop overlay (`ChartOrderOverlay`):** Shared across Desk View (`MultiChartTile` underlying + side-by-side option contract charts) and ToS Grid (`TosChartTile`, clipped strictly to Pane 0 above RSI/MACD). Supports placing Limits, Stops, Stop-Limits, and OCO Brackets with live R:R preview bands, dragging working limit orders (`walkOrder` / `walkEquityOrder`) and armed triggers (`PATCH /api/v1/triggers/:id`), and 1-click inline cancellation.

## SMART midpoint chase and wire-aware dwell

SMART chase (`packages/server/src/execution/smartChasePricing.ts` and `packages/server/src/execution/executionEngine.ts`) rests orders inside the spread to capture midpoint price improvement before stepping toward touch:

- **Wire-aware dwell (`computeAdaptiveSmartDwellMs`):** Because a limit order already rests on the exchange book during ~0.5×RTT of `place_option_order` and ~1.5×RTT of verify/replace calls, local dwell subtracts a bounded wire-flight credit (`Math.min(Math.max(0, baseMs - minFloorMs), Math.round(rtt * 0.45))`) rather than adding RTT on top. Safe floors (`120ms` open, `100ms` close, `90ms` touch-reprice) preserve exchange resting time.
- **Fast touch-verify (`isTouchRepriceCheck`):** When a tight 1-tick spread already submits at touch, SMART uses a `110ms` base verify poll (`90ms` floor) instead of sleeping `250–320ms`.
- **Path A vs Path B:** When `replace_option_order` is available (Path A), `walkOrder` updates `brokerOrders` and applies incremental position fill deltas atomically. When Robinhood MCP omits `replace_option_order` (Path B), the engine cancels, confirms terminal state, and polls position convergence with adaptive `[60, 100, 150, 200]ms` backoff across 5 attempts (`510ms` budget).
- **Preemption:** `cancelOrder` and `cancelAllOrders` bump a per-contract or global cancel epoch to preempt in-flight SMART chases. `cancelAllOrders` suppresses per-order broadcasts and sends one consolidated `ORDER_STATE_DELTA` after `Promise.allSettled`.

## Rate governor lanes

`packages/server/src/mcp/rateGovernor.ts` paces requests within Robinhood MCP's ~4.0 req/s budget across three lanes:

| Lane | Priority | Purpose |
| --- | --- | --- |
| `URGENT_TRADING` (Lane 0) | Highest | Order submit, cancel, replace, and urgent quote/order checks. Reserves `3` hot burst tokens when total capacity `>= 6`. |
| `INTERACTIVE` (Lane 1) | Medium | Chain switches, order previews, post-trade refresh, and quote warming. Coalesced calls promote to Lane 0 when an urgent request shares the same `coalesceKey`. |
| `BACKGROUND` (Lane 2) | Lowest | Periodic portfolio, position, order, and off-screen watchlist polls. Pauses during urgent sagas and wakes automatically on lease expiry. |

## Persistence and scorecard performance

- **SQLite (`packages/server/src/ledger/sqliteLedger.ts`):** Runs with `PRAGMA journal_mode = WAL` and `PRAGMA synchronous = NORMAL`. `getRiskPolicy()` caches the active `RiskPolicy` in memory and invalidates on `saveRiskPolicy()` or transaction rollback. `computeExecutionScorecard()` queries the indexed `idx_audit_event_type_seq` index on `event_type IN ('ORDER_FILLED', 'ORDER_RECONCILED')`, and `scorecardVersion` increments on `FILLED` order updates and execution state mutations (`onStateMutated`).
- **PostgreSQL (`packages/server/src/storage/pgSettingsStore.ts`):** Stores workspace layout, theme, watchlist, and pod preferences across restarts, falling back to SQLite if Postgres is unreachable.

## Safety invariants

- High-risk ladder and exit controls always require explicit holds even in 1-click mode: `220ms` on `StrikeLadder` Direct Fire `STO` / opening `MKT`, `HoldingsPanel` Snap BID/ASK, and short `Flat` exits; `300ms` on `Flatten All`. `QuickTicket` uses `220ms` on `STO` and opening `MKT` in `ARMED_HOLD` mode, while standard `ARMED_HOLD` buttons use `160ms`.
- **Replace & walk invariants:** `walkEquityOrderInternal` rejects non-limit orders (`stop`, `stop_limit`) with `ORDER_NOT_WALKABLE` (422) so protective stops are never converted into marketable limits. `recoverOrderAfterFailedCancelOrReplace` and startup `REPLACING` reconciliation inspect both open and filled recent orders before finalizing to `CANCELLED`, preventing orphaned fills or double-close flips.
- **Synchronous optimistic deltas & reservations:** Single-leg and multi-leg option fills apply synchronous optimistic position deltas (`applyOptimisticPositionDelta`) and trigger exit-trigger reconciliation immediately. Open dollar-notional equity sells reserve estimated working shares conservatively in `equityGuardrails.ts` so available shares cannot be oversold.
- **Account-switch & button-identity isolation:** Switching accounts immediately disarms `safetyMode` (`SAFE`) and `directFireEnabled` (`false`). Flatten `HoldConfirmButton` instances are keyed on composite target identity (`accountNumber`, `optionId`/`symbol`, `mode`, `positionType`, `safetyMode`) so armed confirmations never leak across position switches.
- Optimistic UI entries are scoped by `activeAccountNumber`, expire after `30s`, and never overwrite newer or terminal server states.
- `ORDER_STATE_DELTA` frames apply only when `delta.activeAccountNumber === cur.activeAccountNumber`.
