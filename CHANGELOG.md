# Changelog

All notable changes to **Better Robinhood** are documented in this file.

## [0.2.39] — 2026-12-31

- **On-Chart Stops & Limit Sells Across Option Charts, Regular Charts & Dedicated Charts Tab:**
  - Fix 60fps hover flicker and missed clicks on the floating right-axis `+ $price` quick-add button by guarding Lightweight Charts' canvas `mouseleave` crosshair clear while the pointer is over the button, moving visibility to CSS `data-visible="true"`, suppressing overlap over existing order/stop pill `×` cancel buttons, and exiting pick mode on `Escape`.
  - Wire full interactive `ChartOrderOverlay` into the dedicated **Charts** tab (`ChartWorkspace` / `ChartCanvas`) with memoized context, Top-Left HUD `z-30` layering, `Shift+Drag` Measure ruler preservation, and accurate static `stop` / `stop_limit` price lines.
  - Make option fat-finger collars one-sided on adverse pricing (so favorable resting Take-Profit Limit Sells and resting Limit Buys are never blocked), anchor equity `stop_limit` collars to `stopPriceSubCents` rather than live NBBO, add an explicit **Override Collar** confirmation path in the chart popover, and auto-sync `STOP_LIMIT` limit prices until manually edited.
  - Improve multi-position option targeting on underlying charts (preferring the selected contract, adding an inline contract selector, syncing OCO defaults/metrics/`overnightStaleRth`/qty, and resetting `HoldConfirmButton` on contract or override changes), default quantities from `availableQty`, floor and guard fractional shares and broker stops outside RTH, validate option `STOP_LOSS`/`TAKE_PROFIT`/`OCO_BRACKET` side of spot, add a 0-bar `+ Order` fallback, pass `settleOnOpen` routing, evict replaced order IDs on native equity walks, patch synchronous terminal state in `handleCancelEquityOrder`, and harden `cancelTrigger()` against live `firedRefId` in-flight orders (`409 TRIGGER_ALREADY_FIRED`) while restoring OCO siblings on single-leg pre-order cancel.
- **Self-Hosted / Third-Party VPS & Local Order Routing Reliability:**
  - Fix `Dockerfile` `EACCES`/`SQLITE_CANTOPEN` startup crashes on root-owned mounted `/data` volumes (Fly.io, Render, Railway, Docker) by fixing ownership at startup before dropping privileges to `node` via `setpriv`.
  - Automatically allow `*.ts.net` (Tailscale Serve) and bracketed IPv6 hosts when `RH_ACCESS_TOKEN` is configured, align `RH_BIND_PORT` with container `RH_PORT` in `deploy/docker-compose.yml`, detect `Secure` cookies behind TLS-terminating reverse proxies (`X-Forwarded-Proto` / HTTPS `Origin`), and propagate `accessTokenEnabled` across `/api/v1/session`, `/api/v1/bootstrap`, and token unlock so loopback Docker / SSH-tunnel sessions never lose the unlock form.
  - Harden headless 24/7 multi-account trigger execution: persist and restore `activeAccountNumber` across SQLite/PostgreSQL restarts and `/ws` reconnects, isolate per-account cache swaps and guarantee dwell + `evaluateTick()` during headless rotation, retry startup `getAccounts()` with backoff, and re-arm triggers on transient `RateLimitError`/`OAuthFlowError`/non-deterministic `McpToolError` plus bounded `NOT_FOUND_EXPIRED` retries with fresh deterministic `refId`s.

## [0.2.38] — 2026-12-31

- **Interactive On-Chart Stops & Limits (Desk View & ToS Grid):**
  - Place Limits, Broker Stops, Auto-Trigger Stops (with automatic `EXT`/`24H` session routing), Stop-Limits with explicit Buy/Sell side, Take-Profit/Stop-Loss triggers, and OCO Brackets with shaded TP/SL R:R bands directly on both Desk View charts (underlying and side-by-side option contract charts) and ToS Grid charts (scoped to Pane 0 above RSI/MACD studies).
  - Supports vertical drag-to-move/walk on active order and trigger pills, 1-click inline cancel, floating right-axis `+` quick-add rail, right-click, `Shift+Click`, and header `+ Order` pick mode with full Arc UI Dark and Warm Paper theme parity.
  - Enforces unified execution guardrails (`READ_ONLY`, `FROZEN` quotes, read-only accounts, overnight stale GTH marks, cash-index equity blocks, flat-equity sell guards, mandatory 220ms `STO` hold in 1-Click mode, and exact tick-snapping) plus full Playwright E2E coverage (`tests/e2e/chart-orders.spec.ts`).
