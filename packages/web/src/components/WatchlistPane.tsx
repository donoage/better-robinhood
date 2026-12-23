import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  resolveIndexQuoteSymbol,
  type CockpitSnapshot,
  type UnderlyingQuoteDetail,
} from '@better-robinhood/shared';
import { X } from 'lucide-react';
import { cockpitApi } from '../api/client';
import { PRIVACY_MASK_AMOUNT, PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import { formatSubCentsPlain } from '../utils/format';
import { TickerLogo } from './TickerLogo';

export type WatchlistSortMode = 'default' | 'asc' | 'desc' | 'chg_desc' | 'chg_asc';

export interface WatchlistPositionSummary {
  optionCount: number;
  shareQty: number;
  totalPnlCents: number;
}

export interface WatchlistActivityInfo {
  workingOrders: number;
  armedTriggers: number;
}

export const DEFAULT_WATCHLIST_SYMBOLS = ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'IWM'] as const;
const WATCHLIST_SORT_STORAGE_KEY = 'rh_cockpit_watchlist_sort_v1';
const EMPTY_SPARKLINE: readonly number[] = [];

export function readSavedWatchlistSort(): WatchlistSortMode {
  try {
    const saved = window.localStorage.getItem(WATCHLIST_SORT_STORAGE_KEY);
    if (
      saved === 'asc' ||
      saved === 'desc' ||
      saved === 'chg_desc' ||
      saved === 'chg_asc' ||
      saved === 'default'
    ) {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'default';
}

export function getEffectiveWatchlistSymbols(
  watchlistSymbols: readonly string[] | undefined,
  opts?: {
    sortMode?: WatchlistSortMode;
    removedSymbols?: ReadonlySet<string>;
    changePctBySymbol?: ReadonlyMap<string, number>;
  },
): string[] {
  const base: readonly string[] = Array.isArray(watchlistSymbols)
    ? watchlistSymbols
    : DEFAULT_WATCHLIST_SYMBOLS;
  const removed = opts?.removedSymbols;
  const filtered =
    !removed || removed.size === 0
      ? [...base]
      : base.filter((rawSym) => !removed.has(rawSym.trim().toUpperCase()));
  const sortMode = opts?.sortMode ?? readSavedWatchlistSort();
  if (sortMode === 'asc') {
    filtered.sort((a, b) => a.trim().toUpperCase().localeCompare(b.trim().toUpperCase()));
  } else if (sortMode === 'desc') {
    filtered.sort((a, b) => b.trim().toUpperCase().localeCompare(a.trim().toUpperCase()));
  } else if (sortMode === 'chg_desc' || sortMode === 'chg_asc') {
    const chgMap = opts?.changePctBySymbol;
    filtered.sort((a, b) => {
      const aNorm = resolveIndexQuoteSymbol(a.trim().toUpperCase());
      const bNorm = resolveIndexQuoteSymbol(b.trim().toUpperCase());
      const aVal = chgMap?.get(aNorm);
      const bVal = chgMap?.get(bNorm);
      const aHas = typeof aVal === 'number' && Number.isFinite(aVal);
      const bHas = typeof bVal === 'number' && Number.isFinite(bVal);
      if (aHas && bHas) {
        if (aVal !== bVal) return sortMode === 'chg_desc' ? bVal - aVal : aVal - bVal;
        return aNorm.localeCompare(bNorm);
      }
      if (aHas !== bHas) return aHas ? -1 : 1;
      return aNorm.localeCompare(bNorm);
    });
  }
  return filtered;
}

export function resolveUnderlyingSpotSubCents(
  symbol: string,
  underlyingQuotes: Readonly<Record<string, number>> | undefined,
  activeChainSymbol: string | null,
  activeChainUnderlyingPriceSubCents: number,
  marketPulse: CockpitSnapshot['marketPulse'],
  underlyingQuoteDetails?: Readonly<Record<string, UnderlyingQuoteDetail>>,
): number {
  const upper = symbol.trim().toUpperCase();
  const normSym = resolveIndexQuoteSymbol(upper);
  const fromMap =
    underlyingQuotes?.[normSym] ?? underlyingQuotes?.[upper] ?? underlyingQuotes?.[symbol];
  if (fromMap && fromMap > 0) return fromMap;
  const fromDetail =
    underlyingQuoteDetails?.[normSym] ??
    underlyingQuoteDetails?.[upper] ??
    underlyingQuoteDetails?.[symbol];
  if (fromDetail && fromDetail.priceSubCents > 0) return fromDetail.priceSubCents;
  if (
    activeChainSymbol &&
    resolveIndexQuoteSymbol(activeChainSymbol) === normSym &&
    activeChainUnderlyingPriceSubCents > 0
  ) {
    return activeChainUnderlyingPriceSubCents;
  }
  const fromPulse = marketPulse?.find(
    (m) => resolveIndexQuoteSymbol(m.symbol) === normSym && m.priceSubCents > 0,
  )?.priceSubCents;
  if (fromPulse && fromPulse > 0) return fromPulse;
  return 0;
}

function formatCompactPnlDollars(cents: number): string {
  const sign = cents > 0 ? '+' : cents < 0 ? '-' : '';
  const absDollars = Math.abs(cents) / 100;
  if (absDollars >= 10_000) return `${sign}$${(absDollars / 1_000).toFixed(1)}k`;
  if (absDollars >= 100) return `${sign}$${Math.round(absDollars)}`;
  return `${sign}$${absDollars.toFixed(0)}`;
}

function formatSignedPctCompact(pct: number): string {
  const sign = pct > 0 ? '+' : '';
  return `${sign}${pct.toFixed(2)}%`;
}

interface WatchlistSparklineProps {
  points: readonly number[];
  direction: 'up' | 'down' | 'flat';
}

const WatchlistSparkline = React.memo<WatchlistSparklineProps>(({ points, direction }) => {
  if (points.length < 2) return null;

  const stroke =
    direction === 'up'
      ? 'var(--om-bull)'
      : direction === 'down'
        ? 'var(--om-bear)'
        : 'var(--om-text-muted)';

  let min = Infinity;
  let max = -Infinity;
  for (const v of points) {
    if (v < min) min = v;
    if (v > max) max = v;
  }
  const span = max - min;
  const coords = points.map((v, idx) => {
    const x = (idx / (points.length - 1)) * 36 + 2;
    const y = span > 0 ? 13 - ((v - min) / span) * 10 : 8;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const lastPt = coords[coords.length - 1]!.split(',');
  return (
    <svg viewBox="0 0 40 16" className="w-10 h-4 shrink-0" aria-hidden="true">
      <polyline
        fill="none"
        stroke={stroke}
        strokeWidth={1.35}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={coords.join(' ')}
      />
      <circle cx={Number(lastPt[0])} cy={Number(lastPt[1])} r={1.6} fill={stroke} />
    </svg>
  );
});
WatchlistSparkline.displayName = 'WatchlistSparkline';

interface WatchlistRowProps {
  sym: string;
  isActiveSym: boolean;
  spotSubCents: number;
  changePct: number | null;
  extChangePct: number | null;
  extSessionLabel: 'PM' | 'AH' | '24H' | null;
  positionSummary?: WatchlistPositionSummary;
  activityInfo?: WatchlistActivityInfo;
  sparkPoints: readonly number[];
  direction: 'up' | 'down' | 'flat';
  privacyMode: boolean;
  isMutating: boolean;
  onSelectSymbol?: (symbol: string) => void;
  onRemoveSymbol: (sym: string) => Promise<void>;
}

const WatchlistRow = React.memo<WatchlistRowProps>(
  ({
    sym,
    isActiveSym,
    spotSubCents,
    changePct,
    extChangePct,
    extSessionLabel,
    positionSummary,
    activityInfo,
    sparkPoints,
    direction,
    privacyMode,
    isMutating,
    onSelectSymbol,
    onRemoveSymbol,
  }) => {
    const hasSpot = spotSubCents > 0;
    const hasExtChip = extChangePct !== null && extSessionLabel !== null;
    const hasPos =
      positionSummary !== undefined &&
      (positionSummary.optionCount > 0 || positionSummary.shareQty > 0);
    const hasActivity =
      activityInfo !== undefined &&
      (activityInfo.workingOrders > 0 || activityInfo.armedTriggers > 0);

    const posTooltip = hasPos
      ? [
          positionSummary.optionCount > 0
            ? privacyMode
              ? `${PRIVACY_MASK_QTY} option position(s)`
              : `${positionSummary.optionCount} option position${positionSummary.optionCount > 1 ? 's' : ''}`
            : null,
          positionSummary.shareQty > 0
            ? privacyMode
              ? `${PRIVACY_MASK_QTY} shares`
              : `${Number.isInteger(positionSummary.shareQty) ? positionSummary.shareQty : positionSummary.shareQty.toFixed(2)} shares`
            : null,
          `Unrealized P&L: ${privacyMode ? PRIVACY_MASK_AMOUNT : formatCompactPnlDollars(positionSummary.totalPnlCents)}`,
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined;

    const activityTooltip = hasActivity
      ? [
          activityInfo.workingOrders > 0
            ? `${activityInfo.workingOrders} working order${activityInfo.workingOrders > 1 ? 's' : ''}`
            : null,
          activityInfo.armedTriggers > 0
            ? `${activityInfo.armedTriggers} armed trigger${activityInfo.armedTriggers > 1 ? 's' : ''}`
            : null,
        ]
          .filter(Boolean)
          .join(' · ')
      : undefined;

    return (
      <div
        className={`group relative w-full ${
          hasExtChip ? 'min-h-[36px] py-0.5' : 'h-[30px]'
        } flex items-center transition-[background-color,color] duration-150 ${
          isActiveSym
            ? 'bg-white/[0.055] text-[#F4F5F7]'
            : 'text-[#8F95A0] hover:bg-white/[0.035] hover:text-[#F4F5F7]'
        }`}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-1 left-0 w-[2px] rounded-r transition-opacity duration-150 ${
            isActiveSym
              ? 'bg-[#26A69A] opacity-100'
              : 'bg-white/30 opacity-0 group-hover:opacity-60'
          }`}
        />

        <button
          type="button"
          title={`Switch chart & option chain to ${sym}`}
          onClick={() => onSelectSymbol?.(sym)}
          className="flex-1 min-w-0 h-full pl-2 pr-1 flex items-center justify-between gap-1.5 text-left"
        >
          <div className="flex items-center gap-1 min-w-0 flex-1 overflow-hidden">
            <TickerLogo symbol={sym} size={16} />
            <span
              className={`font-display text-data tracking-tight truncate transition-colors ${
                isActiveSym
                  ? 'font-bold text-[#F4F5F7]'
                  : 'font-semibold text-[#D1D5DB] group-hover:text-[#F4F5F7]'
              }`}
            >
              {sym}
            </span>
            {hasActivity && (
              <span
                data-testid={`watchlist-activity-dot-${sym}`}
                title={activityTooltip}
                aria-label={activityTooltip}
                className="w-1.5 h-1.5 rounded-full bg-[#D4A14B] shrink-0"
              />
            )}
            {hasPos && (
              <span
                data-testid={`watchlist-pos-pill-${sym}`}
                title={posTooltip}
                className={`hidden @[210px]:inline-flex px-1 py-px rounded border font-mono-num tabular-nums text-[9.5px] font-bold leading-none whitespace-nowrap shrink-0 ${
                  positionSummary.totalPnlCents > 0
                    ? 'bg-[#26A69A]/14 border-[#26A69A]/28 text-[#33B8AB]'
                    : positionSummary.totalPnlCents < 0
                      ? 'bg-[#D1594D]/14 border-[#D1594D]/28 text-[#EDA199]'
                      : 'bg-white/[0.06] border-white/[0.1] text-[#9BA1AE]'
                }`}
              >
                {privacyMode
                  ? `${PRIVACY_MASK_QTY} pos`
                  : formatCompactPnlDollars(positionSummary.totalPnlCents)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {sparkPoints.length >= 2 && (
              <div className="hidden @[340px]:block shrink-0">
                <WatchlistSparkline points={sparkPoints} direction={direction} />
              </div>
            )}
            <div className="flex flex-col items-end justify-center leading-none">
              <div className="flex flex-col items-end gap-0.5 @[195px]:flex-row @[195px]:items-center @[195px]:gap-1">
                <span className="font-mono-num text-data font-semibold tabular-nums text-[#E8EAEE] whitespace-nowrap">
                  {hasSpot ? `$${formatSubCentsPlain(spotSubCents)}` : '—'}
                </span>
                {changePct !== null && (
                  <span
                    data-testid={`watchlist-chg-${sym}`}
                    className={`min-w-[44px] px-1 py-[2px] rounded-[3px] font-mono-num text-[10px] font-semibold tabular-nums leading-none text-right whitespace-nowrap ${
                      changePct > 0
                        ? 'bg-[#26A69A]/[0.13] text-[#33B8AB]'
                        : changePct < 0
                          ? 'bg-[#D1594D]/[0.13] text-[#EDA199]'
                          : 'bg-white/[0.05] text-[#9BA1AE]'
                    }`}
                  >
                    {formatSignedPctCompact(changePct)}
                  </span>
                )}
              </div>
              {hasExtChip && (
                <span
                  data-testid={`watchlist-ext-chg-${sym}`}
                  className={`mt-0.5 font-mono-num text-[9.5px] font-semibold tabular-nums leading-none whitespace-nowrap ${
                    extChangePct > 0
                      ? 'text-[#33B8AB]/90'
                      : extChangePct < 0
                        ? 'text-[#EDA199]/90'
                        : 'text-[#7E8591]'
                  }`}
                >
                  {extSessionLabel} {formatSignedPctCompact(extChangePct)}
                </span>
              )}
            </div>
          </div>
        </button>

        <button
          type="button"
          data-testid={`watchlist-remove-${sym}`}
          aria-label={`Remove ${sym} from watchlist`}
          title={`Remove ${sym} from watchlist`}
          disabled={isMutating}
          onClick={(e) => {
            e.stopPropagation();
            void onRemoveSymbol(sym);
          }}
          className="w-4 h-4 mr-1 shrink-0 inline-flex items-center justify-center rounded text-[#646A75] opacity-35 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[#D1594D]/18 hover:text-[#DE6E62] transition-[opacity,background-color,color] duration-150 cursor-pointer disabled:opacity-30"
        >
          <X className="w-3 h-3" />
        </button>
      </div>
    );
  },
);
WatchlistRow.displayName = 'WatchlistRow';

export interface WatchlistPaneProps {
  watchlistSymbols?: readonly string[];
  underlyingQuotes?: Readonly<Record<string, number>>;
  underlyingQuoteDetails?: Readonly<Record<string, UnderlyingQuoteDetail>>;
  marketPulse?: CockpitSnapshot['marketPulse'];
  resolvedActiveSymbol: string;
  activeChainSymbol: string | null;
  activeChainUnderlyingPriceSubCents: number;
  activeChainUnderlyingChangePct: number;
  activeChainUnderlyingSparkline: readonly number[];
  openPositionCountBySymbol: ReadonlyMap<string, number>;
  positionSummaryBySymbol?: ReadonlyMap<string, WatchlistPositionSummary>;
  activeActivityBySymbol?: ReadonlyMap<string, WatchlistActivityInfo>;
  equityDayDirectionBySymbol: ReadonlyMap<string, 'up' | 'down'>;
  showOnNarrowRail: boolean;
  widthPx?: number;
  serverPreferencesLoaded: boolean;
  serverWatchlistSort?: WatchlistSortMode;
  serverWatchlistExpanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  onSelectSymbol?: (symbol: string) => void;
  onAddWatchlistSymbol?: (symbol: string) => Promise<boolean | void>;
  onRemoveWatchlistSymbol?: (symbol: string) => Promise<boolean | void>;
  onPersistPreference?: (patch: Record<string, unknown>) => void;
}

export const WatchlistPane = React.memo<WatchlistPaneProps>(
  ({
    watchlistSymbols,
    underlyingQuotes,
    underlyingQuoteDetails,
    marketPulse,
    resolvedActiveSymbol,
    activeChainSymbol,
    activeChainUnderlyingPriceSubCents,
    activeChainUnderlyingChangePct,
    activeChainUnderlyingSparkline,
    openPositionCountBySymbol,
    positionSummaryBySymbol,
    activeActivityBySymbol,
    equityDayDirectionBySymbol,
    showOnNarrowRail,
    widthPx,
    serverPreferencesLoaded,
    serverWatchlistSort,
    serverWatchlistExpanded,
    onExpandedChange,
    onSelectSymbol,
    onAddWatchlistSymbol,
    onRemoveWatchlistSymbol,
    onPersistPreference,
  }) => {
    const privacyMode = usePrivacyMode();
    const [watchlistExpanded, setWatchlistExpanded] = useState(true);
    const [watchlistSort, setWatchlistSort] = useState<WatchlistSortMode>(readSavedWatchlistSort);
    const [watchlistTicks, setWatchlistTicks] = useState<Record<string, number[]>>({});
    const [watchlistAdding, setWatchlistAdding] = useState(false);
    const [watchlistDraft, setWatchlistDraft] = useState('');
    const [watchlistAddMutating, setWatchlistAddMutating] = useState(false);
    const [watchlistNotice, setWatchlistNotice] = useState<string | null>(null);
    const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const mutatingSymbolsRef = useRef<Set<string>>(new Set());
    const [mutatingSymbols, setMutatingSymbols] = useState<ReadonlySet<string>>(() => new Set());
    const [removedSymbols, setRemovedSymbols] = useState<ReadonlySet<string>>(() => new Set());
    const watchlistInputRef = useRef<HTMLInputElement | null>(null);

    const showWatchlistNotice = useCallback((msg: string) => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
      }
      setWatchlistNotice(msg);
      noticeTimerRef.current = setTimeout(() => {
        noticeTimerRef.current = null;
        setWatchlistNotice(null);
      }, 3_000);
    }, []);

    useEffect(() => {
      return () => {
        if (noticeTimerRef.current !== null) {
          clearTimeout(noticeTimerRef.current);
        }
      };
    }, []);

    const watchlistSortRef = useRef(watchlistSort);
    watchlistSortRef.current = watchlistSort;
    const watchlistExpandedRef = useRef(watchlistExpanded);
    watchlistExpandedRef.current = watchlistExpanded;
    const hydratedPrefsRef = useRef<boolean>(false);
    const dirtyPrefKeysRef = useRef<Set<string>>(new Set());

    // Hydrate Watchlist preferences once when serverPreferences arrive
    useEffect(() => {
      if (!serverPreferencesLoaded) {
        hydratedPrefsRef.current = false;
        return;
      }
      if (hydratedPrefsRef.current) return;
      hydratedPrefsRef.current = true;
      const dirty = dirtyPrefKeysRef.current;

      if (
        !dirty.has('watchlistSort') &&
        (serverWatchlistSort === 'default' ||
          serverWatchlistSort === 'asc' ||
          serverWatchlistSort === 'desc' ||
          serverWatchlistSort === 'chg_desc' ||
          serverWatchlistSort === 'chg_asc')
      ) {
        setWatchlistSort(serverWatchlistSort);
        try {
          window.localStorage.setItem(WATCHLIST_SORT_STORAGE_KEY, serverWatchlistSort);
        } catch {
          // ignore
        }
      }

      if (!dirty.has('watchlistExpanded') && typeof serverWatchlistExpanded === 'boolean') {
        setWatchlistExpanded(serverWatchlistExpanded);
      }
    }, [serverPreferencesLoaded, serverWatchlistSort, serverWatchlistExpanded]);

    const cycleWatchlistSort = useCallback(() => {
      const cur = watchlistSortRef.current;
      const next: WatchlistSortMode =
        cur === 'default'
          ? 'asc'
          : cur === 'asc'
            ? 'desc'
            : cur === 'desc'
              ? 'chg_desc'
              : cur === 'chg_desc'
                ? 'chg_asc'
                : 'default';
      dirtyPrefKeysRef.current.add('watchlistSort');
      setWatchlistSort(next);
      try {
        window.localStorage.setItem(WATCHLIST_SORT_STORAGE_KEY, next);
      } catch {
        // ignore
      }
      onPersistPreference?.({ watchlistSort: next });
    }, [onPersistPreference]);

    const handleSetWatchlistExpanded = useCallback(
      (next: boolean) => {
        dirtyPrefKeysRef.current.add('watchlistExpanded');
        setWatchlistExpanded(next);
        onExpandedChange?.(next);
        onPersistPreference?.({ watchlistExpanded: next });
      },
      [onExpandedChange, onPersistPreference],
    );

    useEffect(() => {
      onExpandedChange?.(watchlistExpanded);
    }, [onExpandedChange, watchlistExpanded]);

    const handleToggleWatchlistExpanded = useCallback(() => {
      handleSetWatchlistExpanded(!watchlistExpandedRef.current);
    }, [handleSetWatchlistExpanded]);

    useEffect(() => {
      if (watchlistAdding) {
        watchlistInputRef.current?.focus();
      }
    }, [watchlistAdding]);

    // Reconcile optimistic removals once snapshot.watchlistSymbols updates, while keeping
    // any still-in-flight per-symbol DELETEs hidden so rapid consecutive clicks never flicker.
    useEffect(() => {
      if (!watchlistSymbols) return;
      const snapSet = new Set(watchlistSymbols.map((s) => s.trim().toUpperCase()));
      setRemovedSymbols((prev) => {
        if (prev.size === 0) return prev;
        let changed = false;
        const next = new Set(prev);
        for (const sym of prev) {
          if (!snapSet.has(sym) || !mutatingSymbolsRef.current.has(sym)) {
            next.delete(sym);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, [watchlistSymbols]);

    const normalizedActiveChainSymbol = activeChainSymbol
      ? resolveIndexQuoteSymbol(activeChainSymbol)
      : null;

    const pulseByNormSymbol = useMemo(() => {
      const map = new Map<string, NonNullable<CockpitSnapshot['marketPulse']>[number]>();
      for (const m of marketPulse ?? []) {
        map.set(resolveIndexQuoteSymbol(m.symbol), m);
      }
      return map;
    }, [marketPulse]);

    const changePctBySymbol = useMemo(() => {
      const map = new Map<string, number>();
      if (underlyingQuoteDetails) {
        for (const [k, det] of Object.entries(underlyingQuoteDetails)) {
          if (Number.isFinite(det.changePct)) {
            map.set(resolveIndexQuoteSymbol(k), det.changePct);
          }
        }
      }
      for (const [normSym, pulse] of pulseByNormSymbol.entries()) {
        if (!map.has(normSym) && Number.isFinite(pulse.changePct)) {
          map.set(normSym, pulse.changePct);
        }
      }
      if (
        normalizedActiveChainSymbol &&
        !map.has(normalizedActiveChainSymbol) &&
        Number.isFinite(activeChainUnderlyingChangePct) &&
        activeChainUnderlyingPriceSubCents > 0
      ) {
        map.set(normalizedActiveChainSymbol, activeChainUnderlyingChangePct);
      }
      return map;
    }, [
      underlyingQuoteDetails,
      pulseByNormSymbol,
      normalizedActiveChainSymbol,
      activeChainUnderlyingChangePct,
      activeChainUnderlyingPriceSubCents,
    ]);

    const effectiveWatchlistSymbols = useMemo(
      () =>
        getEffectiveWatchlistSymbols(watchlistSymbols, {
          sortMode: watchlistSort,
          removedSymbols,
          changePctBySymbol,
        }),
      [watchlistSymbols, removedSymbols, watchlistSort, changePctBySymbol],
    );

    const handleSubmitWatchlistAdd = useCallback(
      async (e: React.FormEvent) => {
        e.preventDefault();
        const cleaned = watchlistDraft.trim().toUpperCase().replace(/[^A-Z0-9.\-^]/g, '');
        if (!cleaned || watchlistAddMutating) return;
        const alreadyPresent = effectiveWatchlistSymbols.some(
          (s) => s.trim().toUpperCase() === cleaned,
        );
        if (alreadyPresent) {
          setWatchlistDraft('');
          setWatchlistAdding(false);
          onSelectSymbol?.(cleaned);
          showWatchlistNotice(`${cleaned} is already in watchlist — selected`);
          return;
        }
        setWatchlistAddMutating(true);
        setRemovedSymbols((prev) => {
          if (!prev.has(cleaned)) return prev;
          const next = new Set(prev);
          next.delete(cleaned);
          return next;
        });
        try {
          let ok = true;
          if (onAddWatchlistSymbol) {
            const res = await onAddWatchlistSymbol(cleaned);
            if (res === false) ok = false;
          } else {
            await cockpitApi.addWatchlistSymbol(cleaned);
          }
          if (ok) {
            setWatchlistDraft('');
            setWatchlistAdding(false);
          }
        } catch {
          // Keep draft & input open on error so user can fix typo
        } finally {
          setWatchlistAddMutating(false);
        }
      },
      [
        watchlistDraft,
        watchlistAddMutating,
        effectiveWatchlistSymbols,
        onAddWatchlistSymbol,
        onSelectSymbol,
        showWatchlistNotice,
      ],
    );

    const handleRemoveWatchlist = useCallback(
      async (sym: string) => {
        const upper = sym.trim().toUpperCase();
        if (!upper || mutatingSymbolsRef.current.has(upper)) return;
        mutatingSymbolsRef.current.add(upper);
        setMutatingSymbols(new Set(mutatingSymbolsRef.current));
        setRemovedSymbols((prev) => {
          if (prev.has(upper)) return prev;
          const next = new Set(prev);
          next.add(upper);
          return next;
        });
        try {
          let ok = true;
          if (onRemoveWatchlistSymbol) {
            const res = await onRemoveWatchlistSymbol(upper);
            if (res === false) ok = false;
          } else {
            await cockpitApi.removeWatchlistSymbol(upper);
          }
          if (!ok) {
            setRemovedSymbols((prev) => {
              if (!prev.has(upper)) return prev;
              const next = new Set(prev);
              next.delete(upper);
              return next;
            });
          }
        } catch {
          setRemovedSymbols((prev) => {
            if (!prev.has(upper)) return prev;
            const next = new Set(prev);
            next.delete(upper);
            return next;
          });
        } finally {
          mutatingSymbolsRef.current.delete(upper);
          setMutatingSymbols(new Set(mutatingSymbolsRef.current));
        }
      },
      [onRemoveWatchlistSymbol],
    );

    // Accumulate real live quote ticks per watchlist symbol for live mini-sparklines
    useEffect(() => {
      if (!underlyingQuotes) return;
      setWatchlistTicks((prev) => {
        let changed = false;
        const next: Record<string, number[]> = { ...prev };
        const activeSymbols = new Set<string>();
        for (const rawSym of effectiveWatchlistSymbols) {
          const sym = rawSym.trim().toUpperCase();
          if (!sym) continue;
          activeSymbols.add(sym);
          const canonicalSym = resolveIndexQuoteSymbol(sym);
          const px =
            underlyingQuotes[sym] ??
            underlyingQuotes[canonicalSym] ??
            underlyingQuotes[rawSym];
          if (!px || px <= 0) continue;
          const arr = prev[sym] ?? [];
          if (arr[arr.length - 1] !== px) {
            next[sym] = [...arr.slice(-19), px];
            changed = true;
          }
        }
        for (const key of Object.keys(next)) {
          if (!activeSymbols.has(key)) {
            delete next[key];
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, [underlyingQuotes, effectiveWatchlistSymbols]);

    const watchlistWidthStyle =
      watchlistExpanded && widthPx
        ? ({ '--wl-w': `${widthPx}px` } as React.CSSProperties)
        : undefined;

    const sortButtonLabel =
      watchlistSort === 'asc'
        ? 'A–Z'
        : watchlistSort === 'desc'
          ? 'Z–A'
          : watchlistSort === 'chg_desc'
            ? '% ↓'
            : watchlistSort === 'chg_asc'
              ? '% ↑'
              : 'Sort';

    const sortButtonTitle =
      watchlistSort === 'asc'
        ? 'Sorted A–Z (click for Z–A)'
        : watchlistSort === 'desc'
          ? 'Sorted Z–A (click for Gainers % ↓)'
          : watchlistSort === 'chg_desc'
            ? 'Sorted by % Chg Gainers (click for Losers % ↑)'
            : watchlistSort === 'chg_asc'
              ? 'Sorted by % Chg Losers (click for Default order)'
              : 'Sort watchlist (A–Z, Z–A, % Chg)';

    return (
      <div
        style={watchlistWidthStyle}
        className={`shrink-0 bg-[#141517] flex-col border-t border-white/[0.075] @[470px]/holdings:border-t-0 @[470px]/holdings:h-full overflow-hidden ${
          watchlistExpanded
            ? '@container w-full @[470px]/holdings:w-[var(--wl-w,244px)]'
            : 'w-full @[470px]/holdings:w-auto @[470px]/holdings:border-l'
        } ${showOnNarrowRail ? 'flex' : 'hidden @[470px]/holdings:flex'}`}
      >
        <div className="shrink-0 w-full h-[30px] px-2 flex items-center justify-between gap-1 text-compact uppercase tracking-wider font-semibold text-[#646A75] overflow-hidden">
          <button
            type="button"
            onClick={handleToggleWatchlistExpanded}
            aria-expanded={watchlistExpanded}
            className="flex-1 min-w-0 h-full inline-flex items-center gap-1 text-left text-[#646A75] hover:text-[#E8EAEE] transition-colors"
          >
            {watchlistExpanded ? (
              <>
                <span className="hidden @[260px]:inline truncate">Watchlist</span>
                <span className="@[260px]:hidden">WL</span>
              </>
            ) : (
              <span>WL</span>
            )}
            <span className="px-1.5 py-px rounded-full bg-white/[0.06] font-mono-num tabular-nums text-2xs font-semibold text-[#8F95A0] leading-none shrink-0">
              {effectiveWatchlistSymbols.length}
            </span>
          </button>
          <div className="inline-flex items-center gap-0.5 shrink-0">
            {watchlistExpanded && (
              <>
                <button
                  type="button"
                  data-testid="watchlist-sort-btn"
                  onClick={cycleWatchlistSort}
                  title={sortButtonTitle}
                  aria-label="Sort watchlist"
                  className={`h-5 px-1.5 rounded-[4px] inline-flex items-center justify-center font-mono-num text-2xs font-semibold normal-case tracking-normal whitespace-nowrap transition-colors ${
                    watchlistSort !== 'default'
                      ? 'bg-white/[0.12] text-[#F4F5F7]'
                      : 'text-[#8F95A0] hover:text-[#F4F5F7] hover:bg-white/[0.07]'
                  }`}
                >
                  {sortButtonLabel}
                </button>
                <button
                  type="button"
                  data-testid="watchlist-add-toggle-btn"
                  title="Add ticker to watchlist"
                  aria-label="Add ticker to watchlist"
                  aria-expanded={watchlistAdding}
                  onClick={() => {
                    if (!watchlistExpandedRef.current) {
                      handleSetWatchlistExpanded(true);
                    }
                    setWatchlistAdding((v) => !v);
                  }}
                  className={`h-5 px-1.5 rounded-[4px] inline-flex items-center justify-center font-mono-num text-2xs font-semibold normal-case tracking-normal whitespace-nowrap transition-colors ${
                    watchlistAdding
                      ? 'bg-[#E8EAEE] text-[#111214]'
                      : 'text-[#8F95A0] hover:text-[#F4F5F7] hover:bg-white/[0.07]'
                  }`}
                >
                  + Add
                </button>
              </>
            )}
            <button
              type="button"
              onClick={handleToggleWatchlistExpanded}
              aria-label={watchlistExpanded ? 'Collapse watchlist' : 'Expand watchlist'}
              className="h-5 px-1.5 rounded-[4px] inline-flex items-center justify-center font-mono-num text-2xs font-semibold normal-case tracking-normal whitespace-nowrap text-[#8F95A0] hover:text-[#F4F5F7] hover:bg-white/[0.06] transition-colors"
            >
              {watchlistExpanded ? 'Hide' : 'Show'}
            </button>
          </div>
        </div>

        {watchlistExpanded && watchlistAdding && (
          <form
            onSubmit={(e) => void handleSubmitWatchlistAdd(e)}
            className="shrink-0 px-2 py-1.5 flex items-center gap-1 border-t border-white/[0.075] bg-[#181A1E]"
          >
            <input
              ref={watchlistInputRef}
              type="text"
              data-testid="watchlist-add-input"
              value={watchlistDraft}
              onChange={(e) => setWatchlistDraft(e.target.value.toUpperCase())}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setWatchlistAdding(false);
                  setWatchlistDraft('');
                }
              }}
              placeholder="Symbol (e.g. PLTR)"
              aria-label="Ticker symbol to add to watchlist"
              maxLength={12}
              disabled={watchlistAddMutating}
              className="flex-1 min-w-0 h-6 px-2 rounded-[4px] bg-[#141517] border border-white/[0.11] font-mono-num text-data font-semibold text-[#F4F5F7] placeholder:text-[#646A75] uppercase focus:outline-none focus:border-[#26A69A]/70 transition-colors"
            />
            <button
              type="submit"
              data-testid="watchlist-add-submit-btn"
              disabled={watchlistAddMutating || !watchlistDraft.trim()}
              className="h-6 px-2 rounded-[4px] bg-[#26A69A] text-[#111214] font-display text-compact font-bold hover:bg-[#33B8AB] disabled:opacity-40 transition-colors shrink-0"
            >
              Add
            </button>
            <button
              type="button"
              aria-label="Cancel adding ticker"
              title="Cancel (Esc)"
              onClick={() => {
                setWatchlistAdding(false);
                setWatchlistDraft('');
              }}
              className="h-6 w-5 rounded-[4px] inline-flex items-center justify-center text-[#646A75] hover:text-[#E8EAEE] hover:bg-white/[0.07] transition-colors shrink-0"
            >
              <X className="w-3 h-3" />
            </button>
          </form>
        )}

        {watchlistExpanded && watchlistNotice && (
          <div
            role="status"
            data-testid="watchlist-notice"
            className="shrink-0 px-2.5 py-1 border-t border-white/[0.06] bg-[#181A1E] font-mono-num text-2xs text-[#4DC4B8] truncate"
          >
            {watchlistNotice}
          </div>
        )}

        {watchlistExpanded && (
          <div className="divide-y divide-white/[0.05] max-h-[144px] @[470px]/holdings:max-h-none @[470px]/holdings:flex-1 min-h-0 overflow-y-auto cockpit-scroll border-t border-white/[0.06]">
            {effectiveWatchlistSymbols.length === 0 ? (
              <div className="px-3 py-5 flex flex-col items-center justify-center gap-2 text-center">
                <div className="text-compact text-[#7A8190]">No tickers in watchlist yet.</div>
                <button
                  type="button"
                  onClick={() => setWatchlistAdding(true)}
                  className="h-6 px-2.5 rounded-[4px] border border-white/[0.1] bg-white/[0.04] hover:bg-white/[0.08] font-display text-compact font-semibold text-[#E8EAEE] transition-colors"
                >
                  + Add Ticker
                </button>
              </div>
            ) : (
              effectiveWatchlistSymbols.map((rawSym) => {
                const sym = rawSym.trim().toUpperCase();
                if (!sym) return null;
                const normSym = resolveIndexQuoteSymbol(sym);
                const isActiveSym = normSym === resolvedActiveSymbol;
                const spotSubCents = resolveUnderlyingSpotSubCents(
                  sym,
                  underlyingQuotes,
                  activeChainSymbol,
                  activeChainUnderlyingPriceSubCents,
                  marketPulse,
                  underlyingQuoteDetails,
                );
                const detail =
                  underlyingQuoteDetails?.[normSym] ??
                  underlyingQuoteDetails?.[sym] ??
                  underlyingQuoteDetails?.[rawSym];
                const changePct = changePctBySymbol.get(normSym) ?? null;
                const extSessionLabel =
                  detail?.sessionLabel && detail.sessionLabel !== 'RTH'
                    ? detail.sessionLabel
                    : null;
                const extChangePct =
                  extSessionLabel &&
                  typeof detail?.extChangePct === 'number' &&
                  Number.isFinite(detail.extChangePct)
                    ? detail.extChangePct
                    : null;

                const posSummary =
                  positionSummaryBySymbol?.get(normSym) ??
                  ((openPositionCountBySymbol.get(normSym) ?? 0) > 0
                    ? {
                        optionCount: openPositionCountBySymbol.get(normSym)!,
                        shareQty: 0,
                        totalPnlCents: 0,
                      }
                    : undefined);
                const activityInfo = activeActivityBySymbol?.get(normSym);

                const isActiveChainSym =
                  normalizedActiveChainSymbol !== null && normalizedActiveChainSymbol === normSym;
                const chainSpark = isActiveChainSym
                  ? activeChainUnderlyingSparkline
                  : EMPTY_SPARKLINE;
                const tickSpark = watchlistTicks[sym] ?? EMPTY_SPARKLINE;
                const sparkPoints = chainSpark.length >= 2 ? chainSpark : tickSpark;

                const eqDir = equityDayDirectionBySymbol.get(sym);
                let direction: 'up' | 'down' | 'flat' = 'flat';
                if (changePct !== null) {
                  direction = changePct > 0 ? 'up' : changePct < 0 ? 'down' : 'flat';
                } else if (sparkPoints.length >= 2) {
                  const first = sparkPoints[0]!;
                  const last = sparkPoints[sparkPoints.length - 1]!;
                  direction = last > first ? 'up' : last < first ? 'down' : 'flat';
                } else if (eqDir) {
                  direction = eqDir;
                }

                return (
                  <WatchlistRow
                    key={sym}
                    sym={sym}
                    isActiveSym={isActiveSym}
                    spotSubCents={spotSubCents}
                    changePct={changePct}
                    extChangePct={extChangePct}
                    extSessionLabel={extSessionLabel}
                    positionSummary={posSummary}
                    activityInfo={activityInfo}
                    sparkPoints={sparkPoints}
                    direction={direction}
                    privacyMode={privacyMode}
                    isMutating={mutatingSymbols.has(sym)}
                    onSelectSymbol={onSelectSymbol}
                    onRemoveSymbol={handleRemoveWatchlist}
                  />
                );
              })
            )}
          </div>
        )}
      </div>
    );
  },
);
WatchlistPane.displayName = 'WatchlistPane';
