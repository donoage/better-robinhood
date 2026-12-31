import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  isGthCurbEligibleSymbol,
  resolveIndexQuoteSymbol,
  SUBCENTS_PER_DOLLAR,
  type ChainSnapshot,
  type CockpitSnapshot,
  type OptionAction,
  type OptionContractQuote,
  type OrderExecutionType,
} from '@better-robinhood/shared';
import { ChevronLeft, ChevronRight, Loader2, Zap } from 'lucide-react';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { computeExpectedMoveSubCents } from '../lib/chartsAndAnalytics';
import {
  formatClockTime,
  formatDteBadge,
  formatExpShort,
  formatPct,
  GTH_MARK_BADGE_LABEL,
  GTH_MARK_TOOLTIP_LABEL,
} from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';
import {
  StrikeLadder,
  type ChainViewMode,
  type LoadedTicketSelection,
  type StrikeRadius,
} from './StrikeLadder';

export const PINNED_WATCHLIST = ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'IWM'] as const;

export interface ChainPanelProps {
  snapshot: CockpitSnapshot | null;
  activeChain?: ChainSnapshot | null;
  heldQtyByOptionId?: ReadonlyMap<string, number>;
  safetyMode: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isLiveMode: boolean;
  isChainLoading: boolean;
  directFireEnabled: boolean;
  selectedQuote: OptionContractQuote | null;
  pendingSymbol?: string | null;
  pendingExpiration?: string | null;
  focusedStrikeIndex: number;
  strikeRadius: StrikeRadius;
  ticketQty?: number;
  orderType?: OrderExecutionType;
  isFlatteningAll?: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  lockedOptionIds?: ReadonlySet<string>;
  flattenLockedOptionIds?: ReadonlySet<string>;
  onSelectExpiration: (expiration: string) => void;
  onChangeStrikeRadius: (radius: StrikeRadius) => void;
  onToggleDirectFire: () => void;
  onFocusStrikeIndex: (idx: number) => void;
  onSelectContract: (selection: LoadedTicketSelection) => void;
  onDirectLadderOrder: (quote: OptionContractQuote, action: OptionAction) => Promise<void>;
  onFlattenAllPositions?: () => Promise<void>;
  onFlattenContract?: (quote: OptionContractQuote, heldQty: number) => Promise<void>;
  onSwitchToLadder?: () => void;
  onPreloadLadder?: () => void;
  isActive?: boolean;
}

export function computeChainDirectFireState(params: {
  snapshot: Pick<CockpitSnapshot, 'accounts' | 'activeAccountNumber'> | null;
  isLiveMode: boolean;
  safetyMode: ExecutionSafetyMode;
  directFireEnabled: boolean;
}): {
  isAccountTradable: boolean;
  canArmDirectFire: boolean;
  effectiveDirectFire: boolean;
} {
  const activeAcct = params.snapshot?.activeAccountNumber
    ? (params.snapshot.accounts.find(
        (a) => a.accountNumber === params.snapshot?.activeAccountNumber,
      ) ?? null)
    : null;
  const isAccountTradable = Boolean(activeAcct?.agenticAllowed);
  const canArmDirectFire =
    params.isLiveMode && isAccountTradable && params.safetyMode !== 'SAFE';
  return {
    isAccountTradable,
    canArmDirectFire,
    effectiveDirectFire: params.directFireEnabled && canArmDirectFire,
  };
}