- **1-Click Self-Hosted 24/7 Server Deployment Kit:**
  - Add multi-stage `Dockerfile`, `.dockerignore`, `render.yaml`, `fly.toml`, `.do/deploy.template.yaml`, `deploy/railway.toml`, `deploy/docker-compose.yml`, and private Tailscale Serve override (`deploy/docker-compose.tailscale.yml` + `deploy/tailscale-serve.json`) alongside `docs/SELF-HOSTING.md` and README 1-click deploy buttons.
  - Add `PORT` fallback, PaaS public URL auto-detection (`RENDER_EXTERNAL_URL`, `RAILWAY_PUBLIC_DOMAIN`, `FLY_APP_NAME`, `APP_URL`), fail-closed `RH_ACCESS_TOKEN` (>=16 chars) remote unlock, scoped remote `/healthz` probe handling, and in-app `POST /api/v1/oauth/complete` callback-URL paste flow.
- **P0/P1 Execution, Trigger, Auth & UI Reliability Sweep:**
  - Harden failed cancel/replace recovery across open+closed broker orders, block non-limit equity walks (`ORDER_NOT_WALKABLE` 422), recover `REPLACING` orders on startup, fix multi-leg optimistic position deltas without double-counting `workingCloseQty`, fix `is24HourMarketOpen` holiday-eve handling, reserve dollar-notional sell working quantity, and re-arm transient quote/session trigger rejections (including option `MARKET_CLOSED` and `EXTENDED_HOURS_MARKET_ORDER_BLOCKED`).
  - Transition proactive token refresh `AuthRequiredError` to `AUTH_REQUIRED`, merge explicit open broker orders on poll and post-trade refresh so older GTC orders never drop, ensure immediate local logout teardown, wire Electron IPC `PARENT_DISCONNECT` clean BFF shutdown, and align `fake-robinhood-mcp` validation parity.
  - Harden web execution tickets and charts (keyed Flatten `HoldConfirmButton` in ToS Active Trader, limit-only equity walk UI, Buy-to-Sell auto-stop direction, floored fractional Sell All, privacy masking, account-switch disarm, DOM limit forwarding with cash-index guard, live wick preservation, and listener cleanup) and sync all documentation (`README.md`, `SECURITY.md`, `docs/architecture.md`, `docs/execution-architecture.md`, `docs/SELF-HOSTING.md`).

## [0.2.37] — 2026-12-27

- **Packaging Fix:** Remove accidental root `node_modules` symlink from `v0.2.36` so clean builds and desktop releases succeed.

## [0.2.36] — 2026-12-27

- **Arc UI Foundation, Warm Paper Parity & Desktop Splash Polish:**
  - Introduce a canonical 4-step OKLCH Arc UI surface hierarchy (`--arc-surface-0..3`), specular bevel tokens, frosted backdrops, critically damped spring motion (`--ease-spring`, `--duration-spring`, `--press-scale`), and `@media (prefers-reduced-motion: reduce)`, `@media (prefers-reduced-transparency: reduce)`, and `@media (forced-colors: active)` accessibility guards in `packages/web/src/styles/cockpit.css`.
  - Fix hardcoded dark hex leaks in Warm Paper mode across `App.tsx`, `ChartCanvas.tsx`, and `HotkeyManagerModal.tsx` with WCAG AA semantic theme tokens.
  - Apply shared Arc elevation, specular bevels, and tactile press physics across all modals, drawers, and popovers; upgrade all 5 `ChartBottomDock` tables with sticky frosted headers, tabular numerals, and hover washes; upgrade checkboxes to 16px Arc controls and refine `:focus-visible` pointer-focus suppression.
  - Make `@better-robinhood/desktop` splash screen (`splashHtml.ts` / `main.ts`) adapt to `prefers-color-scheme` (Matte Charcoal / Warm Paper), `prefers-reduced-motion`, and `forced-colors`, with unit tests in `splashHtml.test.ts`.

## [0.2.35] — 2026-12-27

- **Companion Trading Tools Integration (`BigEarnings` & `BigTape`):**
  - Add a **Companion Trading Tools** section, top navigation anchor, and footer links in `README.md` featuring **BigEarnings** (`bigearnings.ai`) and **BigTape** (`bigtape.app`).
  - Add a **Companion Tools** section to the **Tools** dropdown (`TopBar.tsx`, with `cockpit-scroll` and viewport-bounded overflow) and a dedicated **Companion Tools** section in the Command Palette (`Cmd/Ctrl+K`, word-prefix matched after tickers so ticker queries never lose `Enter` focus), backed by `packages/web/src/lib/companionTools.ts`.
  - Allowlist exact HTTPS origins `bigearnings.ai` and `bigtape.app` in `@better-robinhood/desktop` (`security.ts`), update `docs/architecture.md`, and add unit plus cross-package allowlist drift tests.

