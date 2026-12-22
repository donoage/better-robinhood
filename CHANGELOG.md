# Changelog

All notable changes to **Better Robinhood** are documented in this file.

## [0.2.11] — 2026-12-22

### Execution Safety & Auto-Trimming Exit Triggers
- **Automatic Stop & Exit Trigger Trimming on Partial / Manual Sells (`TriggerEngine`, `SqliteLedger`, `createApp`):** Closing fills (partial or full, whether placed via Smart Sell, Limit, Market, Partial Flatten, or externally) now immediately reconcile armed option and equity `EXIT` triggers against remaining held quantity:
  - **Full close / flip (`quantity = 0`):** Immediately disarms all remaining exit triggers on that contract/symbol as `CANCELLED_FLAT` without waiting for the next quote tick.
  - **Partial close (e.g., selling `1×` out of `3×`):** Automatically cancels excess `1×` stops or trims multi-contract stop quantities (and updates `exitPercent`) newest-first with OCO-group tie-breaking so linked OCO brackets trim symmetrically.
  - **Independent exit mechanisms & non-destructive guards:** Buckets fixed-quantity triggers independently by `(stop/target × priceBasis × static/trailing)` so hard-floor stops, trailing stops, and underlying stops coexist cleanly and each trims independently only when held quantity decreases; resting unfilled limit sells, percent-based exits, and `ENTRY_*` triggers are left untouched.
- **Sequential-Fire Freshness & Position-Mutation Safety:** Updated `executeTriggeredExit` and `executeEquityTrigger` to compute order sizes from the freshly claimed SQLite trigger row (honoring concurrent trims during sequential fires), prevented partial single-contract `updateOptionPositions` updates from promoting unloaded accounts to loaded, and guarded background option/equity position polls with monotonic mutation sequences so stale pre-buy polls cannot cancel newly armed stops.

## [0.2.10] — 2026-12-22

### Price Ladders & Bidirectional Chart Crosshairs
- **No-Auto-Center Scrolling Across All Ladders:** Stopped `TradeLadder`, `TosActiveTraderCell` (Option & Equity DOMs), and `StrikeLadder` from snapping back to center while you scroll, browse far strikes, or hover off the ladder (`userScrolledAway` + immediate `onWheel`/`onTouchMove` preemption + preserved scroll offsets across `L2`/`Greeks` peeks). Added floating `↑/↓ Live Mark · Center` and `↑/↓ ATM · Jump` pills, modal-safe `Space` recentering, clickable `AVG` jump, clickable `POS` + `½`/`POS` quick-qty presets (Privacy-Mode masked), and right-click quick-cancel on working order/trigger chips.
- **60fps Bidirectional Ladder ↔ Chart Crosshair Sync (`ladderChartSync`):** Hovering any price row on `TradeLadder` or `TosActiveTraderCell` draws a live dashed semantic (`BUY`/`SELL`/`DOM`) price line and synced crosshair on the paired Contract/Underlying chart (`MultiChartTile`, `TosChartTile`), while hovering the chart highlights the exact matching price row on the ladder in real time with zero React re-renders.
- **ToS Active Trader & Chain Polish:** Anchored Equity DOM fallback ticks (`equityAnchorSubCents`) to eliminate price-row drift on tick updates, rendered working equity orders and armed `OPTION_MARK` triggers directly on the DOM (including Cancel All), added commit-on-blur equity symbol editing with clean `Escape` cancel, persisted `StrikeLadder` view mode in `localStorage`, and enabled wheel-to-horizontal scroll on `ChainPanel` expirations.