export const ChainPanel = React.memo<ChainPanelProps>(
  ({
    snapshot,
    activeChain,
    heldQtyByOptionId,
    safetyMode,
    isFrozenQuotes,
    isLiveMode,
    isChainLoading,
    directFireEnabled,
    selectedQuote,
    pendingSymbol = null,
    pendingExpiration = null,
    focusedStrikeIndex,
    strikeRadius,
    ticketQty = 1,
    orderType = 'smart_chase',
    isFlatteningAll = false,
    flatteningOptionIds,
    lockedOptionIds,
    flattenLockedOptionIds,
    onSelectExpiration,
    onChangeStrikeRadius,
    onToggleDirectFire,
    onFocusStrikeIndex,
    onSelectContract,
    onDirectLadderOrder,
    onFlattenAllPositions,
    onFlattenContract,
    onSwitchToLadder,
    onPreloadLadder,
    isActive = true,
  }) => {
    const [viewMode, setViewMode] = useState<ChainViewMode>(() => {
      try {
        const saved = window.localStorage.getItem('rh_chain_view_mode_v1');
        if (saved === 'straddle' || saved === 'calls' || saved === 'puts') return saved;
      } catch {
        // ignore storage errors
      }
      return 'straddle';
    });
    useEffect(() => {
      try {
        window.localStorage.setItem('rh_chain_view_mode_v1', viewMode);
      } catch {
        // ignore storage errors
      }
    }, [viewMode]);
    const toolbarRef = useRef<HTMLDivElement | null>(null);
    const expScrollRef = useRef<HTMLDivElement | null>(null);
    const [isNarrowToolbar, setIsNarrowToolbar] = useState(false);
    const [canScrollExpLeft, setCanScrollExpLeft] = useState(false);
    const [canScrollExpRight, setCanScrollExpRight] = useState(false);

    const chain = activeChain !== undefined ? activeChain : (snapshot?.activeChain ?? null);
    const activeSymbol = chain?.symbol ?? 'SPY';
    const loadedExpiration = chain?.selectedExpiration ?? null;
    const displayedExpiration = pendingExpiration ?? loadedExpiration;
    const dteRefMs = snapshot?.serverNowMs
      ? Math.floor(snapshot.serverNowMs / 60_000) * 60_000
      : Date.now();
    const activeAccountNumber = snapshot?.activeAccountNumber ?? null;
    const { isAccountTradable, canArmDirectFire, effectiveDirectFire } = useMemo(
      () =>
        computeChainDirectFireState({
          snapshot,
          isLiveMode,
          safetyMode,
          directFireEnabled,
        }),
      [snapshot, isLiveMode, safetyMode, directFireEnabled],
    );

    const isSwitchingSymbol =
      isChainLoading &&
      Boolean(pendingSymbol) &&
      resolveIndexQuoteSymbol(pendingSymbol!) !== resolveIndexQuoteSymbol(activeSymbol);
    const isSwitchingExpiration =
      isChainLoading &&
      Boolean(pendingExpiration) &&
      pendingExpiration !== loadedExpiration;
    const isStaleTransition = isSwitchingSymbol || isSwitchingExpiration;

    const loadingStatusLabel = useMemo(() => {
      if (isSwitchingSymbol && pendingSymbol) {
        return `Loading ${pendingSymbol.toUpperCase()}…`;
      }
      if (isSwitchingExpiration && pendingExpiration) {
        const dte = computeDte(pendingExpiration, dteRefMs);
        const expText = dte <= 1 ? formatDteBadge(dte) : formatExpShort(pendingExpiration);
        return `Loading ${expText}…`;
      }
      return null;
    }, [isSwitchingSymbol, pendingSymbol, isSwitchingExpiration, pendingExpiration, dteRefMs]);

    // Expirations where the user currently holds a position in the active symbol -> green dot •
    const normActiveSymbol = resolveIndexQuoteSymbol(activeSymbol);
    const heldExpirations = useMemo(() => {
      const set = new Set<string>();
      for (const p of snapshot?.optionPositions ?? []) {
        if (
          (!activeAccountNumber || p.accountNumber === activeAccountNumber) &&
          p.quantity > 0 &&
          resolveIndexQuoteSymbol(p.symbol) === normActiveSymbol
        ) {
          set.add(p.expirationDate);
        }
      }
      return set;
    }, [snapshot?.optionPositions, activeAccountNumber, normActiveSymbol]);

    const { openOptionPositionCount, openEquityPositionCount, tradableOptionIds, derivedHeldQtyByOptionId } = useMemo(() => {
      const ids = new Set<string>();
      const heldMap = new Map<string, number>();
      let count = 0;
      for (const p of snapshot?.optionPositions ?? []) {
        if (activeAccountNumber && p.accountNumber !== activeAccountNumber) continue;
        if (p.quantity <= 0) continue;
        const signed = p.positionType === 'long' ? p.quantity : -p.quantity;
        heldMap.set(p.optionId, (heldMap.get(p.optionId) ?? 0) + signed);
        if (p.tradable) {
          count += 1;
          ids.add(p.optionId);
        }
      }
      let eqCount = 0;
      for (const eq of snapshot?.equityPositions ?? []) {
        if (activeAccountNumber && eq.accountNumber !== activeAccountNumber) continue;
        if (eq.quantity > 0 && eq.tradable) {
          eqCount += 1;
        }
      }
      return {
        openOptionPositionCount: count,
        openEquityPositionCount: eqCount,
        tradableOptionIds: ids,
        derivedHeldQtyByOptionId: heldMap,
      };
    }, [snapshot?.optionPositions, snapshot?.equityPositions, activeAccountNumber]);

    const openTotalPositionCount = openOptionPositionCount + openEquityPositionCount;
    const effectiveHeldQtyByOptionId = heldQtyByOptionId ?? derivedHeldQtyByOptionId;

    const chainFlatAllDisabled =
      !isLiveMode ||
      safetyMode === 'SAFE' ||
      isFrozenQuotes ||
      isFlatteningAll ||
      openTotalPositionCount === 0;
    const chainFlatAllDisabledTitle = isFlatteningAll
      ? 'Closing open positions…'
      : !isLiveMode
        ? 'Switch from READ-ONLY to LIVE to Close All'
        : safetyMode === 'SAFE'
          ? 'ARM execution in top bar to Close All (300ms hold)'
          : isFrozenQuotes
            ? 'Quotes FROZEN — refresh before closing'
            : 'No tradable open option or stock positions';

    const visibleExpirations = useMemo(() => chain?.expirations ?? [], [chain?.expirations]);

    const updateExpScrollButtons = useCallback(() => {
      const el = expScrollRef.current;
      if (!el) return;
      const maxScroll = el.scrollWidth - el.clientWidth;
      setCanScrollExpLeft(el.scrollLeft > 4);
      setCanScrollExpRight(maxScroll - el.scrollLeft > 4);
    }, []);

    useEffect(() => {
      const bar = toolbarRef.current;
      if (!bar) return;
      const syncWidth = (w: number) => {
        if (w > 0) setIsNarrowToolbar(w < 980);
      };
      syncWidth(bar.clientWidth);
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver((entries) => {
        const w = entries[0]?.contentRect?.width ?? bar.clientWidth;
        syncWidth(w);
      });
      ro.observe(bar);
      return () => ro.disconnect();
    }, []);

    useEffect(() => {
      updateExpScrollButtons();
      const el = expScrollRef.current;
      if (!el) return;
      const onScroll = () => updateExpScrollButtons();
      el.addEventListener('scroll', onScroll, { passive: true });
      const ro =
        typeof ResizeObserver !== 'undefined'
          ? new ResizeObserver(() => updateExpScrollButtons())
          : null;
      ro?.observe(el);
      return () => {
        el.removeEventListener('scroll', onScroll);
        ro?.disconnect();
      };
    }, [visibleExpirations, isNarrowToolbar, updateExpScrollButtons]);

    useEffect(() => {
      const el = expScrollRef.current;
      if (!el || !displayedExpiration) return;
      const activeBtn = el.querySelector<HTMLButtonElement>(
        `[data-exp="${CSS.escape(displayedExpiration)}"]`,
      );
      if (!activeBtn) return;
      const btnLeft = activeBtn.offsetLeft;
      const btnRight = btnLeft + activeBtn.offsetWidth;
      if (btnLeft < el.scrollLeft) {
        el.scrollTo({ left: Math.max(0, btnLeft - 12), behavior: 'smooth' });
      } else if (btnRight > el.scrollLeft + el.clientWidth) {
        el.scrollTo({ left: btnRight - el.clientWidth + 12, behavior: 'smooth' });
      }
    }, [displayedExpiration]);

    const scrollExpirationsBy = useCallback((deltaPx: number) => {
      expScrollRef.current?.scrollBy({ left: deltaPx, behavior: 'smooth' });
    }, []);

    // Native non-passive wheel listener so vertical wheel smoothly scrolls expirations without passive console errors
    useEffect(() => {
      const el = expScrollRef.current;
      if (!el) return;
      const onWheel = (e: WheelEvent) => {
        if (el.scrollWidth <= el.clientWidth) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          if (e.cancelable) e.preventDefault();
          el.scrollLeft += e.deltaY;
        }
      };
      el.addEventListener('wheel', onWheel, { passive: false });
      return () => el.removeEventListener('wheel', onWheel);
    }, []);

    const upUnderlying = (chain?.underlyingChangePct ?? 0) >= 0;
    const expectedMove = useMemo(
      () =>
        chain
          ? computeExpectedMoveSubCents(chain.strikes, chain.underlyingPriceSubCents)
          : null,
      [chain],
    );
    const modeTag =
      orderType === 'smart_chase' ? 'SMART' : orderType === 'market' ? 'MKT' : 'LIMIT';

    const chainFilterControls = (
      <>
        <div className="flex items-center bg-[#181A1E] border border-white/[0.075] rounded p-0.5 text-compact">
          {(
            [
              { id: 'straddle', label: 'Both', tip: 'Show Calls and Puts side by side' },
              { id: 'calls', label: 'Calls', tip: 'Show Calls only' },
              { id: 'puts', label: 'Puts', tip: 'Show Puts only' },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              title={m.tip}
              onClick={() => setViewMode(m.id)}
              className={`px-1.5 py-px rounded font-semibold transition-colors ${
                viewMode === m.id
                  ? 'bg-white/[0.14] text-[#E8EAEE]'
                  : 'text-[#8F95A0] hover:text-[#E8EAEE]'
              }`}
            >
              {m.label}
            </button>
          ))}
        </div>

        <div
          role="group"
          aria-label="Strike chain depth"
          title="Number of strikes shown above and below ATM"
          className="flex items-center bg-[#181A1E] border border-white/[0.075] rounded p-0.5 text-compact font-mono-num"
        >
          {([6, 12, 20, 50] as const).map((r) => (
            <button
              key={r}
              type="button"
              onClick={() => onChangeStrikeRadius(r)}
              title={
                r === 50
                  ? 'Show full option chain (up to 100+ strikes)'
                  : `Show ±${r} strikes around ATM`
              }
              className={`px-1 py-px rounded font-semibold transition-colors ${
                strikeRadius === r
                  ? 'bg-white/[0.14] text-[#E8EAEE]'
                  : 'text-[#8F95A0] hover:text-[#E8EAEE]'
              }`}
            >
              {r === 50 ? 'All' : `±${r}`}
            </button>
          ))}
        </div>
      </>
    );

    const chainActionControls = (
      <>
        <button
          type="button"
          disabled={!canArmDirectFire}
          onClick={onToggleDirectFire}
          title={
            !canArmDirectFire
              ? !isAccountTradable
                ? 'Active account is read-only — switch to an Agentic account to enable Direct Fire'
                : 'Switch to LIVE and ARM execution in top bar to enable instant Direct Fire from chain Bid/Ask cells'
              : effectiveDirectFire
                ? 'Direct Fire ACTIVE — clicking Bid/Ask in chain sends orders directly (click to disable)'
                : 'Enable Direct Fire: click Bid/Ask in chain to send order immediately instead of loading ticket (STO & opening MKT always require Hold 220ms)'
          }
          className={`h-[22px] px-1.5 rounded border font-mono-num text-compact font-bold inline-flex items-center gap-0.5 whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
            effectiveDirectFire
              ? 'bg-[#D4A14B]/18 border-[#D4A14B]/65 text-[#D4A14B]'
              : 'bg-[#181A1E] border-white/[0.08] text-[#8F95A0] hover:border-white/[0.16] hover:text-[#E8EAEE]'
          }`}
        >
          <Zap className={`w-2.5 h-2.5 ${effectiveDirectFire ? 'text-[#D4A14B]' : ''}`} />
          <span>Direct Fire</span>
        </button>

        {openTotalPositionCount > 0 && onFlattenAllPositions && (
          <HoldConfirmButton
            mode={safetyMode}
            tone="crimson"
            size="xs"
            holdDurationMs={300}
            requireHoldEvenWhenOneClick={true}
            disabled={chainFlatAllDisabled}
            disabledTitle={chainFlatAllDisabledTitle}
            holdHint={`Hold 300ms to review & close all ${openOptionPositionCount} option + ${openEquityPositionCount} stock position${openTotalPositionCount === 1 ? '' : 's'}`}
            label={
              <span className="inline-flex items-center gap-0.5 font-mono-num font-bold text-compact tracking-tight">
                <Zap className="w-2.5 h-2.5 shrink-0" />
                <span>
                  Close<span className="hidden @[480px]:inline"> All</span> ({openTotalPositionCount})
                </span>
              </span>
            }
            confirmLabel={`Close All (${openTotalPositionCount})`}
            executingLabel="Closing…"
            onExecute={onFlattenAllPositions}
            className={`!h-[22px] !px-1.5 shrink-0 ${
              chainFlatAllDisabled
                ? '!text-[#DE6E62]/55 !border-[#D1594D]/25'
                : '!bg-[#D1594D]/18 !border-[#D1594D]/55 !text-[#DE6E62] hover:!bg-[#D1594D]/28 hover:!text-white'
            }`}
            dataTestId="chain-flatten-all-btn"
          />
        )}
      </>
    );

    return (
      <section
        aria-label="Option Chain Ladder"
        className="@container relative h-full w-full flex flex-col cockpit-panel !border-0 !rounded-none !shadow-none bg-[#141517] overflow-hidden"
      >
        {/* Thin Monochrome Top Shimmer Line during SWR Chain Refresh */}
        {isChainLoading && (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-0 inset-x-0 h-[2px] z-20 overflow-hidden bg-white/[0.08]"
          >
            <div className="h-full w-full bg-gradient-to-r from-transparent via-[#E8EAEE]/80 to-transparent animate-pulse" />
          </div>
        )}

        {/* Chain Toolbar: Row 1 = View Mode + Ticker/Spot (+ controls when wide); Row 2 = Dedicated Full-Width DTE/Expiration Strip; Row 3 (narrow) = Filter & Action Controls */}
        <div
          ref={toolbarRef}
          className="shrink-0 bg-[#141517] border-b border-white/[0.075] flex flex-col"
        >
          {/* Row 1: Fixed-position Chain|Ladder Switcher (zero layout shift vs TradeLadder) + Symbol Badge */}
          <div className="px-2 min-h-[36px] py-1.5 flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 min-w-0">
            <div className="flex items-center gap-1.5 min-w-0">
              {onSwitchToLadder && (
                <div
                  role="group"
                  aria-label="Left pane view mode"
                  title="Switch left pane between Option Chain and Price Ladder (Press V)"
                  className="inline-flex items-center bg-[#181A1E] border border-white/[0.08] rounded-md p-0.5 font-display text-compact shrink-0"
                >
                  <button
                    type="button"
                    data-testid={isActive ? 'left-pane-chain' : undefined}
                    aria-pressed={true}
                    className="h-5 w-[52px] rounded inline-flex items-center justify-center bg-[#E8EAEE] text-[#111214] font-semibold"
                  >
                    Chain
                  </button>
                  <button
                    type="button"
                    data-testid={isActive ? 'left-pane-ladder' : undefined}
                    aria-pressed={false}
                    onMouseEnter={onPreloadLadder}
                    onFocus={onPreloadLadder}
                    onClick={onSwitchToLadder}
                    title="Switch to Active Trader Price Ladder (V)"
                    className="h-5 w-[56px] rounded inline-flex items-center justify-center text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06] font-semibold transition-colors"
                  >
                    Ladder
                  </button>
                  <kbd
                    aria-hidden="true"
                    className="ml-0.5 mr-0.5 px-1 h-4 inline-flex items-center justify-center rounded bg-white/[0.05] border border-white/[0.08] font-mono-num text-[9px] text-[#7D8492]"
                  >
                    V
                  </kbd>
                </div>
              )}
              {/* Active Symbol & Live Spot Pill + Live Quote Freshness Dot */}
              <div className="flex items-center gap-1 min-w-0 shrink-0">
                <span
                  data-testid="chain-freshness-dot"
                  title={
                    isFrozenQuotes
                      ? 'Option chain quotes FROZEN — refresh before routing'
                      : isChainLoading
                        ? 'Refreshing live option chain quotes…'
                        : chain?.asOfMs
                          ? `Live option quotes updated ${formatClockTime(chain.asOfMs)}`
                          : 'Waiting for live option chain quotes'
                  }
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    isFrozenQuotes
                      ? 'bg-[#D1594D]'
                      : isChainLoading
                        ? 'bg-[#D4A14B] animate-pulse'
                        : chain
                          ? 'bg-[#26A69A]'
                          : 'bg-[#646A75]'
                  }`}
                />
                <div className="flex items-center gap-1.5 shrink-0">
                  <TickerLogo symbol={activeSymbol} size={17} />
                  <div className="flex items-baseline gap-1 shrink-0">
                    <span className="font-display text-xs font-bold tracking-wide text-[#E8EAEE]">
                      {activeSymbol}
                    </span>
                    {chain && (
                      <>
                        <span className="font-mono-num text-xs font-bold text-[#E8EAEE]">
                          ${(chain.underlyingPriceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
                        </span>
                        <span
                          className={`font-mono-num text-data font-semibold ${
                            upUnderlying ? 'text-[#26A69A]' : 'text-[#D1594D]'
                          }`}
                        >
                          {formatPct(chain.underlyingChangePct, true, 2)}
                        </span>
                      </>
                    )}
                  </div>
                  {snapshot?.marketSession === 'EXTENDED_CURB' ? (() => {
                    const isCurb = Boolean(snapshot.marketSessionLabel?.includes('Curb'));
                    const hasOvernightMarkOnly = Boolean(
                      chain?.strikes.some(
                        (row) =>
                          (row.call?.overnightMarkOnly && !row.call?.overnightStaleRth) ||
                          (row.put?.overnightMarkOnly && !row.put?.overnightStaleRth),
                      ),
                    );
                    const hasOvernightStaleRth =
                      !hasOvernightMarkOnly &&
                      Boolean(
                        chain?.strikes.some(
                          (row) => row.call?.overnightStaleRth || row.put?.overnightStaleRth,
                        ),
                      );
                    const badgeText = hasOvernightMarkOnly
                      ? GTH_MARK_BADGE_LABEL
                      : hasOvernightStaleRth
                        ? 'STALE RTH'
                        : isCurb
                          ? 'CURB LIVE'
                          : 'GTH LIVE';
                    return (
                      <span
                        title={
                          hasOvernightMarkOnly
                            ? `${snapshot.marketSessionLabel ?? 'Cboe GTH'} — ${GTH_MARK_TOOLTIP_LABEL}`
                            : hasOvernightStaleRth
                              ? `${snapshot.marketSessionLabel ?? 'Cboe GTH'} — Stale RTH close quotes (awaiting live 24/5 mark; execution blocked)`
                              : snapshot.marketSessionLabel ?? 'Cboe GTH/Curb Extended Trading Hours'
                        }
                        className={`h-[18px] px-1.5 rounded text-2xs font-mono-num font-bold tracking-wider uppercase inline-flex items-center gap-1 shrink-0 border whitespace-nowrap ${
                          hasOvernightStaleRth
                            ? 'bg-[#D1594D]/15 border-[#D1594D]/40 text-[#EDA199]'
                            : isCurb
                              ? 'bg-[#D4A14B]/15 border-[#D4A14B]/40 text-[#E3BE78]'
                              : 'bg-[#26A69A]/15 border-[#26A69A]/40 text-[#2EB5A8]'
                        }`}
                      >
                        <span
                          className={`w-1 h-1 rounded-full ${
                            hasOvernightStaleRth
                              ? 'bg-[#D1594D]'
                              : isCurb
                                ? 'animate-pulse bg-[#D4A14B]'
                                : 'animate-pulse bg-[#26A69A]'
                          }`}
                        />
                        {badgeText}
                      </span>
                    );
                  })() : snapshot?.marketSession === 'CLOSED' && isGthCurbEligibleSymbol(chain?.symbol) ? (
                    <span
                      title={`${snapshot.marketSessionLabel ?? 'Between Cboe sessions'} — All-hours limit & SMART routing enabled`}
                      className="h-[18px] px-1.5 rounded text-2xs font-mono-num font-bold tracking-wider uppercase inline-flex items-center gap-1 shrink-0 border whitespace-nowrap bg-[#D4A14B]/12 border-[#D4A14B]/35 text-[#E3BE78]"
                    >
                      ALL-HRS
                    </span>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {loadingStatusLabel && (
                <span
                  data-testid="chain-loading-badge"
                  role="status"
                  aria-live="polite"
                  className="font-mono-num text-compact inline-flex items-center gap-1 px-1.5 py-px rounded bg-[#D4A14B]/[0.14] border border-[#D4A14B]/40 text-[#E3BE78] font-semibold whitespace-nowrap shrink-0"
                >
                  <Loader2 className="w-2.5 h-2.5 animate-spin text-[#D4A14B] shrink-0" />
                  <span>{loadingStatusLabel}</span>
                </span>
              )}
              {!isSwitchingSymbol &&
                snapshot?.activeEarnings &&
                snapshot.activeEarnings.symbol.toUpperCase() === activeSymbol.toUpperCase() &&
                snapshot.activeEarnings.daysUntil !== null &&
                snapshot.activeEarnings.daysUntil >= 0 &&
                snapshot.activeEarnings.daysUntil <= 14 && (
                  <span
                    data-testid="earnings-alert-pill"
                    title={`Upcoming Earnings IV-Crush Warning: ${snapshot.activeEarnings.nextReportDate ?? 'Soon'}${
                      snapshot.activeEarnings.timing ? ` (${snapshot.activeEarnings.timing.toUpperCase()})` : ''
                    }${
                      snapshot.activeEarnings.epsEstimate !== null
                        ? ` · Est. EPS $${snapshot.activeEarnings.epsEstimate.toFixed(2)}`
                        : ''
                    }`}
                    className="font-mono-num text-compact inline-flex items-center gap-1 px-1.5 py-px rounded bg-[#C96240]/[0.14] border border-[#C96240]/35 text-[#DE8264] font-semibold whitespace-nowrap shrink-0"
                  >
                    EARN {snapshot.activeEarnings.daysUntil === 0 ? 'TODAY' : `${snapshot.activeEarnings.daysUntil}d`}
                  </span>
                )}
              {expectedMove && !isStaleTransition && (
                <span
                  data-testid="expected-move-pill"
                  title={`Tastytrade 1σ Expected Move (0.85 × ATM straddle): ±$${expectedMove.emDollars.toFixed(2)} (±${expectedMove.emPct.toFixed(1)}%) · Range $${(expectedMove.lowerSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)} – $${(expectedMove.upperSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}`}
                  className="font-mono-num text-compact inline-flex items-center gap-1 px-1.5 py-px rounded bg-[#D4A14B]/[0.09] border border-[#D4A14B]/24 whitespace-nowrap shrink-0"
                >
                  <span className="text-[#D4A14B] font-semibold">1σ</span>
                  <span className="text-[#D4A14B]/90 font-medium">
                    ±${expectedMove.emDollars.toFixed(2)}
                  </span>
                </span>
              )}

              {!isNarrowToolbar && (
                <>
                  <span aria-hidden="true" className="w-px h-3 bg-white/[0.09] mx-0.5 shrink-0" />
                  {chainFilterControls}
                  {chainActionControls}
                </>
              )}
            </div>
          </div>

          {/* Row 2: Dedicated Full-Width DTE / Expiration Selector Row */}
          <div
            data-testid="chain-expiration-row"
            className="px-2 py-1 border-t border-white/[0.06] bg-[#141517] flex items-center gap-1.5 min-w-0"
          >
            <span className="text-2xs font-display font-semibold uppercase tracking-wider text-[#6E7480] shrink-0 select-none">
              DTE
            </span>
            <div className="relative flex items-center min-w-0 flex-1 overflow-hidden">
              {canScrollExpLeft && (
                <>
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute left-5 inset-y-0 w-4 z-10 bg-gradient-to-r from-[var(--bg-panel)] to-transparent"
                  />
                  <button
                    type="button"
                    onClick={() => scrollExpirationsBy(-180)}
                    aria-label="Scroll expirations left"
                    title="Scroll expirations left"
                    className="relative z-20 h-[22px] w-5 rounded bg-[#181A1E] border border-white/[0.09] text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.08] inline-flex items-center justify-center shrink-0 transition-colors"
                  >
                    <ChevronLeft className="w-3 h-3" />
                  </button>
                </>
              )}

              <div
                ref={expScrollRef}
                className="flex items-center gap-1 min-w-0 flex-1 overflow-x-auto no-scrollbar"
              >
                {visibleExpirations.map((exp) => {
                  const dte = computeDte(exp, dteRefMs);
                  const isLoadedExp = exp === loadedExpiration;
                  const isPendingExp = isSwitchingExpiration && exp === pendingExpiration;
                  const selected = isPendingExp || (!isSwitchingExpiration && isLoadedExp);
                  const hasHeld = heldExpirations.has(exp);
                  return (
                    <button
                      key={exp}
                      type="button"
                      data-exp={exp}
                      aria-pressed={selected}
                      aria-busy={isPendingExp || undefined}
                      title={
                        isPendingExp
                          ? `Loading ${formatExpShort(exp)}…`
                          : isLoadedExp
                            ? `Loaded expiration: ${exp}`
                            : `Switch to ${exp}`
                      }
                      onClick={() => onSelectExpiration(exp)}
                      className={`h-[22px] px-2 rounded text-compact font-mono-num whitespace-nowrap inline-flex items-center gap-1 transition-colors shrink-0 ${
                        isPendingExp
                          ? 'bg-[#D4A14B]/18 text-[#E3BE78] ring-1 ring-inset ring-[#D4A14B]/55 font-semibold'
                          : isLoadedExp && isSwitchingExpiration
                            ? 'bg-white/[0.10] text-[#C4C9D4] font-medium'
                            : selected
                              ? 'bg-[#E8EAEE] text-[#111214] font-semibold'
                              : 'bg-transparent text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06] font-medium'
                      }`}
                    >
                      {isPendingExp ? (
                        <Loader2 className="w-2.5 h-2.5 animate-spin text-[#D4A14B] shrink-0" />
                      ) : hasHeld ? (
                        <span
                          className={`w-1.5 h-1.5 rounded-full ${
                            selected ? 'bg-[#111214]' : 'bg-[#26A69A]'
                          }`}
                          title="Open position in this expiration"
                        />
                      ) : null}
                      <span>{dte <= 1 ? formatDteBadge(dte) : formatExpShort(exp)}</span>
                      {dte > 1 && (
                        <span
                          className={`text-2xs ${
                            isPendingExp
                              ? 'text-[#E3BE78]/75'
                              : selected
                                ? 'text-[#111214]/65'
                                : 'text-[#646A75]'
                          }`}
                        >
                          {dte}d
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {canScrollExpRight && (
                <>
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute right-5 inset-y-0 w-4 z-10 bg-gradient-to-l from-[var(--bg-panel)] to-transparent"
                  />
                  <button
                    type="button"
                    onClick={() => scrollExpirationsBy(180)}
                    aria-label="Scroll expirations right"
                    title="Scroll expirations right"
                    className="relative z-20 h-[22px] w-5 rounded bg-[#181A1E] border border-white/[0.09] text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.08] inline-flex items-center justify-center shrink-0 transition-colors"
                  >
                    <ChevronRight className="w-3 h-3" />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Row 3 (narrow panes): C|P · Calls · Puts + ±6..All + Direct + Flat All */}
          {isNarrowToolbar && (
            <div className="px-2 py-1 border-t border-white/[0.06] flex items-center justify-between gap-1 flex-wrap">
              <div className="flex items-center gap-1 flex-wrap">{chainFilterControls}</div>
              <div className="flex items-center gap-1 shrink-0">{chainActionControls}</div>
            </div>
          )}
        </div>

        {/* Thin Gold DIRECT LADDER FIRE Warning Rail when Active */}
        {effectiveDirectFire && (
          <div className="shrink-0 h-5 px-3 bg-[#D4A14B]/[0.12] border-b border-[#D4A14B]/35 flex items-center justify-between gap-2 text-compact font-mono-num text-[#D4A14B]">
            <span className="font-bold tracking-wider flex items-center gap-1.5 truncate">
              <Zap className="w-2.5 h-2.5 text-[#D4A14B] shrink-0" />
              <span>
                DIRECT FIRE · {ticketQty}× {modeTag}
              </span>
              <span className="text-[#D4A14B]/80 font-normal hidden sm:inline">
                ({safetyMode === 'ARMED_ONE_CLICK' ? '1-Click · STO & Open MKT Hold 220ms' : 'Hold 160ms'})
              </span>
            </span>
            <button
              type="button"
              onClick={onToggleDirectFire}
              className="text-compact uppercase tracking-wider text-[#D4A14B] hover:text-white underline shrink-0"
            >
              Disable
            </button>
          </div>
        )}

        {/* Full Remaining Height: Spacious Straddle Option Chain (dims & locks stale rows during expiration/symbol switch) */}
        <div
          aria-busy={isStaleTransition || undefined}
          data-stale-transition={isStaleTransition ? 'true' : undefined}
          className={`flex-1 min-h-0 flex flex-col transition-opacity duration-150 ${
            isStaleTransition ? 'opacity-40 pointer-events-none select-none' : 'opacity-100'
          }`}
        >
          <StrikeLadder
            chain={chain}
            viewMode={viewMode}
            strikeRadius={strikeRadius}
            selectedOptionId={selectedQuote?.optionId ?? null}
            focusedStrikeIndex={focusedStrikeIndex}
            directFireEnabled={effectiveDirectFire}
            safetyMode={safetyMode}
            isLiveMode={isLiveMode}
            isFrozenQuotes={isFrozenQuotes}
            isStaleTransition={isStaleTransition}
            isChainLoading={isChainLoading}
            ticketQty={ticketQty}
            orderType={orderType}
            tradableOptionIds={tradableOptionIds}
            flatteningOptionIds={flatteningOptionIds}
            lockedOptionIds={lockedOptionIds}
            flattenLockedOptionIds={flattenLockedOptionIds}
            heldQtyByOptionId={effectiveHeldQtyByOptionId}
            onSelectContract={onSelectContract}
            onDirectLadderOrder={onDirectLadderOrder}
            onFlattenContract={onFlattenContract}
            onFocusStrikeIndex={onFocusStrikeIndex}
          />
        </div>
      </section>
    );
  },
  (prev, next) => {
    const prevActive = prev.isActive ?? true;
    const nextActive = next.isActive ?? true;
    if (!prevActive && !nextActive) return true;
    if (prevActive !== nextActive) return false;
    for (const k of Object.keys(prev) as Array<keyof ChainPanelProps>) {
      if (k === 'snapshot') continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    for (const k of Object.keys(next) as Array<keyof ChainPanelProps>) {
      if (k === 'snapshot' || k in prev) continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    if (prev.snapshot === next.snapshot) return true;
    if (!prev.snapshot || !next.snapshot) return false;
    const ps = prev.snapshot;
    const ns = next.snapshot;
    return (
      ps.accounts === ns.accounts &&
      ps.activeAccountNumber === ns.activeAccountNumber &&
      ps.activeChain === ns.activeChain &&
      ps.activeEarnings === ns.activeEarnings &&
      ps.equityPositions === ns.equityPositions &&
      ps.marketSession === ns.marketSession &&
      ps.marketSessionLabel === ns.marketSessionLabel &&
      ps.optionPositions === ns.optionPositions &&
      Math.floor((ps.serverNowMs ?? 0) / 60_000) === Math.floor((ns.serverNowMs ?? 0) / 60_000)
    );
  },
);
ChainPanel.displayName = 'ChainPanel';