## [0.2.34] — 2026-12-27

- **Full-Hydration `BootSplash` Readiness Gate:**
  - Introduce a pure 4-stage `bootReadiness` state machine (`bootReadiness.ts`) that keeps `BootSplash` active until the local engine, Robinhood MCP connection, accounts/portfolio hydration, active option chain, live WebSocket stream, and initial Desk charts finish hydrating.
  - Report initial chart readiness from `MultiChartGrid` into `App.tsx` and `BootSplash` so the splash screen transitions cleanly once core trading surfaces are populated.
  - Add a 20-second offline safety cap with an early-entry hint, yield immediately when `AUTH_REQUIRED` is signaled, and preserve Playwright and `prefers-reduced-motion` splash bypasses.

## [0.2.33] — 2026-12-27

- **Order Normalization, Equity Flatten Parity & Popover UX Hardening:**
  - Fix `mcpNormalizers` order quantity normalization so `null`, `undefined`, or empty-string `remaining_quantity` / `pending_quantity` values cleanly fall back to `quantity - filled_quantity` instead of coercing to `0`.
  - Route `handleFlattenEquityPosition` through `getExecutionBoundaryBlock` and handle `alreadyFlat` responses in parity with option position flattens.
  - Attach capture-phase `Escape` handling to `PriceTriggerPopover` so dismissing the popover intercepts cleanly before underlying hotkey listeners.
  - Sync `verify-better-robinhood` feature maps with recent execution safety and Wave 3 guards.

## [0.2.32] — 2026-12-27

- **Execution Safety, Quote Guards & Market Data Resilience:**
  - Fix GTH staleness handling, add 1-RTT GTH warm-up, enforce multi-leg quote guards and asset-isolated daily notional limits, consolidate shared server guardrail logic (`guardrailHelpers.ts`), and bring equity guardrails to full parity.
  - Harden Equity SMART Chase with `READ_ONLY` and trading-session re-checks across chase steps, add crossed-quote and equity entry guards to `triggerEngine`, and add `preferencesRoutes` Postgres store fallback resilience.
  - Centralize web execution safety in `executionGuards.ts` with fail-closed `useOrderActions`, flatten-all stale-collateral guards, ToS equity capability gating, `HoldConfirmButton` on `TosActiveTraderCell`, `EquityTicket` `FROZEN` banner, `1.5s` GTH freshness cadence, and US Eastern Time (`ET`) clocks.
  - Enforce single-use `bootstrapUrl` handling in `@better-robinhood/desktop` (`lifecycle.ts` / `main.ts`) so desktop bootstrap credentials are consumed once on initial load.

## [0.2.31] — 2026-12-26

- **Deterministic Test Suites & Hang Prevention:**
  - Inject `FakeClock` into `multiLegOrder.test.ts`, `equityGuardrails.test.ts`, and the remaining real-clock tests in `server.test.ts` (`POST /api/v1/chain/select` and `POST /api/v1/orders/unlock`), eliminating real wall-clock `RateGovernor` sleeps across the unit test suite.
  - Deduplicate unbounded fake-clock settling loops in `server.test.ts` into a shared `15s` wall-clock-bounded `settleWithFakeClock` helper, add rejection handling to `initializeConnection()` settling loops, and apply the same `15s` `performance.now()` budget to `executionAudit.test.ts` and `tests/integration/fault-injection.test.ts`.
  - Bound toast-dismissal loops in `tests/e2e/cockpit.spec.ts` to 20 attempts so persistent toasts fail fast instead of looping indefinitely.

## [0.2.30] — 2026-12-26

- **CI Release Gating & Workflow Hardening:**
  - Add a fail-closed `verify-ci` release gate to `release-desktop.yml` so public GitHub Releases only publish after the `CI` workflow (`Build & Vitest (Linux)` and `Playwright Browser E2E (Sim Mode)`) succeeds on the exact pushed `main` commit (`GITHUB_SHA`), with an explicit `workflow_dispatch`-only `skip_ci_gate` escape hatch defaulting to `false`.
  - Upgrade all GitHub Actions across `ci.yml` and `release-desktop.yml` to pinned Node 24-native action SHAs (`actions/checkout@v7.0.1`, `actions/setup-node@v7.2.0`, `actions/upload-artifact@v7.0.2`, `actions/download-artifact@v8.0.2`).
  - Speed up `ci.yml` dependency installation with lockfile- and runtime-keyed `node_modules` reuse and anchored workspace cleanup (`git clean -ffdx -e '/node_modules/' -e '/packages/*/node_modules/'`), while keeping macOS `arm64`/`x64` signing serialized to avoid user-domain keychain search-list races.