### Execution Safety & Simultaneous Exit Coalescing
- **Coalesced Simultaneous Option Exit Triggers (`TriggerEngine`):** Multiple armed `EXIT` triggers on the same contract, account, and order style that cross on the same tick (e.g., stacked 1-contract stop-losses on a multi-contract position) now coalesce into a single closing order (`STC N×`) before submission, preventing duplicate close reservations, partial-lot rejections, and straggler contracts while preserving OCO sibling disarming, `firedOrderId` tracking, and `isStopLoss` semantics.
- **Post-Cancel & Replacement Closing-Order Reconciliation (`ExecutionEngine`):** Upserted cancelled broker orders directly into the broker order cache, threaded `replacingBrokerOrderId` through Path-B `walkOrder` and `smart_market_fallback` submits, and reconciled recent broker orders (`{ maxPages: 2 }`) alongside unmatched SQLite closing orders inside `refreshPositionsAfterCancel` when `availableQty` disagrees with cached working closes.
- **Equity Execution Hardening (`EquityExecutionEngine`):** Prevented `submitEquityOrder` and `flattenEquityPosition` from reporting success when reconciliation resolves to `NOT_FOUND_EXPIRED` or `REJECTED`, aborted stuck `RUNNING` sagas in `unlockSymbol`, normalized `hashEquityIntent` for `market`/`smart_chase`, and triggered immediate reconciliation on ambiguous broker errors.

### Silent Auto-Sync & Reliability
- **Bulletproof Silent Auto-Sync (`useCockpitWebSocket` & `createApp`):** Reconnecting WebSockets, waking background tabs, live feed gaps, and server sleep/stall events now silently reconcile positions, orders, and armed triggers in the background (with queued `forceRefresh` behind in-flight fetches) instead of displaying a sticky reconnect nag banner—surfacing a warning only if auto-sync genuinely fails to advance `lastPollSuccessMs` on a ready transport.
- **Connection, Preferences & Desktop Resilience:** Added monotonic `connectGen` guards to prevent duplicate WebSocket reconnect races, added `keepalive` preference flushing on `pagehide`/`beforeunload` with retry re-merging and `holdingsSortDir` persistence, formatted equity fill toasts cleanly, pruned cancelled equity orders from pending state, and hardened Electron desktop BFF stdout handling and mid-session crash reporting.

### Order Tickets, Holdings, Modals & Charts
- **Faster Active-Trader Workflow:** Stopped Holdings `Chart` from clobbering `QuickTicket`, auto-switched to the `Options` blade on option selections, added `QuickTicket` Escape draft revert, manual limit preservation, `-5t/Bid/Mid/Ask/+5t` pills, and safety-gated inline working-order walk/cancel controls; upgraded `EquityTicket` with L2 Bid/Ask depth, manual `marketHours` preservation, `Max` dollars accuracy, Sell `%` presets with estimated realized P&L, and single-owner `Mod+Enter` hotkey handling.
- **Holdings, Watchlist, Command Palette & Kill-Switch:** Added 1-click `DOM` launch, asc/desc sort toggle, safety-gated equity walk controls, and cancel mutexes in `HoldingsPanel`; synced Watchlist `1`–`6` hotkeys; added multi-token search, Open Positions, and quick-toggle commands to `CommandPalette`; made TopBar `SPX`/`VIX` chips clickable; and made Cancel-All always invoke the authoritative server kill-switch.
- **Modals, Triggers & Charts:** Fixed 1.5s focus-stealing/dropdown auto-closing in `SpreadBuilderModal`/`RollPositionModal`, fixed live candle right-edge drift with a floating `Live →` button, supported `BRK-B`/`^SPX` chart slot routing, added `Underlying $ | Option Mark $` basis toggling with presets and Enter-to-arm in `PriceTriggerPopover`, scoped `PortfolioGreeksFooter` delta to the active account (options + equities), added nearest-X hover in `ComboPayoffChart`, expanded Privacy Mode masking (account IDs and spread Greeks) and clickable Audit Log filter chips, and fixed the hidden `maxContractsPerOrder` control in `RiskSettingsPopover`.

## [0.2.9] — 2026-12-22