## [0.2.29] — 2026-12-23

- **US Eastern Time (12-Hour AM/PM) Across All Charts & Clocks:**
  - Format intraday X-axis ticks and crosshair time pills in **US Eastern Time** (`America/New_York`, 12-hour AM/PM with `EST`/`EDT`, e.g. `9:30 AM`, `Dec 23 '26 3:55 PM EST`) across Desk (`MultiChartTile`), ToS Grid (`TosChartTile`), and Dedicated Charts (`ChartCanvas`, with a live `EST`/`EDT` footer badge).
  - Handle evening `00:00Z` UTC rollovers on `24_5` and extended-hours charts cleanly (rendering `Dec 23 7PM` instead of a misleading ending-day/month/year divider, while true ET midnight `12:00 AM` marks the new day/month/year with `tickMarkMaxCharacterLength: 11`), preserve UTC-midnight dates on daily/weekly/monthly bars without shifting back a day, and align Dedicated Charts `YTD` jumps (`getYtdStartTimeSec`) to Jan 1 `12:00 AM EST` for intraday and Jan 1 `00:00Z` for interday bars.
  - Format Tape and Activity clocks (`formatClockTime`) in 12-hour AM/PM Eastern Time and widen Tape time columns in `ChartRightDock`, `TosActiveTraderCell`, and `TosLeftRail` so AM/PM timestamps never clip.

## [0.2.28] — 2026-12-23