### Desktop Auto-Updates & UX
- **In-App "Update Ready — Restart & Update" Banner:** Wired `electron-updater` downloaded-update events over a main-frame loopback-validated IPC bridge (`desktop:update:*`) to a dismissible top banner (`DesktopUpdateBanner`) with Dark & Warm Paper theme parity, armed local trigger pause notice, retryable error state, and safe single-flight restart.
- **System Tray Update Controls & Safe Teardown:** Added **Check for Updates…** and **Restart to Install Update (vX.Y.Z)** actions to the Electron tray menu, gated macOS update readiness on native Squirrel.Mac signature verification with an upper-bound watchdog, and sequenced clean local BFF shutdown + single-instance lock release before `quitAndInstall` (with `autoInstallOnAppQuit` safety teardown on install errors).
- **Documentation:** Documented local-first GitHub Releases auto-update behavior, in-app/tray restart flow, and installer coverage across `README.md` and `docs/architecture.md`.

### Execution & Order UX
- **Non-Blocking 0DTE Risk Warnings:** Removed the blocking 0DTE acknowledgment checkbox requirement across `QuickTicket`, `TradeLadder`, `TosActiveTraderCell`, `SpreadBuilderModal`, Holdings quick-buy/direct-ladder actions, `RiskSettingsPopover`, and server guardrails (`guardrails.ts`, `executionEngine.ts`). 0DTE contracts and spreads continue to display non-blocking `0DTE` badges/warnings while all other safety gates (expired contracts, short-option policy, opening market/STO holds, crossed quotes, stale overnight RTH quotes, and contract caps) remain enforced.
- **Quieter In-Flight Contract Lock (`QuickTicket`):** Replaced the transient red `Contract has an in-flight order or active saga` footer error flash during normal order submits and SMART Chase walks with a disabled `Working…` button state, while keeping duplicate-order locking and surfacing explicit red alerts only when an order requires manual intervention (`NEEDS_MANUAL_INTERVENTION`).

## [0.2.8] — 2026-12-21

### UI & Editorial Controls
- **Custom Dropdowns & Default-Styling Removal (`CockpitSelect`):** Replaced all 11 native browser `<select>` elements across `HoldingsPanel`, `RiskSettingsPopover`, `EquityTicket`, `SpreadBuilderModal`, `TosLeftRail`, `TosActiveTraderCell`, and `TosChartTile` with a portal-rendered editorial dropdown (`CockpitSelect`) featuring viewport-aware auto-flip, per-size chevrons, Dark & Warm Paper theme parity, and full WAI-ARIA keyboard navigation.
- **Dropdown Arrow & Styling Polish:** Suppressed global cockpit hotkeys (`ArrowUp`/`ArrowDown`, `Cmd/Ctrl+K`) while dropdowns are focused or open, exempted dropdown portals from closing parent popovers, replaced native `<details>/<summary>` triangles with rotating Lucide chevrons, and added `color-scheme: dark`, custom thin scrollbars, `::selection`, and input appearance resets.

### Outside-RTH Index Options & Live GTH SMART Fills
- **Cboe GTH / Curb & All-Hours Coverage (`SPX`, `SPXW`, `XSP`, `VIX`, `VIXW`, `RUT`, `RUTW`):** Enabled buying, selling, multi-leg spreads, `Day (GFD)` / `GTC` selection (`QuickTicket` toggle + `GTH EXT` / `ALL-HRS` session badge), and live mark-anchored `SMART` Auto-Walk orders outside RTH with collar bounds, sell stub-floor protection, and adaptive GTH dwells — while continuing to block stale frozen RTH quotes (including multi-leg legs) and outside-RTH market orders.
- **Unified Session Routing & Broker Schema Support:** Centralized option session routing and 09:30 ET RTH-boundary gating in `@better-robinhood/shared` (`resolveOptionSessionRouting`), preserved `regular_curb_hours` when walking GTC extended orders during RTH, resolved nested `anyOf`/`oneOf` MCP `market_hours` schemas across single-leg and multi-leg tools, and expanded 24/5 overnight mark enrichment to 25 contracts / 30m with allowlisted extended-session interpolated fallback.

### Execution Fill Quality & Speed
- **Smart Protective Flatten (`smartProtective`):** Flattens now submit Step 1 right at live Touch to avoid immediate worse-than-touch slippage, escalating 1 tick through live touch after `180ms` RTH / `900ms` GTH only if unfilled — guarded by quote freshness, market-open checks, active-saga locks, `panicFloorSubCents`/`panicCeilingSubCents` pass-through, sell stub-floors, and a symmetric buy-side flash-ask cap.
- **Zero-RTT Post-Cancel Favorable NBBO Clamp:** Path-B cancel-then-replace hops for both options and equities clamp against fresh post-cancel NBBO so sells never undercut a rising bid and buys never overpay above a falling ask.
- **Faster Fill Settlement & MCP Token Efficiency:** Scoped `refreshAfterTrade` by asset class (`option` / `equity` / `both`, cutting post-trade calls by 40% with separate `optionPositionsLoaded` / `equityPositionsLoaded` trigger safety), wired `RateGovernor` into `EquityExecutionEngine`, added 1-token `watchFastFillSettlement` (`320ms`/`700ms`) for unconfirmed marketable orders and final SMART hops, calibrated Path-B Step-1 midpoint dwell (`+140ms` on 2–5 tick patient opens without native replace), tightened flatten cancel/convergence backoff (`80ms` start), accelerated working equity polling (`5s`), and logged HFR/book-size microstructure fields in order audit snapshots.

## [0.2.7] — 2026-12-21

### Execution & Order UX
- **Non-Blocking Wide Spread Warnings:** Converted wide bid/ask spread and overnight GTH mark-only alerts from blocking confirmation checkboxes to non-blocking amber warning banners across `QuickTicket`, `EquityTicket`, `TradeLadder` (docked static strip above the ladder header), `TosActiveTraderCell`, quick-buy/direct-ladder actions, and server guardrails (`guardrails.ts`, `equityGuardrails.ts`). All other safety gates (0DTE acknowledgment, crossed quotes, stale overnight RTH quotes, equity collar override, and zero-bid/ask market/SMART blocks) remain enforced.

## [0.2.6] — 2026-12-21