- **Harden Charts Bottom Dock `Flatten` Execution Guard:**
  - Replace the single-click `Flatten` button in `ChartBottomDock` with `HoldConfirmButton` (enforcing `SAFE` 2-step confirmation with `Escape` cancel, mandatory `220ms` press-and-hold even in `ARMED 1-Click` mode, and position/account/mode remount keying) plus pre-warmed quote fetches on pointer down (`cockpitApi.warmQuote(..., { source: 'intent' })`).
  - Forward `safetyMode`, `isLiveMode`, `isFrozenQuotes`, `isFlatteningAll`, `flatteningOptionIds`, and `flattenLockedOptionIds` from `App` → `ChartWorkspace` → `ChartBottomDock` so `ChartBottomDock` enforces full `HoldingsPanel` parity (`READ_ONLY`, frozen quotes, stale overnight RTH GTH marks, in-flight flatten, and `FLATTEN_BLOCKING_STATES` order locks).
  - Add unit (`frontendAudit.test.ts`) and Playwright E2E (`cockpit.spec.ts` Test #18) regression coverage proving single clicks never dispatch `/api/v1/orders/flatten` in either `SAFE` or `ARMED 1-Click` mode.

## [0.2.27] — 2026-12-23

- **Sub-second Holdings & Live Pricing Updates:**
  - Promote all live held option positions (up to 25 held contracts alongside focused contracts and armed triggers) into the 500ms interactive fast-quote tick (`runFastTriggerQuoteTick`, `RequestLane.INTERACTIVE`), so Holdings P&L, Market Value, and live marks update in ~500ms during RTH instead of queuing behind 50-contract background chain sweeps and account polls.
  - Add a direct 1-RTT Cboe GTH overnight mark refresh (`OfficialRobinhoodMcpClient.refreshOvernightIndexOptionMarks`) with a `1.5s` interactive TTL (down from `5.0s` / `4.5s`) that skips the redundant frozen `get_option_quotes` round-trip during `EXTENDED_CURB` while preserving background NBBO polling for seamless `09:30 ET` RTH transitions, strict bar-timestamp monotonicity (`upsertQuoteRaceSafe`), cache-poisoning protection, and per-contract failure cooldowns.
  - Relax idle (no working orders) background orders/positions/portfolio polling from `5s` to `8s` (keeping `2.5s` whenever working orders exist) to free ~38% of background token-bucket capacity for chain and watchlist quote ticks.

## [0.2.26] — 2026-12-23

- Harden `confirmSafeTwoStepClick` in `tests/e2e/cockpit.spec.ts` so fast Holdings row unmounts after Flatten (once the confirmation click has been dispatched) do not trip `not.toContainText` waiting on a detached locator, while still failing fast on unclicked remounts or pointer-intercepted clicks.

## [0.2.25] — 2026-12-23

- Cut main web entry bundle size by **41.5%** (`692.57 kB` → `405.14 kB`, zero Vite >500 kB warnings) by lazy-loading `TradeLadder` (with hover/focus preloading and retryable error boundary), `RiskSettingsPopover`, and `WorkspacePresetsPopover`, and splitting `@better-robinhood/shared` and Desk holdings into parallel vendor/feature chunks.
- Add incremental 1–3 bar chart tail updates (`MultiChartTile`, `TosChartTile`) and an `O(N)` clean-ascending fast path in `sanitizeCandleBars` so 5s/10s intraday candle polls step candles, volume, and indicators (`VWAP`, `EMA`, `SMA`, `RSI`, `MACD`) via `.update()` instead of full-series `.setData()` resets.
- Speed up BFF hot paths and WebSocket fanout: cache prepared `SqliteLedger` watchlist/UI-preference statements and merged watchlist symbols; reuse warm in-memory candle coverage on TTL refresh with `ORDER BY time_sec DESC LIMIT` PG reads and `O(K)` tail-merging in `mergeCandleBars`; index `marketPulse` and fast-trigger lookups; and diff published option/equity quotes before broadcasting `QUOTE_DELTA` frames (with freshness-only heartbeats and stable `activeChain` references on quiet ticks).
- Eliminate idle 1.5s React re-renders and improve 60fps drag smoothness: isolate `TopBar` freshness updates in `FreshnessStore`, scope `TosWorkspace.requiredIntervals` strictly to `linkedSymbol` pods, pre-group pod positions/options in `O(N)`, stabilize `HoldingsPanel` → `WatchlistPane` maps and narrow working-order chain comparisons, inline `O(1)` breakeven math in `QuickTicket`, and `requestAnimationFrame`-coalesce splitter drags.

## [0.2.24] — 2026-12-23

- Add dedicated full-screen **Charts** workspace (`Alt+3`, lazy-loaded) featuring multi-tab chart workspaces, laid-out inline timeframe pills (`1m`–`1w`), `Candles`/`Hollow`/`Heikin-Ashi`/`Area` styles, native `lightweight-charts` v5 multi-pane indicators (`VWAP`, `EMA 9/20/50/200`, `SMA 50`, `Bollinger Bands`, `Est. CVD (OHLCV)`, `RSI`, `MACD`), live candle countdown, and full Dark + Warm Paper Light theme parity.
- Add live right-edge **GEX Profile** overlay computed locally from Robinhood MCP option chains (`GET /api/v1/charts/gex-profile` with 30s LRU cache and single-flight deduplication), plotting Call/Put GEX strike bars and labeled `Call wall`, `Put wall`, `Gamma flip`, `Max pain`, and `Top ★` levels.
- Add interactive **Left Drawing Rail** (`ChartDrawingRail` + `DrawingsPrimitive`: Trendline, Ray, Horizontal Level with 1-click Arm Price Trigger, Parallel Channel, Fib Retracement, Shift+Drag Measure ruler, Supply/Demand Zone, Text Note, OHLC Magnet snap, Lock/Hide/Undo/Clear, per-symbol `localStorage` persistence).
- Add resizable **Right Dock** (`Orderbook: Book | Delta | DOM` via live Robinhood L2 + `Tape: Trades | Heatmap | Mini-Chain`), collapsible **Bottom Dock** (`Balances | Positions | Open orders | Triggers | Activity | Portfolio`), and Quick `Trade` slide-over drawer.
- Add **per-position Capital Allocation %** (`% of Net Liq`) badges with concentration tinting and Privacy Mode masking across Desk Holdings (Options & Equities), ToS Left Rail, and Charts Bottom Dock; suppress false `100.0%` wide-spread badges on `GTH 15s` mark-only quotes.
- Expand Cboe GTH overnight 15s mark enrichment from 25 to **50 contracts** (in parallel 25-ID chunks) and render muted prior-RTH reference marks on unenriched `overnightStaleRth` chain strikes while keeping execution safety blocks intact.
- Unify **in-app update notifications** across Desktop and Web: add live download progress (`%`) and manual `Check for Updates` IPC in Electron, add zero-telemetry `GET /api/v1/system/update-status` for browser/self-hosted users (detecting newer GitHub Releases and stale web bundles), and add a TopBar `Tools` update status/check row.

## [0.2.23] — 2026-12-23

- Rebind keyboard number keys `1`–`9` to switch the active chart timeframe across Desk and ToS Grid (replacing `1`–`6` watchlist ticker switching, with automatic `brh:hotkeys:v1` migration for existing overrides) and normalize the timeframe catalog to `30s`, `1m`, `5m`, `15m`, `30m`, `1h`, `4h`, `1d`, and `1w` with backwards-compatible layout hydration and per-interval refresh gating.
- Add `1`-pane (`1×1`) mode to ToS Grid (`1 | 2 | 4 | 6` paired `[Chart | Active Trader]` pods) with local persistence and `ToS 1×1` workspace preset support.
- Simplify Desk 3-column layout seams into flush `1px` hairline dividers (with invisible `7px` drag hit targets), remove redundant outer pane frames/gutters, and eliminate header edge clipping across `MultiChartGrid`, `WatchlistPane`, and `QuickTicket`.
- Enrich `WatchlistPane` rows with live `1D %` change, extended-hours (`PM`/`AH`/`24H`) `%` badges outside RTH, compact held-position/P&L pills (with full Privacy Mode masking), working-order/trigger indicators, and `% Chg` gainers/losers sorting from existing quote fetches with zero extra API calls.
- Fix `QuickTicket` manual quantity and limit-price flush race (`flushManualQty` / `flushManualPrice`) by reading live input values and synchronous refs on `Enter`/`Blur` so rapid edits never revert to stale render-closure state.

## [0.2.22] — 2026-12-23

- Eliminate TopBar center portfolio telemetry (`NET LIQ`, `Day P&L`, `OPT BP`) mid-number clipping across desktop viewports (`1280px–2200px+`) by staggering secondary chrome labels (`Tools`, `Light`/`Dark`, brand caption, `Agentic`/`Primary`, `Presets`, `Margin · PDT`) and adding safe headroom to Group 2 CSS `@container` thresholds so `OPT BP` stays continuously visible from `1440px` upward.
- Enforce symmetric left/right child clipping checks across `1280×800`, `1440×900`, `1600×900`, and `1920×1080` in `assertZeroTopBarOverlap`, and keep Sim E2E telemetry fresh across multi-step Test #12 when background polling is disabled.

## [0.2.21] — 2026-12-23

- Make `/api/v1/quotes/warm` deduplication assertions in `server.test.ts` match single-contract warm calls so concurrent non-blocking background quote batches cannot cause CI races.

## [0.2.20] — 2026-12-23

- Decouple background account/option/equity position & order polling from `runFastBackgroundTick` with independent in-flight guards so 1.5s quote ticks never stall behind portfolio/order fetches, and include `marketHours` in multi-leg order idempotency `payloadHash`.
- Add responsive container breakpoints to single-side (`Calls`/`Puts`) `StrikeLadder` columns so `ASK` buttons never clip on narrow panes, keep `WatchlistPane` accessible on narrow rails across all Holdings tabs, clear `MultiChartTile` delayed chain-link timers on symbol change and remove orphaned ladder hover lines on Candles ↔ Area toggles, and conditionally mount `DesktopUpdateBanner` only when visible.

## [0.2.19] — 2026-12-23

- Remove obsolete `tileWidth` resize state in `TosChartTile` (replaced by zero-JS CSS container queries) and clean up unused legacy `TosWorkspace` variables (`heldLinked`, `linkedEquityPosition`, `equityTape`) so Biome lint passes cleanly.

## [0.2.18] — 2026-12-23

- Polish UI/UX and execution ergonomics across Desk and ToS Grid: validate `Shift+Click` DOM stop triggers against live mark before staging, guard Close-mode `All 0` quantity chip when zero contracts are available, prevent `Escape` during Workspace Preset inline rename from closing the popover, fix `PortfolioGreeksFooter` false empty state on non-tradable equities, remove duplicate in-flow Chain shimmer CLS, add `EquityTicket` L2 loading/empty states + freeze-aware polling + `Dollars ($)` ref-price/button sync, and anchor `ToastStack` below TopBar/banners while staying above modals (`z-[60]`).
- Improve 60–120Hz UI smoothness and backend efficiency: deduplicate Chart ↔ Ladder hover `querySelector` per price tick, add scoped `clearChartHover`/`clearLadderHover` helpers, gate `TosActiveTraderCell` L2 sorting when hidden, stabilize `selectedContractLevels` & `selectedPositionQuote` memoization, wrap `DesktopUpdateBanner` in `React.memo`, remove universal Paper scrollbar selector & always-on root transitions, gate production sourcemaps behind `VITE_SOURCEMAP=true`, filter `buildSnapshot()` `underlyingQuotes` to active symbols, add WebSocket `ping`/`pong` dead-client reaping, and add bounded `audit_events` retention pruning + `PRAGMA optimize` in SQLite.

## [0.2.17] — 2026-12-23

- Fix desktop auto-updater crash (`Cannot set properties of undefined (setting 'autoDownload')`) by resolving `electron-updater`'s CommonJS default export under ESM dynamic import, parallelize local BFF boot with window creation, defer background update checks, add window crash/reopen recovery, and remove artificial BootSplash lockout.
- Overhaul ToS Grid with independent per-pod symbols and real Link Groups (`—`, `1`–`4`), laid-out inline timeframe pills (replacing the dropdown), multi-symbol candle fetching with periodic/manual refresh, container-queried chart headers with `EXT` extended-hours badges, strict per-pod option scoping (preventing cross-ticker Active Trader desync), Stock-mode outside-RTH `LMT` labels/fallbacks, and a Positions-first Left Rail (with opt-in Tape tab).
- Eliminate Chain ↔ Price Ladder switching delay via eager keep-alive mounting with `isActive` render-skipping and pre-paint centering, and add a collapsible live underlying Level 2 Book drawer inside the Price Ladder.
- Prevent TopBar telemetry (`VIX`/`SPX`/`CASH`) mid-number clipping with CSS container queries and 1s-bucketed `FreshnessTicker` memoization.
- Harden execution and UI safety across Desk, Modals, WebSocket, and Backend: synchronize `EquityTicket` symbol across all position/order/roll/chain switches, normalize weekly index roots in Spread Builder, guard in-flight modal `Escape` dismissal, elevate `ToastStack` above modals, preserve fresher quotes/chain targets across forced refreshes, align RTH `:30` rollover buckets, add 15s single-attempt option reconciliation grace window, parallelize equity Cancel-All, pace Lane 0 rate-limit retries through the token bucket, and add WebSocket `bufferedAmount` backpressure.

## [0.2.16] — 2026-12-22

- Prevent partial single-contract option position updates on unloaded non-active accounts from marking the account loaded and cancelling sibling option exit triggers as flat.

## [0.2.15] — 2026-12-22

- Gate option and equity flatten/walk actions against in-progress startup reconciliation before disarming triggers or cancelling broker orders, and re-arm equity/entry triggers cleanly on `STARTUP_RECONCILING` instead of failing permanently.
- Scope equity positions, orders, portfolios, and post-trade refreshes by account number so armed stop-loss and entry triggers execute reliably on non-active accounts without cross-account cache bleed.
- Reconcile polled option and equity `workingCloseQty`/`availableQty` against live open working orders, refresh option availability after sibling-order fills during cancel/replace walks, and add a one-shot flatten fallback for exit triggers encountering mid-flight working orders.

## [0.2.14] — 2026-12-22

- Unblock desktop cold starts by signaling server readiness immediately after binding and running broker connection/reconciliation asynchronously with startup order guards and clean shutdown cancellation.
- Fix ToS Grid and Desk chart viewports jumping weeks into the past when historical candle backfills prepend older bars, and guard live-edge shrinks from blanking the visible range.
- Eliminate redundant full-chain `ALL` reloads on page refresh when the server snapshot already satisfies the saved strike radius, and add serialized exponential-backoff retries with key-version safety to preference persistence so failed patches never drop edits or resurrect a disarmed safety mode.
- Fix per-order unlocking for stuck equity orders (`eq:<SYMBOL>`) from Holdings, coalesce simultaneous equity exit triggers with live working-close share accounting so gap-downs never fail secondary stops, and align Spread Builder limit prices and steppers to each chain's actual nickel/dime tick increment schedule.

## [0.2.13] — 2026-12-22

- Fix blank charts and missing initial data after page loads or refreshes by automatically recovering Desk and ToS Grid charts when the transport becomes ready or exits rate-limit cooldown, and by deduplicating CSRF session initialization across reconnects.
- Fix ticker switching across Desk, ToS Grid, and option chains: restore the persisted active symbol on startup, prevent default `SPY` overwrites during refresh, validate incoming WebSocket strike radius against the active request, prevent stale ticker reversions, and silently recover from transient `409`/`503` chain switches.
- Speed up live chart updates with O(1) incremental tail indicator calculations (`VWAP`, `EMA`, `SMA`, `RSI`, `MACD`) and cached session boundary math, eliminating UI stalls on active tick streams.
- Harden exit-trigger execution safety with atomic coalesced-exit crash recovery and cold-start auto-trimming of oversized fixed-quantity exit triggers, and prevent extended-hours quotes from overwriting settled weekly/monthly candle closes.

## [0.2.12] — 2026-12-22

- Fix daily (`1D` / `D`), weekly, and monthly charts stopping on yesterday's candle by synthesizing today's live RTH candle from intraday bars and live quotes.
- Update daily, weekly, and monthly candles live during regular market hours across both Desk and ToS Grid charts, including automatic rollover at the 9:30 AM ET open.
- Refresh ToS Grid daily, weekly, and monthly charts periodically during active trading sessions.

## [0.2.11] — 2026-12-22

- Auto-cancel remaining exit triggers when an option or stock position is closed or flipped flat.
- Auto-trim excess stop-loss triggers proportionally after partial sells, keeping linked OCO brackets balanced.
- Prevent stale background position polls from cancelling newly armed stops.

## [0.2.10] — 2026-12-22

- Stop price and strike ladders from auto-centering while scrolling; add jump-to-live pills, quick-qty buttons, and right-click cancel.
- Sync live hover crosshairs and price lines bidirectionally between price ladders and charts.
- Coalesce simultaneous option exit triggers into a single closing order to avoid duplicate close rejects.
- Silently auto-resync positions, orders, and triggers after reconnects or wake-from-sleep instead of showing a sticky banner.
- Improve ticket drafting, equity sell-% presets, holdings sorting, command palette search, and privacy masking.

## [0.2.9] — 2026-12-22

- Add an in-app "Update Ready — Restart & Update" banner and system tray update controls.
- Make 0DTE warnings non-blocking while keeping all core execution safety guards active.
- Show a disabled `Working…` button state during in-flight orders instead of a transient red lock error.

## [0.2.8] — 2026-12-21

- Replace native browser dropdowns with custom theme-matched selectors across the cockpit.
- Enable outside-RTH index options trading (`SPX`, `XSP`, `VIX`, `RUT`) with GTH/Curb session routing and live `SMART` fills.
- Improve flatten and replace fill quality with touch-anchored escalation and faster post-trade settlement.

## [0.2.7] — 2026-12-21

- Make wide bid/ask spread and overnight mark warnings non-blocking amber banners across order tickets and ladders.

## [0.2.6] — 2026-12-21

- Exclude overlay indicators (`VWAP`, `EMA`, `SMA`) from price-axis auto-scaling so candles fill the chart.
- Fix weekend, Monday, and holiday intraday candle loading, daily `VWAP` resets, and multi-chart zoom sync.
- Add trackpad horizontal pan and price-axis wheel zoom to ToS Grid charts.
- Harden equity flatten/cancel preemption, sub-$1 equity pricing, and desktop auto-update handling.

## [0.2.5] — 2026-12-21

- Virtualize price and strike ladders and eliminate idle GPU/CPU drain when tabs are open or hidden.
- Lazy-load chart overlays and heavy modals, and speed up live quote delta updates.
- Fix TopBar layout jitter and add a reload action on expired sessions.

## [0.2.4] — 2026-12-19

- Remove the Discord membership control plane and external logo proxy — the app now runs 100% locally.
- Add Linux `AppImage` and `.deb` builds plus stricter desktop process and credential security.
- Harden multi-leg spread, equity walk, `SAFE`/`ARMED_HOLD`, and Privacy Mode safety checks.

## [0.2.3] — 2026-12-19

- Speed up Options `SMART` midpoint chase and remove tick-rounding stalls.
- Bring Equity `SMART` chase up to parity with fast 1-tick crossing, urgent quote routing, and slippage collars.

## [0.2.2] — 2026-12-18

- Harden equity flattens, OCO crash recovery, account-mismatch guards, and daily notional tracking.
- Upgrade desktop/server dependencies and tighten Electron `safeStorage`, CSP, and release manifest integrity.

## [0.2.1] — 2026-12-18

- Remove the Discord sign-in gate so anyone can launch and connect directly to Robinhood MCP.
- Add the animated launch screen, zero-shift pane switchers, and single-key pane shortcuts (`?` for shortcuts guide).

## [0.2.0] — 2026-12-18

- Add full shares (equities) trading with Market, Limit, `SMART` Midpoint Chase, Stop, and Stop-Limit orders across Regular, Extended, and 24-Hour Market sessions.
- Expand `Flatten All` to close both option and stock positions behind a confirmation modal.
- Ship Apple Developer signed and notarized macOS builds alongside stable download links and community docs.

## [0.1.5] — 2026-12-18

- Encrypt Robinhood OAuth tokens with OS `safeStorage` (Keychain / Credential Manager).
- Add 1-click Roll Position modal, chart double-click reset, desktop fill alerts, and Audit Trail CSV export.

## [0.1.4] — 2026-12-18

- Add guided 4-step Setup Wizard, Privacy Mode (`Shift+P`), and 1-click redacted diagnostics export.
- Fix Active Trader header clipping and add empty-chart retry / 5m quick-switch actions.

## [0.1.3] — 2026-12-18

- Complete the Better Robinhood rebrand (logo, app/tray icons, window titles) and sync 15m equity candles.

## [0.1.2] — 2026-12-18

- Add trailing-stop TP/SL and OCO brackets with atomic SQLite single-fire locks.
- Harden `SMART` chase, partial fill reconciliation, and Flatten All paths.

## [0.1.1] — 2026-12-18

- Add public GitHub Releases auto-update feeds for macOS (Apple Silicon & Intel) and Windows x64.

## [0.1.0] — 2026-12-18

- Initial public open-core local-first desktop release for official Robinhood MCP (macOS `.dmg` and Windows `.exe`).