### Charting
- **Scale Price Chart Only:** Excluded overlay indicators (`VWAP`, `EMA 9`, `EMA 20`, `SMA 50`) and inactive `Candles`/`Area` series from right-axis price auto-scaling across both Desk and ToS Grid charts so price action fills the chart like TradingView's *Scale price chart only* mode.
- **Monday / Weekend & Holiday Intraday Candle Reliability:** Aligned equity and option intraday lookbacks to Robinhood MCP's wall-clock 5,000-bar cap (`getMaxSafeEquityLookbackMs`), anchored closed-session intraday queries (`15s`/`30s`/`1m`) to the last completed session close (including 04:00–20:00 ET extended data windows), ensured `pgCandleCache` convergence across all bounds, and kept Friday's cached `SPX` `15s`/`30s` bars visible right after Monday's 09:30 ET open.
- **Batch Resilience & Live Updates:** Isolated invalid/unknown symbols and index fallbacks in `getEquityHistoricals` (clamping dynamic index fallbacks to Robinhood's 1,500-bar cap), switched `/api/v1/charts/candles` to `Promise.allSettled` with stale-cache fallback, fixed live equity quote stitching freshness & session gating (`16:00 ET` equity RTH, RTH-only cash indexes, option-only `EXTENDED_CURB`), appended synthetic live bars across candle-bucket rollovers without tripping manual zoom locks, and kept overlay indicators synced to live ticks.
- **Option Contract Charts & Multi-Chart Sync:** Clamped non-GTH equity options to `regular` bounds before upstream calls (cutting 2× MCP traffic), relaxed sparse option mark stitching, matched option cache TTL to sub-minute intervals, suppressed stale overnight option marks on the client, cleared hidden `areaSeries` timestamps on `Candles` switch, reset intraday `VWAP` daily in `24_5` mode, aligned synced pan/zoom by timestamp across mixed bar densities, and synced double-click reset across tiles.
- **ToS Grid & Desk Chart Polish:** Added macOS trackpad horizontal pan and right-axis wheel zoom to `TosChartTile`, refreshed Volume/MACD histogram colors on Dark ↔ Warm Paper switches, added rate-limit retry recovery, `4h`/`12h` auto-refresh, `visibilitychange` catch-up, pinned clickable chart error badges, `BRK-B` ticker normalization, and filtered `OPTION_MARK` triggers and non-active accounts out of underlying chart overlays.

### Execution, Safety & UI Polish
- **Equity Execution Hardening:** Aborted active `EquityExecutionEngine` SMART chase loops on logout, guarded `submitEquityOrder` during `startupReconciling`, enforced Cancel-All/Flatten kill-switch preemption across reconciling submits and SMART-chase replacement hops, added `equityExecutionEngine.reconcileOnStartup()` to `/oauth/callback`, disarmed equity triggers *before* cancelling resting orders during flatten (with failure warnings), returned non-200 error status on failed equity flattens, tightened `parseToolResult()` deterministic-reject matching, and enabled 500ms trigger polling for extended/24-hour equity triggers.
- **Order Tickets, State & Formatting:** Checked equity flatten failures and `alreadyFlat` covered calls across `useOrderActions` and `TosActiveTraderCell`, cleared stale cross-symbol Level 2 rows and enforced `ARMED_HOLD` tick rounding + Share-mode switching in `EquityTicket`, prevented high-frequency `QUOTE_DELTA` frames from dropping full HTTP snapshot resyncs while preserving `ORDER_STATE_DELTA` monotonicity, preserved 4-decimal sub-$1.00 equity pricing (`formatSubCentsDisplay`/`formatSubCentsPlain`), fixed Stock-mode `Orders: 0/0` telemetry, and moved `role="dialog"` onto the inner `FlattenAllModal` card for Warm Paper theme.
- **UX/UI Polish:** Fixed narrow-width Gamma/Delta column collisions and added crisp center-strike framing in `StrikeLadder`, replaced clipped 3-letter watchlist badges with clean editorial monograms in `TickerLogo` / `WatchlistPane`, refined `TopBar` hierarchy, scrollbars, focus rings, and Warm Paper contrast tokens.
- **Desktop, Docs & Release Hygiene:** Awaited `downloadPromise` in Electron's auto-updater to prevent unhandled rejections, disabled `GrantFileProtocolExtraPrivileges` Electron fuse, added tag-to-`package.json` version parity checks to the desktop release workflow, clarified local-OCO/sleep behavior and Linux x64 / local macOS build notes in `README.md`, and cleaned up public CI job naming.

## [0.2.5] — 2026-12-21

### Performance
- Eliminated idle CSS/SVG GPU animations, 118+ permanent `will-change` layers, and linear Paper-theme attribute selectors (`cockpit.css` and chart/gauge/button components).
- Virtualized ToS Active Trader option and equity DOM ladders, delegated `TradeLadder` row handlers, and split `StrikeLadder` cells/rows to cut DOM nodes and event listeners by 60–94%.
- Replaced hot-path `toLocaleString` calls with pure-integer and cached formatters; added scoped `React.memo` comparators and minute-quantized `serverNowMs` across `TopBar`, `ChainPanel`, `QuickTicket`, `EquityTicket`, `HoldingsPanel`, `TradeLadder`, and `TosActiveTraderCell`.
- Lazy-created chart indicator series (`area`, `EMA`, `SMA`, `VWAP`), paused chart/ticker updates when browser tabs are hidden with `visibilitychange` catch-up, and lazy-loaded `EquityTicket` and `FlattenAllModal`.
- Added SQLite prepared statements, invalidation-backed caches with `priceTriggersVersion` delta suppression, and identity-preserving quote deltas on both server and client.

### Fixed
- Stabilized TopBar `FreshnessTicker` width (`min-w-[3ch]`) and scoped button transitions to visual properties (`background-color`, `border-color`, `color`, `scale`) to prevent resize layout jitter.
- Made E2E TopBar overlap verification atomic and equity-ticket session E2E deterministic across market hours.
- Added a `Reload Page` action and reverse-proxy session-expired copy to the unauthorized gate.

## [0.2.4] — 2026-12-19

### Removed
- **Discord membership control plane:** Deleted `packages/control-plane` (Discord OAuth2, Ed25519 entitlement JWTs, R2 release feed), the local `EntitlementManager`, `/api/v1/entitlement/*` routes, `/internal/entitlement-token`, and Exit-Only membership gating. Better Robinhood is now a fully local app with no backend.
- **External logo proxy:** Removed `/api/v1/logos/:symbol`, `RH_LOGO_API_URL`, and the `logoApiUrl` build-config field. Ticker badges render as local monograms with zero network requests.

### Security
- Packaged desktop builds strip `RH_*` overrides case-insensitively (Windows) and always strip Node/TLS/proxy/loader injection variables (`NODE_OPTIONS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `NODE_EXTRA_CA_CERTS`, `OPENSSL_CONF`, `HTTP(S)_PROXY`, `LD_PRELOAD`, `DYLD_*`, …) from the local BFF child.
- Removed the macOS `disable-library-validation` entitlement; added `will-redirect` navigation guard, loopback-validated READY IPC URLs, and a default-deny Electron permission handler (notifications only).
- `safeStorage` stdin hand-off now fails closed (sealed key lock) instead of downgrading token custody.

### Fixed (trading safety)
- Multi-leg spreads: close-quantity, expiry, contract/saga lock, kill-switch and collateral checks across every leg; `BTC` no longer counts as covering `STO`.
- Equities: duplicate-order race in limit walks, OCO double execution on ambiguous submits, kill-switch preemption, `expired`/`voided` state mapping, sub-penny tick math, and READ-ONLY flatten safety.
- UI: Price Ladder, Spread Builder, Roll, Quick Ticket, Equity Ticket, Holdings and ToS Grid now honor `SAFE` / `ARMED_HOLD` modes, with mandatory holds on `STO`, opening `MKT`, and Flatten; cross-account state is cleared on account switch; Privacy Mode masks quantities, notionals and account numbers in modals, toasts and desktop alerts.

### Tooling
- Added Biome lint (`npm run lint`) as a required CI step.
- Added Linux `AppImage` and `.deb` desktop packaging (`linux-x64`), cross-platform runtime staging (`--os`/`--cpu`/`--libc`), Linux-hosted Windows cross-packaging, and self-hosted Apple Silicon dual-arch (`arm64` + `x64`) releases.
- Linux auto-update slugs (`linux-x64`, `linux-arm64`) and ±20% jitter on update checks.

## [0.2.3] — 2026-12-19

- **Options SMART Chase Pricing & Fill Speed:** Eliminated intermediate tick-rounding stalls in `computeLiveSmartChaseTarget` so resting orders inside live touch always step forward instead of idling for a dwell cycle; calibrated order-book imbalance nudges (2-tick advance on extreme `>0.70` adverse imbalance on wide `>=6`-tick spreads; tighter `55%` Step-1 HFR cap on strongly favorable wide opens for deeper midpoint price improvement); switched post-touch market-fallback dwell to the fast `<=110ms` touch-verify schedule.
- **Equity (Shares) SMART Chase & Lane 0 Speed Parity:** Routed equity quote refreshes and position refreshes onto `RequestLane.URGENT_TRADING`, added `getEquityOrderById` for targeted single-order lookups, upgraded equity SMART Chase to cross 1-tick ($0.01) spreads directly to touch in 1 RTT, added `RateGovernor` urgent saga protection, parallelized order status + live NBBO checks, added partial-fill momentum grace, adaptive RTT-credited dwell, slippage collar, monotonic non-backwards guard, adaptive cancel-confirmation polling, parallel flatten quote+position refresh, and accurate multi-leg VWAP fill telemetry.

## [0.2.2] — 2026-12-18

- **Execution & Financial Safety Hardening:** Threaded deterministic `refId` from equity triggers into `flattenEquityPosition` for crash-safe OCO recovery, added SQLite `FLATTEN` saga locks and parallel open-sell cancels for equities, deferred equity trigger disarming until flatten succeeds, enforced `ACCOUNT_MISMATCH` on option `cancel`/`walk` routes, wired real Eastern-day `dailyOpenNotionalUsedCents` into snapshots & execution, made equity SMART chase abortable via `Clock`, fetched fresh open broker orders in `cancelAllEquityOrders`, respected `ackWideSpread` on equity walks, and canonicalized `hashEquityIntent`.
- **Desktop, BFF & Supply-Chain Security:** Upgraded `@fastify/static` (`^11.0.0`) and `electron-updater` (patching high-severity advisories), delivered `safeStorage` master key over a private stdin pipe instead of child env, blocked upstream SVG on `/api/v1/logos/:symbol` with sandbox CSP, added strict CSP to OAuth denial HTML, removed `discord.com` from Electron external allowlist and omitted `fake-robinhood-mcp` from packaged desktop bundles, SHA-pinned all GitHub Actions, added explicit `permissions: contents: read` to CI, included update manifests & `.blockmap` in `SHA256SUMS.txt`, and blocked non-tag release overwrites.
- **Performance & Fail-Closed Defaults:** Minute-bucket cached `getEasternParts` to eliminate per-500ms `Intl.DateTimeFormat` churn, isolated background reconciliation errors via `Promise.allSettled`, fail-closed `EquityTicket.hasPlaceEquityCap` and `TradeLadder.isAccountTradable`, paused hidden L2 polling, fixed Keychain tie-break precedence & transient HTTP 400 refresh handling, and aligned root/desktop versions.

## [0.2.1] — 2026-12-18

- **Public App (No Discord Gate):** Removed the "Continue with Discord" membership sign-in screen and disabled Discord entitlement gating in packaged desktop releases so anyone can open and connect directly to Robinhood MCP.
- **Emerald Ignition Boot Animation:** Added an instant animated launch screen in Electron (opens immediately while the local BFF starts) and a matching Web SPA ignition reveal with animated candlesticks, laser momentum curve, rotating HUD rings, and holographic split-feather emblem.
- **Zero-Shift Pane Switchers & Pane Keyboard Shortcuts:** Locked `[Chain | Ladder]`, `[Options | Shares]`, Holdings tabs, and Theme toggle to pixel-stable geometry with zero layout shift; added single-key pane shortcuts (`V` Chain/Ladder, `E` Options/Shares, `O/W/Q/H` Holdings tabs, `D` Audit Ledger, `T` Theme) with inline keycap hints, TopBar `?` trigger, and a 4-section Keyboard Shortcuts Guide.

## [0.2.0] — 2026-12-18

- **Full Shares (Equities) Trading Support:** Buy/Sell Market, Limit, SMART Midpoint Chase, Stop, and Stop-Limit orders across the Desk `Options | Shares` blade, ToS Grid Stock Active Trader DOM, and Holdings `Equities` tab — including whole & fractional shares / `$` notional sizing, SEC Rule 612 sub-dollar `$0.0001` ticks, Regular + Extended (`07:00–20:00 ET`) + 24-Hour Market sessions, covered-call collateral protection, and local equity price triggers.
- **Flatten All Confirmation Modal:** `Flatten All` now liquidates **all** open option AND stock positions (closing short options first to release covered-call collateral), gated behind an explicit confirmation warning modal summarizing every position.
- **Apple Developer Signed & Notarized macOS Builds:** Signed macOS Apple Silicon & Intel `.dmg` installers with Apple Developer ID + stapled notarization tickets and automatic in-app updates, plus stable versionless download links (`Better-Robinhood-mac-Apple-Silicon.dmg`, `Better-Robinhood-mac-Intel.dmg`, `Better-Robinhood-Windows.exe`).
- Harden live quote freshness, overnight GTH safety, and adaptive background polling (`#1`).
- Overhaul README with hero banner, live UI screenshots, animated demo, keyboard shortcuts cheat sheet, Mermaid architecture diagram, FAQ, roadmap, and Star History tracking.
- Add community health files (`SECURITY.md`, `CONTRIBUTING.md`, `CHANGELOG.md`, `CODE_OF_CONDUCT.md`), structured GitHub issue/PR templates, and automatic release notes categorization.

## [0.1.5] — 2026-12-18

- **OS `safeStorage` Credential Encryption:** Store Robinhood OAuth tokens encrypted using OS Keychain / Credential Manager via Electron `safeStorage` (with AES-256-GCM fallback).
- **1-Click Roll Position Modal:** Roll existing option positions to new strikes/expirations directly from the holdings exit bar.
- **Chart Double-Click Reset:** Double-click price/time scales to snap charts back to auto-fit.
- **Desktop Fill Alerts:** Native OS notifications for order fills and rejections.
- **Execution Audit Trail CSV Export:** Export full order & execution audit records directly to CSV.

## [0.1.4] — 2026-12-18

- **Guided 4-Step Setup Wizard:** Live-checked Setup Guide modal with Agentic account switcher, LIVE 2-step enablement, and Day-1 troubleshooting.
- **Privacy Mode (`Shift+P`):** Mask Net Liq, Option BP, account IDs, dollar P&L, and position sizes across the entire workstation.
- **Copy Redacted Diagnostics:** One-click zero-PII diagnostics export in TopBar Tools menu.
- **UX & Error Polish:** Fix narrow Active Trader header clipping, add Retry / Switch-to-5m empty chart actions, expandable Desk Feed rejection rows, and control-plane `/downloads` quickstart.

## [0.1.3] — 2026-12-18

- **Better Robinhood Rebrand:** Shipped official emerald split-feather logo, macOS `.icns`, Windows `.ico`, tray icons, and updated window/app titles.
- **15m Equity Candles Sync:** Improved intraday candle alignment across Desk and ToS Grid charts.

## [0.1.2] — 2026-12-18

- **Trailing-Stop TP/SL & OCO Brackets:** Expanded local server-side trigger engine with trailing-stop exits and atomic SQLite single-fire locks.
- **Execution & Flatten Hardening:** Hardened SMART midpoint chase, partial fill reconciliation, and Flatten All safety paths.
- **Multi-Chart & Active Trader Sync:** Tightened Desk and ToS Flexible Grid quote deltas and ladder rendering.

## [0.1.1] — 2026-12-18

- **Public GitHub Releases Auto-Updater:** Added multi-arch `latest-mac.yml` (Apple Silicon & Intel) and `latest.yml` (Windows x64) auto-update feeds directly from GitHub Releases.
- Silenced `/healthz` log spam in the local BFF.

## [0.1.0] — 2026-12-18

- **Initial Public Release:** Open-core local-first desktop options workstation for official Robinhood MCP (`macOS arm64/x64` `.dmg` and `Windows x64` `.exe` installers with `SHA256SUMS.txt`).
- Bundled staged desktop runtime dependencies in `extraResources` with automated packaged-app smoke tests.
