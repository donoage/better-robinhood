import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getUsEquityRegularSessionWindowMs,
  resolveIndexQuoteSymbol,
  SUBCENTS_PER_DOLLAR,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityOrderIntentInput,
  type EquityPosition,
  type EquityPriceBookSnapshot,
  type OptionContractQuote,
  type OptionPosition,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import {
  Activity,
  BarChart2,
  Minimize2,
  PanelLeft,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import { decideRateLimitRecoveryAction } from '../lib/chainSyncHelpers';
import type { ExecutionSafetyMode } from '../hooks/useHoldAction';
import type {
  CandleBar,
  ChartBounds,
  ChartInterval,
} from '../lib/chartsAndAnalytics';
import {
  NORMALIZED_CHART_INTERVALS,
  NORMALIZED_CHART_TIMEFRAMES,
  normalizeTimeframeId,
  type NormalizedChartInterval,
} from '../lib/chartTimeframes';
import { CASH_INDEX_SYMBOLS, isUsEquityExtendedSessionOpen, sanitizeTickerSymbol } from '../lib/chartUtils';
import { formatPct } from '../utils/format';
import { TickerLogo } from './TickerLogo';
import type { ChartTradeContext } from './ChartOrderOverlay';
import { TosActiveTraderCell, type TosTapePrint } from './TosActiveTraderCell';
import { TosChartTile, type TosTimeframeId } from './TosChartTile';
import { TosLeftRail } from './TosLeftRail';

export interface TosWorkspaceProps {
  snapshot: CockpitSnapshot | null;
  isAuthenticated: boolean;
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isFlatteningAll?: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  flattenLockedOptionIds?: ReadonlySet<string>;
  smartFastPace: boolean;
  smartFallbackToMarket: boolean;
  serverPreferences?: Record<string, unknown> | null;
  onPersistPreference?: (patch: Record<string, unknown>) => void;
  onSelectSymbol: (symbol: string) => void;
  onSubmitOrder: (refId: string, intent: SingleLegOrderIntent) => Promise<boolean>;
  onWalkOrder?: (
    order: BrokerOrder,
    newLimitPriceSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder: (brokerOrderId: string) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<boolean | void>;
  onSubmitEquityOrder?: (refId: string, intent: EquityOrderIntentInput) => Promise<boolean>;
  onWalkEquityOrder?: (
    brokerOrderId: string,
    newLimitPriceSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void>;
  onFlattenEquityPosition?: (pos: EquityPosition, maxQuantity?: number) => Promise<boolean | void>;
  onCreatePriceTrigger: (req: CreatePriceTriggerRequest) => Promise<void>;
  onMovePriceTrigger?: (triggerId: string, newTargetSubCents: number) => Promise<void>;
  onCancelPriceTrigger?: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onToggleTradingMode?: (mode: 'READ_ONLY' | 'LIVE') => Promise<void>;
  onVisibleOptionIdsChange?: (optionIds: string[]) => void;
  timeframeRequest?: { timeframeId: TosTimeframeId; seq: number } | null;
  onConsumeTimeframeRequest?: () => void;
}

type FetchInterval = NormalizedChartInterval;

type PodCount = 1 | 2 | 4 | 6;
type PodMode = 'option' | 'equity';
type PodLinkGroup = 0 | 1 | 2 | 3 | 4;

interface PodConfig {
  symbol: string;
  linkGroup: PodLinkGroup;
  timeframeId: TosTimeframeId;
  mode: PodMode;
  pickedOptionId: string | null;
  chartSplitPct: number;
}

type BarsByInterval = Partial<Record<FetchInterval, CandleBar[]>>;
type LoadingByInterval = Partial<Record<FetchInterval, boolean>>;
type ErrorsByInterval = Partial<Record<FetchInterval, string | null>>;

const ALL_FETCH_INTERVALS: readonly FetchInterval[] = NORMALIZED_CHART_INTERVALS;

const INTRADAY_SET: ReadonlySet<FetchInterval> = new Set([
  '30second',
  'minute',
  '5minute',
  '15minute',
  '30minute',
  'hour',
  '4hour',
]);

const HIGHER_TF_SET: ReadonlySet<FetchInterval> = new Set(['day', 'week']);

const WAVE_SIZE = 3;
const SYMBOL_SWITCH_DEBOUNCE_MS = 150;
const CACHE_MAX_ENTRIES = 48;
const FAST_30S_CACHE_TTL_MS = 4_500;
const FAST_1M_CACHE_TTL_MS = 9_000;
const INTRADAY_CACHE_TTL_MS = 25_000;
const HIGHER_TF_CACHE_TTL_MS = 55_000;
const FAST_30S_REFRESH_MS = 5_000;
const FAST_1M_REFRESH_MS = 10_000;
const INTRADAY_REFRESH_MS = 30_000;
const HIGHER_TF_REFRESH_MS = 60_000;
const L2_POLL_MS = 5_000;
const MAX_TAPE_PRINTS = 40;
const MAX_TAPE_TRACKED_KEYS = 64;

const QUICK_TICKER_SYMBOLS = ['SPY', 'QQQ', 'IWM', 'NVDA', 'TSLA', 'AAPL', 'SPX'] as const;
const DEFAULT_TAPE_SYMBOLS = ['SPY', 'QQQ', 'NVDA'];

const VALID_BOUNDS: ReadonlySet<ChartBounds> = new Set(['regular', 'extended', '24_5']);
const VALID_POD_COUNTS: ReadonlySet<PodCount> = new Set([1, 2, 4, 6]);

const DEFAULT_POD_TIMEFRAMES: readonly TosTimeframeId[] = ['5m', '15m', '1h', '1d', '4h', '1w'];
const DEFAULT_POD_SPLIT_PCT = 54;
const MIN_POD_SPLIT_PCT = 30;
const MAX_POD_SPLIT_PCT = 72;

const STORAGE_KEYS = {
  leftRailOpen: 'rh_cockpit_tos_left_rail_v1',
  leftRailWidthPx: 'rh_cockpit_tos_rail_width_v1',
  podCount: 'rh_cockpit_tos_pod_count_v1',
  col2Pcts: 'rh_cockpit_tos_col2_pcts_v1',
  row2Pcts: 'rh_cockpit_tos_row2_pcts_v1',
  row3Pcts: 'rh_cockpit_tos_row3_pcts_v1',
  podSplits: 'rh_cockpit_tos_pod_splits_v1',
  podTimeframes: 'rh_cockpit_tos_pod_timeframes_v1',
  showStudies: 'rh_cockpit_tos_show_studies_v1',
  showMovingAverages: 'rh_cockpit_tos_show_mas_v1',
  bounds: 'rh_cockpit_tos_bounds_v1',
} as const;

const DESKTOP_MEDIA_QUERY = '(min-width: 1100px)';
const DEFAULT_LEFT_RAIL_WIDTH_PX = 220;
const MIN_LEFT_RAIL_WIDTH_PX = 196;
const MAX_LEFT_RAIL_WIDTH_PX = 380;

type PairPcts = [number, number];
type TriplePcts = [number, number, number];
const DEFAULT_COL2_PCTS: PairPcts = [50, 50];
const DEFAULT_ROW2_PCTS: PairPcts = [50, 50];
const DEFAULT_ROW3_PCTS: TriplePcts = [33.33, 33.33, 33.34];
const MIN_COL2_PCT = 24;
const MIN_ROW2_PCT = 22;
const MIN_ROW3_PCT = 16;

interface TileSpec {
  id: TosTimeframeId;
  label: string;
  interval: ChartInterval;
  sourceInterval: FetchInterval;
}

const TILE_SPEC_BY_ID: Record<TosTimeframeId, TileSpec> = Object.fromEntries(
  NORMALIZED_CHART_TIMEFRAMES.map((tf) => [
    tf.id,
    {
      id: tf.id,
      label: tf.label,
      interval: tf.interval,
      sourceInterval: tf.interval,
    },
  ]),
) as Record<TosTimeframeId, TileSpec>;

function getCacheTtlMs(interval: FetchInterval): number {
  if (interval === '30second') return FAST_30S_CACHE_TTL_MS;
  if (interval === 'minute') return FAST_1M_CACHE_TTL_MS;
  return INTRADAY_SET.has(interval) ? INTRADAY_CACHE_TTL_MS : HIGHER_TF_CACHE_TTL_MS;
}

function getIntervalRefreshPeriodMs(interval: FetchInterval): number {
  if (interval === '30second') return FAST_30S_REFRESH_MS;
  if (interval === 'minute') return FAST_1M_REFRESH_MS;
  return INTRADAY_SET.has(interval) ? INTRADAY_REFRESH_MS : HIGHER_TF_REFRESH_MS;
}

function getIntradayRefreshMs(targets: readonly FetchInterval[]): number {
  if (targets.includes('30second')) return FAST_30S_REFRESH_MS;
  if (targets.includes('minute')) return FAST_1M_REFRESH_MS;
  return INTRADAY_REFRESH_MS;
}

function parsePodTimeframes(raw: unknown): TosTimeframeId[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: TosTimeframeId[] = [];
  for (let i = 0; i < 6; i++) {
    out.push(normalizeTimeframeId(raw[i]) ?? DEFAULT_POD_TIMEFRAMES[i]!);
  }
  return out;
}

const EMPTY_BARS: CandleBar[] = [];
const EMPTY_OPTIONS: OptionContractQuote[] = [];
const EMPTY_TAPE: TosTapePrint[] = [];

interface CachedBarsEntry {
  bars: CandleBar[];
  cachedAtMs: number;
}

function clampRailWidth(val: number): number {
  return Math.max(MIN_LEFT_RAIL_WIDTH_PX, Math.min(MAX_LEFT_RAIL_WIDTH_PX, Math.round(val)));
}

function clampPodSplit(val: number): number {
  return Math.max(MIN_POD_SPLIT_PCT, Math.min(MAX_POD_SPLIT_PCT, Math.round(val * 10) / 10));
}

function parseRailWidth(raw: unknown): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return clampRailWidth(raw);
}

function parsePodCount(raw: unknown): PodCount | null {
  if (typeof raw === 'number' && VALID_POD_COUNTS.has(raw as PodCount)) {
    return raw as PodCount;
  }
  return null;
}

function parsePairPcts(raw: unknown, minPct: number): PairPcts | null {
  if (!Array.isArray(raw) || raw.length !== 2) return null;
  const a = typeof raw[0] === 'number' && Number.isFinite(raw[0]) ? raw[0] : NaN;
  const b = typeof raw[1] === 'number' && Number.isFinite(raw[1]) ? raw[1] : NaN;
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return null;
  const sum = a + b;
  const scaledA = Math.round(((a / sum) * 100) * 100) / 100;
  const scaledB = Math.round((100 - scaledA) * 100) / 100;
  if (scaledA < minPct || scaledB < minPct) return null;
  return [scaledA, scaledB];
}

function parseTriplePcts(raw: unknown, minPct: number): TriplePcts | null {
  if (!Array.isArray(raw) || raw.length !== 3) return null;
  const nums = raw.map((v) => (typeof v === 'number' && Number.isFinite(v) ? v : NaN));
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return null;
  const sum = nums[0]! + nums[1]! + nums[2]!;
  if (sum <= 0) return null;
  const s0 = Math.round(((nums[0]! / sum) * 100) * 100) / 100;
  const s1 = Math.round(((nums[1]! / sum) * 100) * 100) / 100;
  const s2 = Math.round((100 - (s0 + s1)) * 100) / 100;
  if (s0 < minPct || s1 < minPct || s2 < minPct) return null;
  return [s0, s1, s2];
}

function parsePodSplits(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length !== 6) return null;
  const out: number[] = [];
  for (const v of raw) {
    if (typeof v !== 'number' || !Number.isFinite(v)) return null;
    out.push(clampPodSplit(v));
  }
  return out;
}

function readStoredBool(key: string): boolean | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeStoredValue(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage errors
  }
}

function readStoredJson<T>(key: string, parser: (raw: unknown) => T | null): T | null {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return null;
    return parser(JSON.parse(raw));
  } catch {
    return null;
  }
}

function readStoredBounds(): ChartBounds | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEYS.bounds);
    if (raw && VALID_BOUNDS.has(raw as ChartBounds)) return raw as ChartBounds;
  } catch {
    // ignore storage errors
  }
  return null;
}

function useIsDesktopViewport(): boolean {
  const [isDesktop, setIsDesktop] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
    return window.matchMedia(DESKTOP_MEDIA_QUERY).matches;
  });

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia(DESKTOP_MEDIA_QUERY);
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    setIsDesktop(mql.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  return isDesktop;
}

function normalizeSymbol(raw: string | null | undefined): string {
  if (!raw) return '';
  const cleaned = sanitizeTickerSymbol(raw);
  if (!cleaned) return '';
  return resolveIndexQuoteSymbol(cleaned) || cleaned;
}

function getSymbolQuoteMeta(
  snapshot: CockpitSnapshot | null,
  symbol: string,
  equityBook?: EquityPriceBookSnapshot | null,
): {
  priceSubCents: number;
  bidSubCents: number;
  askSubCents: number;
  changePct: number | null;
} {
  const norm = normalizeSymbol(symbol);
  if (!norm) {
    return { priceSubCents: 0, bidSubCents: 0, askSubCents: 0, changePct: null };
  }

  let priceSubCents = 0;
  let bidSubCents = 0;
  let askSubCents = 0;
  let changePct: number | null = null;

  if (equityBook && normalizeSymbol(equityBook.symbol) === norm) {
    const topBid = equityBook.bids[0]?.priceSubCents ?? 0;
    const topAsk = equityBook.asks[0]?.priceSubCents ?? 0;
    if (topBid > 0) bidSubCents = topBid;
    if (topAsk > 0) askSubCents = topAsk;
  }

  const fromQuotes = snapshot?.underlyingQuotes?.[norm] ?? snapshot?.underlyingQuotes?.[symbol];
  if (typeof fromQuotes === 'number' && fromQuotes > 0) {
    priceSubCents = fromQuotes;
  }

  const pulse = snapshot?.marketPulse?.find((p) => normalizeSymbol(p.symbol) === norm);
  if (pulse) {
    if (priceSubCents <= 0 && pulse.priceSubCents > 0) {
      priceSubCents = pulse.priceSubCents;
    }
    if (Number.isFinite(pulse.changePct)) {
      changePct = pulse.changePct;
    }
  }

  if (snapshot?.activeChain && normalizeSymbol(snapshot.activeChain.symbol) === norm) {
    if (priceSubCents <= 0 && snapshot.activeChain.underlyingPriceSubCents > 0) {
      priceSubCents = snapshot.activeChain.underlyingPriceSubCents;
    }
    if (changePct === null && Number.isFinite(snapshot.activeChain.underlyingChangePct)) {
      changePct = snapshot.activeChain.underlyingChangePct;
    }
  }

  const eqPos = snapshot?.equityPositions?.find((p) => normalizeSymbol(p.symbol) === norm);
  if (eqPos) {
    if (priceSubCents <= 0 && eqPos.lastPriceSubCents > 0) priceSubCents = eqPos.lastPriceSubCents;
    if (bidSubCents <= 0 && eqPos.bidSubCents > 0) bidSubCents = eqPos.bidSubCents;
    if (askSubCents <= 0 && eqPos.askSubCents > 0) askSubCents = eqPos.askSubCents;
  }

  if (priceSubCents <= 0 && bidSubCents > 0 && askSubCents > 0) {
    priceSubCents = Math.round((bidSubCents + askSubCents) / 2);
  }

  return { priceSubCents, bidSubCents, askSubCents, changePct };
}

const EMPTY_STRIKES: readonly NonNullable<CockpitSnapshot['activeChain']>['strikes'][number][] =
  [];

function positionToQuote(
  pos: OptionPosition,
  chainLookup: ReadonlyMap<string, OptionContractQuote>,
): OptionContractQuote {
  const fromChain = chainLookup.get(pos.optionId);
  if (fromChain) {
    return fromChain;
  }
  return {
    optionId: pos.optionId,
    chainId: pos.chainId,
    symbol: pos.symbol,
    expirationDate: pos.expirationDate,
    strikeSubCents: pos.strikeSubCents,
    optionType: pos.optionType,
    multiplier: pos.multiplier,
    minTicks: pos.minTicks,
    bidSubCents: pos.bidSubCents,
    askSubCents: pos.askSubCents,
    markSubCents: pos.markSubCents,
    lastTradeSubCents: pos.lastTradeSubCents,
    priorCloseSubCents: pos.priorCloseSubCents,
    settleOnOpen: pos.settleOnOpen,
    delta: pos.delta,
    gamma: pos.gamma,
    theta: pos.theta,
    vega: pos.vega,
    impliedVolatility: pos.impliedVolatility,
    openInterest: pos.openInterest,
    volume: pos.volume,
    quoteAsOfMs: pos.quoteAsOfMs,
    ...(pos.overnightMarkOnly ? { overnightMarkOnly: true } : {}),
    ...(pos.overnightStaleRth ? { overnightStaleRth: true } : {}),
  };
}

function buildInitialPods(initialSymbol: string): PodConfig[] {
  const storedSplits = readStoredJson(STORAGE_KEYS.podSplits, parsePodSplits);
  const storedTimeframes = readStoredJson(STORAGE_KEYS.podTimeframes, parsePodTimeframes);
  return DEFAULT_POD_TIMEFRAMES.map((tf, idx) => ({
    symbol: initialSymbol,
    linkGroup: 0,
    timeframeId: storedTimeframes?.[idx] ?? tf,
    mode: 'option',
    pickedOptionId: null,
    chartSplitPct: storedSplits?.[idx] ?? DEFAULT_POD_SPLIT_PCT,
  }));
}

export const TosWorkspace: React.FC<TosWorkspaceProps> = React.memo(
  ({
    snapshot,
    isAuthenticated,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    isFlatteningAll = false,
    flatteningOptionIds,
    flattenLockedOptionIds,
    smartFastPace,
    smartFallbackToMarket,
    serverPreferences,
    onPersistPreference,
    onSelectSymbol,
    onSubmitOrder,
    onWalkOrder,
    onCancelOrder,
    onFlattenPosition,
    onSubmitEquityOrder,
    onWalkEquityOrder,
    onCancelEquityOrder,
    onFlattenEquityPosition,
    onCreatePriceTrigger,
    onMovePriceTrigger,
    onCancelPriceTrigger,
    onToggleTradingMode,
    onVisibleOptionIdsChange,
    timeframeRequest,
    onConsumeTimeframeRequest,
  }) => {
    const activeChainNorm = normalizeSymbol(snapshot?.activeChain?.symbol) || 'SPY';

    // Linked symbol tracks active chain and updates optimistically on local switches
    const [linkedSymbol, setLinkedSymbol] = useState<string>(activeChainNorm);
    const activeChainNormRef = useRef<string>(activeChainNorm);
    activeChainNormRef.current = activeChainNorm;
    const prevChainSymRef = useRef<string>(activeChainNorm);
    const pendingLocalSymbolRef = useRef<{ symbol: string; expiresAtMs: number } | null>(null);
    const pendingLocalTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
      return () => {
        if (pendingLocalTimerRef.current !== null) {
          clearTimeout(pendingLocalTimerRef.current);
          pendingLocalTimerRef.current = null;
        }
      };
    }, []);

    useEffect(() => {
      if (!activeChainNorm || activeChainNorm === prevChainSymRef.current) return;
      const pending = pendingLocalSymbolRef.current;
      if (pending) {
        if (activeChainNorm === pending.symbol) {
          pendingLocalSymbolRef.current = null;
          if (pendingLocalTimerRef.current !== null) {
            clearTimeout(pendingLocalTimerRef.current);
            pendingLocalTimerRef.current = null;
          }
          prevChainSymRef.current = activeChainNorm;
          setLinkedSymbol(activeChainNorm);
          return;
        }
        if (Date.now() < pending.expiresAtMs) {
          // Out-of-order earlier chain response arrived after a newer local switch — ignore without advancing prevChainSymRef!
          return;
        }
        pendingLocalSymbolRef.current = null;
        if (pendingLocalTimerRef.current !== null) {
          clearTimeout(pendingLocalTimerRef.current);
          pendingLocalTimerRef.current = null;
        }
      }
      prevChainSymRef.current = activeChainNorm;
      setLinkedSymbol(activeChainNorm);
      // External symbol switch (TopBar / CommandPalette / Watchlist hotkey): update focused pod (and its link group if linked)
      const targetIdx = focusedPodIdxRef.current;
      setPods((prev) => {
        const targetGroup = prev[targetIdx]?.linkGroup ?? 0;
        return prev.map((p, i) => {
          const shouldUpdate = i === targetIdx || (targetGroup > 0 && p.linkGroup === targetGroup);
          if (!shouldUpdate) return p;
          return { ...p, symbol: activeChainNorm, pickedOptionId: null };
        });
      });
    }, [activeChainNorm]);

    // Preferences state with server + localStorage hydration and dirty-key guard
    const dirtyPrefKeysRef = useRef<Set<string>>(new Set());

    // Default left rail closed on <1680px so 2/4/6 pods get maximum width immediately
    const [leftRailOpen, setLeftRailOpen] = useState<boolean>(() => {
      if (typeof serverPreferences?.tosLeftRailOpen === 'boolean') {
        return serverPreferences.tosLeftRailOpen;
      }
      const stored = readStoredBool(STORAGE_KEYS.leftRailOpen);
      if (stored !== null) return stored;
      return typeof window !== 'undefined' ? window.innerWidth >= 1680 : false;
    });

    const [leftRailWidthPx, setLeftRailWidthPx] = useState<number>(() => {
      const fromServer = parseRailWidth(serverPreferences?.tosLeftRailWidthPx);
      if (fromServer !== null) return fromServer;
      return readStoredJson(STORAGE_KEYS.leftRailWidthPx, parseRailWidth) ?? DEFAULT_LEFT_RAIL_WIDTH_PX;
    });

    const [podCount, setPodCount] = useState<PodCount>(() => {
      const fromServer = parsePodCount(serverPreferences?.tosPodCount);
      if (fromServer !== null) return fromServer;
      return readStoredJson(STORAGE_KEYS.podCount, parsePodCount) ?? 4;
    });

    const [col2Pcts, setCol2Pcts] = useState<PairPcts>(() => {
      const fromServer = parsePairPcts(serverPreferences?.tosColPcts, MIN_COL2_PCT);
      if (fromServer !== null) return fromServer;
      return (
        readStoredJson(STORAGE_KEYS.col2Pcts, (r) => parsePairPcts(r, MIN_COL2_PCT)) ?? [
          ...DEFAULT_COL2_PCTS,
        ]
      );
    });

    const [row2Pcts, setRow2Pcts] = useState<PairPcts>(() => {
      const fromServer = parsePairPcts(serverPreferences?.tosRowPcts, MIN_ROW2_PCT);
      if (fromServer !== null) return fromServer;
      return (
        readStoredJson(STORAGE_KEYS.row2Pcts, (r) => parsePairPcts(r, MIN_ROW2_PCT)) ?? [
          ...DEFAULT_ROW2_PCTS,
        ]
      );
    });

    const [row3Pcts, setRow3Pcts] = useState<TriplePcts>(() => {
      const fromServer = parseTriplePcts(serverPreferences?.tosRowPcts, MIN_ROW3_PCT);
      if (fromServer !== null) return fromServer;
      return (
        readStoredJson(STORAGE_KEYS.row3Pcts, (r) => parseTriplePcts(r, MIN_ROW3_PCT)) ?? [
          ...DEFAULT_ROW3_PCTS,
        ]
      );
    });

    const [showStudies, setShowStudies] = useState<boolean>(() => {
      if (typeof serverPreferences?.tosShowStudies === 'boolean') {
        return serverPreferences.tosShowStudies;
      }
      const stored = readStoredBool(STORAGE_KEYS.showStudies);
      return stored ?? true;
    });

    const [showMovingAverages, setShowMovingAverages] = useState<boolean>(() => {
      if (typeof serverPreferences?.tosShowMovingAverages === 'boolean') {
        return serverPreferences.tosShowMovingAverages;
      }
      const stored = readStoredBool(STORAGE_KEYS.showMovingAverages);
      return stored ?? true;
    });

    const [bounds, setBounds] = useState<ChartBounds>(() => {
      const raw = serverPreferences?.tosBounds;
      if (typeof raw === 'string' && VALID_BOUNDS.has(raw as ChartBounds)) {
        return raw as ChartBounds;
      }
      return readStoredBounds() ?? '24_5';
    });

    useEffect(() => {
      if (!serverPreferences) return;
      const dirty = dirtyPrefKeysRef.current;
      if (!dirty.has('tosLeftRailOpen') && typeof serverPreferences.tosLeftRailOpen === 'boolean') {
        setLeftRailOpen(serverPreferences.tosLeftRailOpen);
      }
      if (!dirty.has('tosLeftRailWidthPx')) {
        const parsedWidth = parseRailWidth(serverPreferences.tosLeftRailWidthPx);
        if (parsedWidth !== null) setLeftRailWidthPx(parsedWidth);
      }
      if (!dirty.has('tosPodCount')) {
        const parsedCount = parsePodCount(serverPreferences.tosPodCount);
        if (parsedCount !== null) setPodCount(parsedCount);
      }
      if (!dirty.has('tosColPcts')) {
        const parsedCols = parsePairPcts(serverPreferences.tosColPcts, MIN_COL2_PCT);
        if (parsedCols !== null) setCol2Pcts(parsedCols);
      }
      if (!dirty.has('tosRowPcts')) {
        const parsedRow2 = parsePairPcts(serverPreferences.tosRowPcts, MIN_ROW2_PCT);
        if (parsedRow2 !== null) setRow2Pcts(parsedRow2);
        const parsedRow3 = parseTriplePcts(serverPreferences.tosRowPcts, MIN_ROW3_PCT);
        if (parsedRow3 !== null) setRow3Pcts(parsedRow3);
      }
      if (!dirty.has('tosShowStudies') && typeof serverPreferences.tosShowStudies === 'boolean') {
        setShowStudies(serverPreferences.tosShowStudies);
      }
      if (
        !dirty.has('tosShowMovingAverages') &&
        typeof serverPreferences.tosShowMovingAverages === 'boolean'
      ) {
        setShowMovingAverages(serverPreferences.tosShowMovingAverages);
      }
      if (
        !dirty.has('tosBounds') &&
        typeof serverPreferences.tosBounds === 'string' &&
        VALID_BOUNDS.has(serverPreferences.tosBounds as ChartBounds)
      ) {
        setBounds(serverPreferences.tosBounds as ChartBounds);
      }
    }, [serverPreferences]);

    // Viewport-conditional mount prevents mounting duplicate chart canvases (ensures unique data-testids)
    const isDesktop = useIsDesktopViewport();

    // 6-pod state array (visible subset is 0..podCount-1) — each pod owns its own symbol & linkGroup (0=Unlinked)
    const [pods, setPods] = useState<PodConfig[]>(() => buildInitialPods(activeChainNorm));
    const podsRef = useRef<PodConfig[]>(pods);
    podsRef.current = pods;

    // Refs for side-effect-free handlers & drag interactions
    const [draggingHandle, setDraggingHandle] = useState<string | null>(null);
    const gridContainerRef = useRef<HTMLDivElement | null>(null);
    const podContainerRefs = useRef<Array<HTMLDivElement | null>>([null, null, null, null, null, null]);
    const activeDragCleanupRef = useRef<(() => void) | null>(null);
    const leftRailOpenRef = useRef<boolean>(leftRailOpen);
    leftRailOpenRef.current = leftRailOpen;
    const showStudiesRef = useRef<boolean>(showStudies);
    showStudiesRef.current = showStudies;
    const showMovingAveragesRef = useRef<boolean>(showMovingAverages);
    showMovingAveragesRef.current = showMovingAverages;
    const leftRailWidthRef = useRef<number>(leftRailWidthPx);
    leftRailWidthRef.current = leftRailWidthPx;
    const col2PctsRef = useRef<PairPcts>(col2Pcts);
    col2PctsRef.current = col2Pcts;
    const row2PctsRef = useRef<PairPcts>(row2Pcts);
    row2PctsRef.current = row2Pcts;
    const row3PctsRef = useRef<TriplePcts>(row3Pcts);
    row3PctsRef.current = row3Pcts;

    useEffect(() => {
      return () => {
        activeDragCleanupRef.current?.();
        activeDragCleanupRef.current = null;
      };
    }, []);

    // UI state
    const [maximizedPodIdx, setMaximizedPodIdx] = useState<number | null>(null);
    const maximizedPodIdxRef = useRef<number | null>(null);
    maximizedPodIdxRef.current = maximizedPodIdx;
    const [compactTab, setCompactTab] = useState<'pods' | 'rail'>('pods');
    const [symbolInput, setSymbolInput] = useState<string>('');
    const [editingSymbol, setEditingSymbol] = useState<boolean>(false);
    const [tapeSymbols, setTapeSymbols] = useState<string[]>(() => [...DEFAULT_TAPE_SYMBOLS]);

    // Active focused pod (0..podCount-1) — Left Rail & Sub-Toolbar target this pod (and its link group if linked)
    const [focusedPodIdx, setFocusedPodIdx] = useState<number>(0);
    const focusedPodIdxRef = useRef<number>(0);
    focusedPodIdxRef.current = focusedPodIdx;
    const podCountRef = useRef<PodCount>(podCount);
    podCountRef.current = podCount;
    const lastTimeframeSeqRef = useRef<number>(0);

    // Extra multi-symbol candle state for pods whose symbol differs from linkedSymbol
    const [extraBarsByKey, setExtraBarsByKey] = useState<Record<string, CandleBar[]>>({});
    const [extraLoadingByKey, setExtraLoadingByKey] = useState<Record<string, boolean>>({});
    const [extraErrorsByKey, setExtraErrorsByKey] = useState<Record<string, string | null>>({});

    // Escape key restores maximized chart back to grid (bubble phase so modals/CommandPalette/inputs win first)
    useEffect(() => {
      if (maximizedPodIdx === null) return;
      const onKeyDown = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
        const t = e.target as HTMLElement | null;
        if (
          t &&
          (t.tagName === 'INPUT' ||
            t.tagName === 'TEXTAREA' ||
            t.tagName === 'SELECT' ||
            t.isContentEditable)
        ) {
          return;
        }
        e.preventDefault();
        setMaximizedPodIdx(null);
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [maximizedPodIdx]);

    // Clear maximize if podCount shrinks below maximized pod
    useEffect(() => {
      if (maximizedPodIdx !== null && maximizedPodIdx >= podCount) {
        setMaximizedPodIdx(null);
      }
      if (focusedPodIdx >= podCount) {
        setFocusedPodIdx(0);
      }
    }, [maximizedPodIdx, podCount, focusedPodIdx]);

    // Compute distinct required backend intervals strictly from visible pods (0..podCount-1) matching linkedSymbol
    const requiredIntervals: FetchInterval[] = useMemo(() => {
      const seen = new Set<FetchInterval>();
      for (let i = 0; i < podCount; i++) {
        const pod = pods[i];
        if (!pod) continue;
        if ((normalizeSymbol(pod.symbol) || linkedSymbol) !== linkedSymbol) continue;
        seen.add(TILE_SPEC_BY_ID[pod.timeframeId].sourceInterval);
      }
      return ALL_FETCH_INTERVALS.filter((iv) => seen.has(iv));
    }, [pods, podCount, linkedSymbol]);

    const requiredIntervalsKey = requiredIntervals.join(',');
    const requiredIntervalsRef = useRef<FetchInterval[]>(requiredIntervals);
    requiredIntervalsRef.current = requiredIntervals;

    const activeContextKey = `${linkedSymbol}|${bounds}`;

    // Context-tagged candle state + LRU cache (max 48 entries) — prevents stale-symbol bars on Render 1!
    const [barsState, setBarsState] = useState<{ contextKey: string; data: BarsByInterval }>(() => ({
      contextKey: `${activeChainNorm}|${bounds}`,
      data: {},
    }));
    const [loadingState, setLoadingState] = useState<{
      contextKey: string;
      data: LoadingByInterval;
    }>(() => ({
      contextKey: `${activeChainNorm}|${bounds}`,
      data: {},
    }));
    const [errorsState, setErrorsState] = useState<{
      contextKey: string;
      data: ErrorsByInterval;
    }>(() => ({
      contextKey: `${activeChainNorm}|${bounds}`,
      data: {},
    }));
    const [isRefreshingAll, setIsRefreshingAll] = useState<boolean>(false);
    const candleCacheRef = useRef<Map<string, CachedBarsEntry>>(new Map());
    const fetchAbortRef = useRef<AbortController | null>(null);
    const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const rateLimitRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastIntradayRefreshMsRef = useRef<number>(0);
    const lastHigherTfRefreshMsRef = useRef<number>(0);
    const lastRefreshByIntervalRef = useRef<Partial<Record<FetchInterval, number>>>({});
    const isSimServerRef = useRef<boolean>(false);
    isSimServerRef.current = Boolean(snapshot?.isSimServer);
    const fetchSeqRef = useRef<number>(0);

    // Equity L2 book state + abort-managed manual refresh nonce
    const [equityBook, setEquityBook] = useState<EquityPriceBookSnapshot | null>(null);
    const [l2RefreshNonce, setL2RefreshNonce] = useState<number>(0);
    const prevL2SymbolRef = useRef<string>(linkedSymbol);

    // Keep latest rate-limit deadline & errors in refs so timers & recovery effects never use stale closures
    const rateLimitedUntilRef = useRef<number>(0);
    rateLimitedUntilRef.current = snapshot?.rateLimitedUntilMs ?? 0;
    const errorsStateRef = useRef(errorsState);
    errorsStateRef.current = errorsState;
    const prevTransportStateRef = useRef(snapshot?.transportState);
    const prevRateLimitedUntilMsRef = useRef<number>(0);
    const transportRecoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    // LRU cache helpers
    const readCachedBars = useCallback(
      (sym: string, interval: FetchInterval, b: ChartBounds, allowStale = false): CandleBar[] | null => {
        const key = `${sym}|${interval}|${b}`;
        const cache = candleCacheRef.current;
        const entry = cache.get(key);
        if (!entry) return null;
        const ttl = getCacheTtlMs(interval);
        const isFresh = Date.now() - entry.cachedAtMs <= ttl;
        if (!isFresh && !allowStale) return null;
        cache.delete(key);
        cache.set(key, entry);
        return entry.bars;
      },
      [],
    );

    const writeCachedBars = useCallback(
      (sym: string, interval: FetchInterval, b: ChartBounds, bars: CandleBar[]) => {
        const key = `${sym}|${interval}|${b}`;
        const cache = candleCacheRef.current;
        cache.delete(key);
        cache.set(key, { bars, cachedAtMs: Date.now() });
        while (cache.size > CACHE_MAX_ENTRIES) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey === undefined) break;
          cache.delete(oldestKey);
        }
      },
      [],
    );

    const fetchWave = useCallback(
      async (
        sym: string,
        intervals: readonly FetchInterval[],
        b: ChartBounds,
        signal: AbortSignal,
        seq: number,
        forceRefresh: boolean,
      ) => {
        const targetContextKey = `${sym}|${b}`;
        const toFetch = intervals.filter(
          (iv) => forceRefresh || readCachedBars(sym, iv, b, false) === null,
        );
        if (toFetch.length === 0) return;

        // Respect Robinhood MCP rate-limit cooldown before dispatching any wave
        if (rateLimitedUntilRef.current > Date.now()) {
          setLoadingState((prev) => {
            if (prev.contextKey !== targetContextKey) return prev;
            const next = { ...prev.data };
            for (const iv of toFetch) next[iv] = false;
            return { contextKey: targetContextKey, data: next };
          });
          return;
        }

        setLoadingState((prev) => {
          const base = prev.contextKey === targetContextKey ? prev.data : {};
          const next = { ...base };
          for (const iv of toFetch) next[iv] = true;
          return { contextKey: targetContextKey, data: next };
        });
        setErrorsState((prev) => {
          const base = prev.contextKey === targetContextKey ? prev.data : {};
          const next = { ...base };
          for (const iv of toFetch) next[iv] = null;
          return { contextKey: targetContextKey, data: next };
        });

        const settled = await Promise.allSettled(
          toFetch.map(async (iv) => {
            const res = await cockpitApi.getChartCandles([sym], iv, b, signal);
            const chartData = res.charts[sym] ?? Object.values(res.charts)[0] ?? null;
            return { interval: iv, bars: chartData?.bars ?? [] };
          }),
        );

        if (signal.aborted || seq !== fetchSeqRef.current) return;

        const updates: BarsByInterval = {};
        const errorUpdates: ErrorsByInterval = {};
        let refreshedIntraday = false;
        let refreshedHigherTf = false;
        for (let idx = 0; idx < settled.length; idx++) {
          const item = settled[idx]!;
          const iv = toFetch[idx]!;
          if (item.status === 'fulfilled') {
            errorUpdates[iv] = null;
            // Never cache transient empty [] responses or wipe SWR bars
            if (item.value.bars.length > 0) {
              writeCachedBars(sym, iv, b, item.value.bars);
              updates[iv] = item.value.bars;
              lastRefreshByIntervalRef.current[iv] = Date.now();
              if (INTRADAY_SET.has(iv)) refreshedIntraday = true;
              if (HIGHER_TF_SET.has(iv)) refreshedHigherTf = true;
            }
          } else {
            const reason = item.reason;
            if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
              errorUpdates[iv] =
                reason instanceof Error && reason.message ? reason.message : 'Candle fetch failed';
            }
          }
        }
        if (refreshedIntraday) {
          lastIntradayRefreshMsRef.current = Date.now();
        }
        if (refreshedHigherTf) {
          lastHigherTfRefreshMsRef.current = Date.now();
        }

        if (Object.keys(updates).length > 0) {
          setBarsState((prev) => ({
            contextKey: targetContextKey,
            data: prev.contextKey === targetContextKey ? { ...prev.data, ...updates } : updates,
          }));
        }
        if (Object.keys(errorUpdates).length > 0) {
          setErrorsState((prev) => ({
            contextKey: targetContextKey,
            data:
              prev.contextKey === targetContextKey
                ? { ...prev.data, ...errorUpdates }
                : errorUpdates,
          }));
        }
        setLoadingState((prev) => {
          const base = prev.contextKey === targetContextKey ? prev.data : {};
          const next = { ...base };
          for (const iv of toFetch) next[iv] = false;
          return { contextKey: targetContextKey, data: next };
        });
      },
      [readCachedBars, writeCachedBars],
    );

    const loadVisibleTimeframes = useCallback(
      async (
        sym: string,
        b: ChartBounds,
        intervals: readonly FetchInterval[],
        forceRefresh: boolean,
      ) => {
        if (!isAuthenticated || !sym || intervals.length === 0) return;

        if (debounceTimerRef.current !== null) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        if (rateLimitRetryTimerRef.current !== null) {
          clearTimeout(rateLimitRetryTimerRef.current);
          rateLimitRetryTimerRef.current = null;
        }
        const targetContextKey = `${sym}|${b}`;
        fetchAbortRef.current?.abort();
        const controller = new AbortController();
        fetchAbortRef.current = controller;
        const seq = ++fetchSeqRef.current;

        const scheduleRateLimitRetry = () => {
          const waitMs = Math.max(150, rateLimitedUntilRef.current - Date.now() + 150);
          if (rateLimitRetryTimerRef.current !== null) {
            clearTimeout(rateLimitRetryTimerRef.current);
          }
          rateLimitRetryTimerRef.current = setTimeout(() => {
            rateLimitRetryTimerRef.current = null;
            if (seq !== fetchSeqRef.current) return;
            void loadVisibleTimeframes(sym, b, intervals, forceRefresh);
          }, waitMs);
        };

        const isRateLimitedNow = rateLimitedUntilRef.current > Date.now();

        // Instant 0ms hydration from LRU cache (fresh or stale SWR) before network
        const hydrated: BarsByInterval = {};
        const initialLoading: LoadingByInterval = {};
        for (const iv of intervals) {
          const staleOrFresh = readCachedBars(sym, iv, b, true);
          hydrated[iv] = staleOrFresh ?? EMPTY_BARS;
          initialLoading[iv] =
            !isRateLimitedNow && (forceRefresh || readCachedBars(sym, iv, b, false) === null);
        }
        setBarsState((prev) => ({
          contextKey: targetContextKey,
          data: prev.contextKey === targetContextKey ? { ...prev.data, ...hydrated } : hydrated,
        }));
        setLoadingState((prev) => ({
          contextKey: targetContextKey,
          data:
            prev.contextKey === targetContextKey
              ? { ...prev.data, ...initialLoading }
              : initialLoading,
        }));

        if (isRateLimitedNow) {
          setIsRefreshingAll(false);
          scheduleRateLimitRetry();
          return;
        }

        if (forceRefresh) setIsRefreshingAll(true);

        try {
          // Gentle waves of at most 3 intervals strictly for visible pods
          for (let offset = 0; offset < intervals.length; offset += WAVE_SIZE) {
            if (controller.signal.aborted || seq !== fetchSeqRef.current) return;
            if (rateLimitedUntilRef.current > Date.now()) {
              scheduleRateLimitRetry();
              return;
            }
            const wave = intervals.slice(offset, offset + WAVE_SIZE);
            await fetchWave(sym, wave, b, controller.signal, seq, forceRefresh);
          }
        } finally {
          if (seq === fetchSeqRef.current) {
            setIsRefreshingAll(false);
            setLoadingState((prev) => {
              if (prev.contextKey !== targetContextKey) return prev;
              const next: LoadingByInterval = { ...prev.data };
              for (const iv of intervals) next[iv] = false;
              return { contextKey: targetContextKey, data: next };
            });
          }
        }
      },
      [fetchWave, isAuthenticated, readCachedBars],
    );

    // Fetch ONLY distinct intervals required by currently visible pods (0ms cache hit; 150ms debounce on miss)
    useEffect(() => {
      if (debounceTimerRef.current !== null) {
        clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (rateLimitRetryTimerRef.current !== null) {
        clearTimeout(rateLimitRetryTimerRef.current);
        rateLimitRetryTimerRef.current = null;
      }
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      fetchSeqRef.current += 1;
      setIsRefreshingAll(false);

      const cleanupFetches = () => {
        if (debounceTimerRef.current !== null) {
          clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = null;
        }
        if (rateLimitRetryTimerRef.current !== null) {
          clearTimeout(rateLimitRetryTimerRef.current);
          rateLimitRetryTimerRef.current = null;
        }
        fetchAbortRef.current?.abort();
        fetchAbortRef.current = null;
        fetchSeqRef.current += 1;
      };

      const intervals = requiredIntervalsRef.current;
      if (!isAuthenticated || !linkedSymbol || intervals.length === 0) {
        return cleanupFetches;
      }
      const targetContextKey = `${linkedSymbol}|${bounds}`;

      const hydrated: BarsByInterval = {};
      let hasCacheMiss = false;
      for (const iv of intervals) {
        const fresh = readCachedBars(linkedSymbol, iv, bounds, false);
        if (fresh !== null) {
          hydrated[iv] = fresh;
        } else {
          hasCacheMiss = true;
          hydrated[iv] = readCachedBars(linkedSymbol, iv, bounds, true) ?? EMPTY_BARS;
        }
      }
      setBarsState((prev) => ({
        contextKey: targetContextKey,
        data: prev.contextKey === targetContextKey ? { ...prev.data, ...hydrated } : hydrated,
      }));

      if (!hasCacheMiss) {
        const clearedLoading: LoadingByInterval = {};
        for (const iv of intervals) clearedLoading[iv] = false;
        setLoadingState({ contextKey: targetContextKey, data: clearedLoading });
        return cleanupFetches;
      }

      if (rateLimitedUntilRef.current > Date.now()) {
        const clearedLoading: LoadingByInterval = {};
        for (const iv of intervals) clearedLoading[iv] = false;
        setLoadingState({ contextKey: targetContextKey, data: clearedLoading });
        const retryDelayMs = Math.max(150, rateLimitedUntilRef.current - Date.now() + 150);
        const scheduledSeq = fetchSeqRef.current;
        rateLimitRetryTimerRef.current = setTimeout(() => {
          rateLimitRetryTimerRef.current = null;
          if (scheduledSeq !== fetchSeqRef.current) return;
          void loadVisibleTimeframes(linkedSymbol, bounds, intervals, false);
        }, retryDelayMs);
        return cleanupFetches;
      }

      const pendingLoading: LoadingByInterval = {};
      for (const iv of intervals) {
        pendingLoading[iv] = readCachedBars(linkedSymbol, iv, bounds, false) === null;
      }
      setLoadingState({ contextKey: targetContextKey, data: pendingLoading });

      debounceTimerRef.current = setTimeout(() => {
        debounceTimerRef.current = null;
        void loadVisibleTimeframes(linkedSymbol, bounds, intervals, false);
      }, SYMBOL_SWITCH_DEBOUNCE_MS);

      return cleanupFetches;
    }, [
      isAuthenticated,
      linkedSymbol,
      bounds,
      requiredIntervalsKey,
      loadVisibleTimeframes,
      readCachedBars,
    ]);

    // Periodic refresh + visibilitychange catch-up for visible intraday (30s) and active-session D/Wk/Mo (60s) pods
    useEffect(() => {
      const intradayTargets = requiredIntervalsRef.current.filter((iv) => INTRADAY_SET.has(iv));
      const higherTfTargets = requiredIntervalsRef.current.filter((iv) => HIGHER_TF_SET.has(iv));
      if (
        !isAuthenticated ||
        !linkedSymbol ||
        (intradayTargets.length === 0 && higherTfTargets.length === 0)
      ) {
        return;
      }
      const targetContextKey = `${linkedSymbol}|${bounds}`;
      let activeAbort: AbortController | null = null;

      const shouldRefreshHigherTf = (nowMs: number): boolean => {
        if (higherTfTargets.length === 0) return false;
        const hasEmptyHigherTf = higherTfTargets.some(
          (iv) => (readCachedBars(linkedSymbol, iv, bounds, true)?.length ?? 0) === 0,
        );
        if (hasEmptyHigherTf) return true;
        if (nowMs - lastHigherTfRefreshMsRef.current < HIGHER_TF_REFRESH_MS - 3_000) return false;
        if (isSimServerRef.current) return true;
        const rthWin = getUsEquityRegularSessionWindowMs(nowMs);
        return Boolean(rthWin && nowMs >= rthWin.openMs);
      };

      const runPeriodicRefresh = () => {
        if (typeof document !== 'undefined' && document.hidden) return;
        const nowMs = Date.now();
        if (rateLimitedUntilRef.current > nowMs) return;
        const dueIntradayTargets = intradayTargets.filter((iv) => {
          if ((readCachedBars(linkedSymbol, iv, bounds, true)?.length ?? 0) === 0) return true;
          const lastMs = lastRefreshByIntervalRef.current[iv] ?? 0;
          return nowMs - lastMs >= Math.max(2_000, getIntervalRefreshPeriodMs(iv) - 1_000);
        });
        const includeHigherTf = shouldRefreshHigherTf(nowMs);
        const batchTargets: FetchInterval[] = includeHigherTf
          ? [...dueIntradayTargets, ...higherTfTargets]
          : dueIntradayTargets;
        if (batchTargets.length === 0) return;

        activeAbort?.abort();
        const controller = new AbortController();
        activeAbort = controller;
        const seq = fetchSeqRef.current;
        void Promise.allSettled(
          batchTargets.map(async (iv) => {
            const res = await cockpitApi.getChartCandles([linkedSymbol], iv, bounds, controller.signal);
            const chartData = res.charts[linkedSymbol] ?? Object.values(res.charts)[0] ?? null;
            return { interval: iv, bars: chartData?.bars ?? [] };
          }),
        ).then((settled) => {
          if (controller.signal.aborted || seq !== fetchSeqRef.current) return;
          const updates: BarsByInterval = {};
          const errorUpdates: ErrorsByInterval = {};
          const doneMs = Date.now();
          for (let idx = 0; idx < settled.length; idx++) {
            const item = settled[idx]!;
            const iv = batchTargets[idx]!;
            if (item.status === 'fulfilled') {
              errorUpdates[iv] = null;
              lastRefreshByIntervalRef.current[iv] = doneMs;
              if (item.value.bars.length > 0) {
                writeCachedBars(linkedSymbol, iv, bounds, item.value.bars);
                updates[iv] = item.value.bars;
              }
            } else {
              const reason = item.reason;
              if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
                errorUpdates[iv] =
                  reason instanceof Error && reason.message ? reason.message : 'Candle fetch failed';
              }
            }
          }
          if (dueIntradayTargets.length > 0) {
            lastIntradayRefreshMsRef.current = doneMs;
          }
          if (includeHigherTf) {
            lastHigherTfRefreshMsRef.current = doneMs;
          }
          if (Object.keys(updates).length > 0) {
            setBarsState((prev) =>
              prev.contextKey === targetContextKey
                ? { contextKey: targetContextKey, data: { ...prev.data, ...updates } }
                : prev,
            );
          }
          if (Object.keys(errorUpdates).length > 0) {
            setErrorsState((prev) => ({
              contextKey: targetContextKey,
              data:
                prev.contextKey === targetContextKey
                  ? { ...prev.data, ...errorUpdates }
                  : errorUpdates,
            }));
          }
        });
      };

      const refreshIntervalMs = getIntradayRefreshMs(intradayTargets);
      const timer = setInterval(runPeriodicRefresh, refreshIntervalMs);

      const handleVisibilityChange = () => {
        if (document.visibilityState !== 'visible') return;
        const nowMs = Date.now();
        const intradayDue =
          intradayTargets.length > 0 &&
          nowMs - lastIntradayRefreshMsRef.current >= Math.max(2_000, refreshIntervalMs - 2_000);
        if (intradayDue || shouldRefreshHigherTf(nowMs)) {
          runPeriodicRefresh();
        }
      };
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', handleVisibilityChange);
      }

      return () => {
        clearInterval(timer);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', handleVisibilityChange);
        }
        activeAbort?.abort();
      };
    }, [isAuthenticated, linkedSymbol, bounds, requiredIntervalsKey, readCachedBars, writeCachedBars]);

    // Re-fetch empty or errored visible timeframes immediately when transport reaches READY on cold boot
    useEffect(() => {
      const curState = snapshot?.transportState;
      const prevState = prevTransportStateRef.current;
      prevTransportStateRef.current = curState;
      if (!isAuthenticated || !linkedSymbol || curState !== 'READY' || prevState === 'READY') return;
      const intervals = requiredIntervalsRef.current;
      if (intervals.length === 0) return;
      const targetContextKey = `${linkedSymbol}|${bounds}`;
      const curErrors = errorsStateRef.current.contextKey === targetContextKey ? errorsStateRef.current.data : {};
      const needsFetch = intervals.some(
        (iv) =>
          (readCachedBars(linkedSymbol, iv, bounds, true)?.length ?? 0) === 0 ||
          Boolean(curErrors[iv]),
      );
      if (needsFetch) {
        void loadVisibleTimeframes(linkedSymbol, bounds, intervals, false);
      }
    }, [
      snapshot?.transportState,
      isAuthenticated,
      linkedSymbol,
      bounds,
      readCachedBars,
      loadVisibleTimeframes,
    ]);

    // Re-fetch empty or errored visible timeframes as soon as rateLimitedUntilMs cooldown elapses (or clears to null/0)
    useEffect(() => {
      if (transportRecoveryTimerRef.current !== null) {
        clearTimeout(transportRecoveryTimerRef.current);
        transportRecoveryTimerRef.current = null;
      }
      const untilMs = snapshot?.rateLimitedUntilMs ?? 0;
      const prevUntil = prevRateLimitedUntilMsRef.current;
      prevRateLimitedUntilMsRef.current = untilMs;
      if (!isAuthenticated || !linkedSymbol) return;
      const triggerIfNeeded = () => {
        const intervals = requiredIntervalsRef.current;
        if (intervals.length === 0) return;
        const targetContextKey = `${linkedSymbol}|${bounds}`;
        const curErrors = errorsStateRef.current.contextKey === targetContextKey ? errorsStateRef.current.data : {};
        const needsFetch = intervals.some(
          (iv) =>
            (readCachedBars(linkedSymbol, iv, bounds, true)?.length ?? 0) === 0 ||
            Boolean(curErrors[iv]),
        );
        if (needsFetch) {
          void loadVisibleTimeframes(linkedSymbol, bounds, intervals, false);
        }
      };
      const decision = decideRateLimitRecoveryAction({
        prevUntilMs: prevUntil,
        nextUntilMs: untilMs,
        nowMs: Date.now(),
      });
      if (decision.kind === 'noop') return;
      if (decision.kind === 'trigger_now') {
        triggerIfNeeded();
        return;
      }
      transportRecoveryTimerRef.current = setTimeout(() => {
        transportRecoveryTimerRef.current = null;
        triggerIfNeeded();
      }, decision.delayMs);
      return () => {
        if (transportRecoveryTimerRef.current !== null) {
          clearTimeout(transportRecoveryTimerRef.current);
          transportRecoveryTimerRef.current = null;
        }
      };
    }, [
      snapshot?.rateLimitedUntilMs,
      isAuthenticated,
      linkedSymbol,
      bounds,
      readCachedBars,
      loadVisibleTimeframes,
    ]);

    // Gate L2 polling off outside US extended trading hours on real servers (sim stays live for testing)
    const l2MinuteBucket =
      snapshot?.serverNowMs && snapshot.serverNowMs > 0
        ? Math.floor(snapshot.serverNowMs / 60_000)
        : 0;
    const isL2MarketClosed = useMemo(() => {
      if (snapshot?.isSimServer) return false;
      const nowMs = l2MinuteBucket > 0 ? l2MinuteBucket * 60_000 : Date.now();
      return !isUsEquityExtendedSessionOpen(nowMs);
    }, [snapshot?.isSimServer, l2MinuteBucket]);

    // Equity L2 Price Book polling (abort-managed on symbol switch, manual refresh, and 5s interval)
    useEffect(() => {
      const symbolChanged = prevL2SymbolRef.current !== linkedSymbol;
      prevL2SymbolRef.current = linkedSymbol;
      if (symbolChanged || CASH_INDEX_SYMBOLS.has(linkedSymbol)) {
        setEquityBook(null);
      }
      if (
        !isAuthenticated ||
        !linkedSymbol ||
        CASH_INDEX_SYMBOLS.has(linkedSymbol) ||
        isL2MarketClosed
      ) {
        return;
      }

      let disposed = false;
      let activeController: AbortController | null = null;

      const pollBook = async (isBackgroundPoll: boolean) => {
        if (disposed) return;
        if (isBackgroundPoll && typeof document !== 'undefined' && document.hidden) return;
        if (rateLimitedUntilRef.current > Date.now()) return;
        activeController?.abort();
        const controller = new AbortController();
        activeController = controller;
        try {
          const book = await cockpitApi.getEquityPriceBook(linkedSymbol, controller.signal);
          if (!disposed && !controller.signal.aborted && book) {
            setEquityBook(book);
          }
        } catch {
          // Non-fatal: L2 book may be unavailable for some tickers or during cooldown
        }
      };

      void pollBook(false);
      const timer = setInterval(() => {
        void pollBook(true);
      }, L2_POLL_MS);

      return () => {
        disposed = true;
        clearInterval(timer);
        activeController?.abort();
      };
    }, [isAuthenticated, linkedSymbol, l2RefreshNonce, isL2MarketClosed]);

    // Always gate bars to the current (linkedSymbol|bounds) context — zero stale-symbol Render 1 bleed!
    const activeBarsByInterval: BarsByInterval = useMemo(() => {
      if (barsState.contextKey === activeContextKey) {
        return barsState.data;
      }
      const fallback: BarsByInterval = {};
      for (const iv of ALL_FETCH_INTERVALS) {
        const entry = candleCacheRef.current.get(`${linkedSymbol}|${iv}|${bounds}`);
        fallback[iv] = entry ? entry.bars : EMPTY_BARS;
      }
      return fallback;
    }, [barsState, activeContextKey, linkedSymbol, bounds]);

    const activeLoadingByInterval: LoadingByInterval =
      loadingState.contextKey === activeContextKey ? loadingState.data : {};

    const activeErrorsByInterval: ErrorsByInterval =
      errorsState.contextKey === activeContextKey ? errorsState.data : {};

    const firstVisibleError = useMemo(() => {
      for (const iv of requiredIntervals) {
        const msg = activeErrorsByInterval[iv];
        if (msg) return msg;
      }
      return null;
    }, [requiredIntervals, activeErrorsByInterval]);

    // Strictly gate L2 book to current linkedSymbol so stale depth never leaks across switches
    const matchedEquityBook: EquityPriceBookSnapshot | null =
      equityBook && normalizeSymbol(equityBook.symbol) === linkedSymbol ? equityBook : null;

    // Smart Option Slot Defaults & Available Options List
    const activeAccountPositions = useMemo(() => {
      const list = snapshot?.optionPositions ?? [];
      const acct = snapshot?.activeAccountNumber;
      return list.filter((p) => p.quantity > 0 && (!acct || p.accountNumber === acct));
    }, [snapshot?.optionPositions, snapshot?.activeAccountNumber]);

    // Single shared ATM-sorted strike array used by both availableOptions and resolvedPods
    const atmSortedStrikes = useMemo(() => {
      const chain = snapshot?.activeChain;
      if (!chain || chain.strikes.length === 0) return EMPTY_STRIKES;
      const spot = chain.underlyingPriceSubCents;
      return [...chain.strikes].sort(
        (a, b) => Math.abs(a.strikeSubCents - spot) - Math.abs(b.strikeSubCents - spot),
      );
    }, [snapshot?.activeChain]);

    const { availableOptions, positionByOptionId } = useMemo(() => {
      const chainQuoteById = new Map<string, OptionContractQuote>();
      const chain = snapshot?.activeChain;
      if (chain) {
        for (const row of chain.strikes) {
          if (row.call) chainQuoteById.set(row.call.optionId, row.call);
          if (row.put) chainQuoteById.set(row.put.optionId, row.put);
        }
      }

      const posMap = new Map<string, OptionPosition>();
      for (const pos of activeAccountPositions) {
        posMap.set(pos.optionId, pos);
      }

      const ordered: OptionContractQuote[] = [];
      const seen = new Set<string>();
      const pushUnique = (q: OptionContractQuote) => {
        if (!q.optionId || seen.has(q.optionId)) return;
        seen.add(q.optionId);
        ordered.push(q);
      };

      // 1. Held positions matching linked symbol first
      for (const pos of activeAccountPositions) {
        if (normalizeSymbol(pos.symbol) === linkedSymbol) {
          pushUnique(positionToQuote(pos, chainQuoteById));
        }
      }

      // 2. Remaining held positions on active account
      for (const pos of activeAccountPositions) {
        if (normalizeSymbol(pos.symbol) !== linkedSymbol) {
          pushUnique(positionToQuote(pos, chainQuoteById));
        }
      }

      // 3. ATM / near-ATM calls and puts from activeChain (reusing shared ATM-sorted strikes)
      if (atmSortedStrikes.length > 0) {
        for (const row of atmSortedStrikes.slice(0, 12)) {
          if (row.call) pushUnique(row.call);
          if (row.put) pushUnique(row.put);
        }
      }

      return { availableOptions: ordered, positionByOptionId: posMap };
    }, [activeAccountPositions, snapshot?.activeChain, atmSortedStrikes, linkedSymbol]);

    // Resolve distinct smart default contracts across pods 0..5
    const resolvedPods = useMemo(() => {
      const optionById = new Map<string, OptionContractQuote>();
      for (const q of availableOptions) optionById.set(q.optionId, q);

      const chain = snapshot?.activeChain;
      const chainMatchesLinked = chain && normalizeSymbol(chain.symbol) === linkedSymbol;

      let atmCall: OptionContractQuote | null = null;
      let atmPut: OptionContractQuote | null = null;
      if (chainMatchesLinked && atmSortedStrikes.length > 0) {
        for (const row of atmSortedStrikes) {
          if (!atmCall && row.call) atmCall = row.call;
          if (!atmPut && row.put) atmPut = row.put;
          if (atmCall && atmPut) break;
        }
      }

      const usedIds = new Set<string>();
      // Reserve explicit user picks first so auto-defaults on sibling pods pick distinct contracts
      for (let i = 0; i < pods.length; i++) {
        const picked = pods[i]?.pickedOptionId;
        if (picked && optionById.has(picked)) {
          usedIds.add(picked);
        }
      }

      // Pre-group positions and available options by normalized symbol in O(N) before the pod loop
      const positionsBySym = new Map<string, OptionPosition[]>();
      for (const p of activeAccountPositions) {
        const s = normalizeSymbol(p.symbol);
        let arr = positionsBySym.get(s);
        if (!arr) {
          arr = [];
          positionsBySym.set(s, arr);
        }
        arr.push(p);
      }
      const optionsBySym = new Map<string, OptionContractQuote[]>();
      for (const q of availableOptions) {
        const s = normalizeSymbol(q.symbol);
        let arr = optionsBySym.get(s);
        if (!arr) {
          arr = [];
          optionsBySym.set(s, arr);
        }
        arr.push(q);
      }

      // Resolve distinct smart default contracts across pods 0..5, strictly scoped to each pod's own symbol
      // (never silently pulling an unrelated ticker's held option into a pod showing a different chart)
      const results: Array<{
        quote: OptionContractQuote | null;
        position: OptionPosition | null;
      }> = [];

      for (let idx = 0; idx < pods.length; idx++) {
        const pod = pods[idx]!;
        const podSym = normalizeSymbol(pod.symbol) || linkedSymbol;
        const podHeld = positionsBySym.get(podSym) ?? [];
        const podOptions = optionsBySym.get(podSym) ?? EMPTY_OPTIONS;
        const pickedQuote = pod.pickedOptionId ? optionById.get(pod.pickedOptionId) : undefined;
        let resolved: OptionContractQuote | null =
          pickedQuote && normalizeSymbol(pickedQuote.symbol) === podSym ? pickedQuote : null;

        if (!resolved) {
          const isLinkedChain = chainMatchesLinked && podSym === linkedSymbol;
          if (idx === 0) {
            const heldCall = podHeld.find(
              (p) => p.optionType === 'call' && !usedIds.has(p.optionId),
            );
            const fallbackHeld = podHeld.find((p) => !usedIds.has(p.optionId));
            const pickedHeld = heldCall ?? fallbackHeld ?? null;
            if (pickedHeld) {
              resolved = optionById.get(pickedHeld.optionId) ?? null;
            }
            if (!resolved && isLinkedChain && atmCall && !usedIds.has(atmCall.optionId)) {
              resolved = atmCall;
            }
          } else if (idx === 1) {
            const pod0Type = results[0]?.quote?.optionType;
            const preferredType = pod0Type === 'call' ? 'put' : 'call';
            const heldPref = podHeld.find(
              (p) => p.optionType === preferredType && !usedIds.has(p.optionId),
            );
            const fallbackHeld = podHeld.find((p) => !usedIds.has(p.optionId));
            const pickedHeld = heldPref ?? fallbackHeld ?? null;
            if (pickedHeld) {
              resolved = optionById.get(pickedHeld.optionId) ?? null;
            }
            if (!resolved && isLinkedChain && atmPut && !usedIds.has(atmPut.optionId)) {
              resolved = atmPut;
            } else if (!resolved && isLinkedChain && atmCall && !usedIds.has(atmCall.optionId)) {
              resolved = atmCall;
            }
          } else {
            const heldUnused = podHeld.find((p) => !usedIds.has(p.optionId));
            if (heldUnused) {
              resolved = optionById.get(heldUnused.optionId) ?? null;
            }
          }

          if (!resolved) {
            resolved = podOptions.find((q) => !usedIds.has(q.optionId)) ?? null;
          }
          if (!resolved && podOptions.length > 0) {
            resolved = podOptions[idx % podOptions.length] ?? null;
          }
        }

        if (resolved) {
          usedIds.add(resolved.optionId);
        }

        results.push({
          quote: resolved,
          position: resolved ? (positionByOptionId.get(resolved.optionId) ?? null) : null,
        });
      }

      return results;
    }, [
      availableOptions,
      activeAccountPositions,
      linkedSymbol,
      snapshot?.activeChain,
      atmSortedStrikes,
      pods,
      positionByOptionId,
    ]);

    // Report visible active option pods to parent for multi-pod server quote focus pinning
    const lastReportedVisibleKeyRef = useRef<string>('');
    useEffect(() => {
      if (!onVisibleOptionIdsChange) return;
      const ids: string[] = [];
      const seen = new Set<string>();
      for (let i = 0; i < podCount; i++) {
        if (pods[i]?.mode !== 'option') continue;
        const optId = resolvedPods[i]?.quote?.optionId;
        if (optId && !seen.has(optId)) {
          seen.add(optId);
          ids.push(optId);
        }
      }
      const key = ids.join(',');
      if (key === lastReportedVisibleKeyRef.current) return;
      lastReportedVisibleKeyRef.current = key;
      onVisibleOptionIdsChange(ids);
    }, [resolvedPods, pods, podCount, onVisibleOptionIdsChange]);

    useEffect(() => {
      return () => {
        if (lastReportedVisibleKeyRef.current !== '') {
          lastReportedVisibleKeyRef.current = '';
          onVisibleOptionIdsChange?.([]);
        }
      };
    }, [onVisibleOptionIdsChange]);

    // Live Time & Sales Tape Synthesis (100% real telemetry from quotes, L2 book & option updates)
    const [tapeBySymbol, setTapeBySymbol] = useState<Record<string, TosTapePrint[]>>({});
    const [optionTapeById, setOptionTapeById] = useState<Record<string, TosTapePrint[]>>({});
    const printSeqRef = useRef<number>(0);

    const lastEquityObsRef = useRef<
      Map<
        string,
        {
          priceSubCents: number;
          topBidSize: number;
          topAskSize: number;
          bookAsOfMs: number;
          barVol: number;
        }
      >
    >(new Map());

    const lastOptionObsRef = useRef<
      Map<
        string,
        {
          priceSubCents: number;
          bidSubCents: number;
          askSubCents: number;
          volume: number;
        }
      >
    >(new Map());

    const snapshotRef = useRef<CockpitSnapshot | null>(snapshot);
    snapshotRef.current = snapshot;

    // Track real underlying quote / L2 updates for linkedSymbol + tapeSymbols + quick symbols
    useEffect(() => {
      const snap = snapshotRef.current;
      if (!snap && !matchedEquityBook) return;
      const tracked = new Set<string>([
        linkedSymbol,
        ...tapeSymbols,
        ...QUICK_TICKER_SYMBOLS,
      ]);
      const nowMs = snap?.serverNowMs && snap.serverNowMs > 0 ? snap.serverNowMs : Date.now();
      const latest5mBars = activeBarsByInterval['5minute'] ?? EMPTY_BARS;
      const latest5mBarVol =
        latest5mBars.length > 0 ? latest5mBars[latest5mBars.length - 1]!.volume : 0;

      const nextPrints: Record<string, TosTapePrint> = {};

      for (const rawSym of tracked) {
        const sym = normalizeSymbol(rawSym);
        if (!sym) continue;
        const isLinked = sym === linkedSymbol;
        const bookForSym = isLinked ? matchedEquityBook : null;
        const meta = getSymbolQuoteMeta(snap, sym, bookForSym);
        if (meta.priceSubCents <= 0) continue;

        const topBidSize = bookForSym?.bids[0]?.quantity ?? 0;
        const topAskSize = bookForSym?.asks[0]?.quantity ?? 0;
        const bookAsOfMs = bookForSym?.asOfMs ?? 0;
        const curBarVol = isLinked ? latest5mBarVol : 0;

        const prev = lastEquityObsRef.current.get(sym);
        if (!prev) {
          const seedSize =
            topAskSize > 0
              ? topAskSize
              : topBidSize > 0
                ? topBidSize
                : curBarVol > 0
                  ? Math.min(99_999, Math.max(1, Math.round(curBarVol)))
                  : 100;
          lastEquityObsRef.current.set(sym, {
            priceSubCents: meta.priceSubCents,
            topBidSize,
            topAskSize,
            bookAsOfMs,
            barVol: curBarVol,
          });
          nextPrints[sym] = {
            id: `eq-${sym}-${++printSeqRef.current}`,
            tsMs: bookAsOfMs > 0 ? bookAsOfMs : nowMs,
            priceSubCents: meta.priceSubCents,
            size: seedSize,
            side: 'flat',
          };
          continue;
        }

        const priceChanged = meta.priceSubCents !== prev.priceSubCents;
        const bookTicked =
          bookForSym !== null &&
          bookAsOfMs > prev.bookAsOfMs &&
          (topBidSize !== prev.topBidSize || topAskSize !== prev.topAskSize);

        if (!priceChanged && !bookTicked) {
          if (curBarVol !== prev.barVol) {
            prev.barVol = curBarVol;
          }
          continue;
        }

        const barVolDelta = curBarVol > prev.barVol ? Math.round(curBarVol - prev.barVol) : 0;
        let side: 'up' | 'down' | 'flat' = 'flat';
        if (meta.priceSubCents > prev.priceSubCents) {
          side = 'up';
        } else if (meta.priceSubCents < prev.priceSubCents) {
          side = 'down';
        } else if (meta.askSubCents > 0 && meta.priceSubCents >= meta.askSubCents) {
          side = 'up';
        } else if (meta.bidSubCents > 0 && meta.priceSubCents <= meta.bidSubCents) {
          side = 'down';
        } else if (topAskSize < prev.topAskSize) {
          side = 'up';
        } else if (topBidSize < prev.topBidSize) {
          side = 'down';
        }

        const l2Delta =
          side === 'up'
            ? Math.abs(topAskSize - prev.topAskSize) || topAskSize
            : side === 'down'
              ? Math.abs(topBidSize - prev.topBidSize) || topBidSize
              : Math.max(topBidSize, topAskSize);
        const realSize =
          l2Delta > 0
            ? l2Delta
            : barVolDelta > 0
              ? barVolDelta
              : Math.max(1, topBidSize || topAskSize || 100);

        lastEquityObsRef.current.set(sym, {
          priceSubCents: meta.priceSubCents,
          topBidSize,
          topAskSize,
          bookAsOfMs: Math.max(prev.bookAsOfMs, bookAsOfMs),
          barVol: curBarVol,
        });

        nextPrints[sym] = {
          id: `eq-${sym}-${++printSeqRef.current}`,
          tsMs: bookAsOfMs > 0 && bookTicked ? bookAsOfMs : nowMs,
          priceSubCents: meta.priceSubCents,
          size: realSize,
          side,
        };
      }

      const trackedNormalized = new Set<string>();
      for (const rawSym of tracked) {
        const norm = normalizeSymbol(rawSym);
        if (norm) trackedNormalized.add(norm);
      }
      if (lastEquityObsRef.current.size > MAX_TAPE_TRACKED_KEYS) {
        for (const key of lastEquityObsRef.current.keys()) {
          if (lastEquityObsRef.current.size <= MAX_TAPE_TRACKED_KEYS) break;
          if (!trackedNormalized.has(key)) {
            lastEquityObsRef.current.delete(key);
          }
        }
      }

      if (Object.keys(nextPrints).length > 0) {
        setTapeBySymbol((prev) => {
          const next = { ...prev };
          for (const [sym, print] of Object.entries(nextPrints)) {
            const existing = next[sym] ?? EMPTY_TAPE;
            next[sym] = [print, ...existing].slice(0, MAX_TAPE_PRINTS);
          }
          const keys = Object.keys(next);
          if (keys.length > MAX_TAPE_TRACKED_KEYS) {
            for (const key of keys) {
              if (Object.keys(next).length <= MAX_TAPE_TRACKED_KEYS) break;
              if (!trackedNormalized.has(key)) delete next[key];
            }
          }
          return next;
        });
      }
    }, [
      snapshot?.underlyingQuotes,
      snapshot?.marketPulse,
      snapshot?.activeChain,
      snapshot?.equityPositions,
      matchedEquityBook,
      linkedSymbol,
      tapeSymbols,
      activeBarsByInterval['5minute'],
    ]);

    // Track real option quote updates across ALL visible pods
    useEffect(() => {
      const visibleQuotes: OptionContractQuote[] = [];
      const seenOptIds = new Set<string>();
      for (let i = 0; i < podCount; i++) {
        const q = resolvedPods[i]?.quote;
        if (q && !seenOptIds.has(q.optionId)) {
          seenOptIds.add(q.optionId);
          visibleQuotes.push(q);
        }
      }
      if (visibleQuotes.length === 0) return;

      const updates: Record<string, TosTapePrint> = {};
      for (const q of visibleQuotes) {
        const px =
          q.lastTradeSubCents > 0
            ? q.lastTradeSubCents
            : q.markSubCents > 0
              ? q.markSubCents
              : q.bidSubCents > 0 && q.askSubCents > 0
                ? Math.round((q.bidSubCents + q.askSubCents) / 2)
                : 0;
        if (px <= 0) continue;

        const curVol = q.volume ?? 0;
        const tsMs = q.quoteAsOfMs > 0 ? q.quoteAsOfMs : Date.now();
        const prev = lastOptionObsRef.current.get(q.optionId);

        if (!prev) {
          lastOptionObsRef.current.set(q.optionId, {
            priceSubCents: px,
            bidSubCents: q.bidSubCents,
            askSubCents: q.askSubCents,
            volume: curVol,
          });
          const seedSize =
            q.askSize && q.askSize > 0
              ? q.askSize
              : q.bidSize && q.bidSize > 0
                ? q.bidSize
                : 1;
          updates[q.optionId] = {
            id: `opt-${q.optionId}-${++printSeqRef.current}`,
            tsMs,
            priceSubCents: px,
            size: seedSize,
            side: 'flat',
          };
          continue;
        }

        const changed =
          px !== prev.priceSubCents ||
          curVol !== prev.volume ||
          q.bidSubCents !== prev.bidSubCents ||
          q.askSubCents !== prev.askSubCents;
        if (!changed) continue;

        let side: 'up' | 'down' | 'flat' = 'flat';
        if (px > prev.priceSubCents) side = 'up';
        else if (px < prev.priceSubCents) side = 'down';
        else if (q.askSubCents > 0 && px >= q.askSubCents) side = 'up';
        else if (q.bidSubCents > 0 && px <= q.bidSubCents) side = 'down';
        else if (q.bidSubCents > prev.bidSubCents || q.askSubCents > prev.askSubCents) side = 'up';
        else if (q.bidSubCents < prev.bidSubCents || q.askSubCents < prev.askSubCents) side = 'down';

        const volDelta = curVol > prev.volume ? curVol - prev.volume : 0;
        const size =
          volDelta > 0
            ? volDelta
            : side === 'up' && q.askSize && q.askSize > 0
              ? q.askSize
              : side === 'down' && q.bidSize && q.bidSize > 0
                ? q.bidSize
                : Math.max(1, q.bidSize ?? q.askSize ?? 1);

        lastOptionObsRef.current.set(q.optionId, {
          priceSubCents: px,
          bidSubCents: q.bidSubCents,
          askSubCents: q.askSubCents,
          volume: curVol,
        });

        updates[q.optionId] = {
          id: `opt-${q.optionId}-${++printSeqRef.current}`,
          tsMs,
          priceSubCents: px,
          size,
          side,
        };
      }

      if (lastOptionObsRef.current.size > MAX_TAPE_TRACKED_KEYS) {
        for (const key of lastOptionObsRef.current.keys()) {
          if (lastOptionObsRef.current.size <= MAX_TAPE_TRACKED_KEYS) break;
          if (!seenOptIds.has(key)) {
            lastOptionObsRef.current.delete(key);
          }
        }
      }

      if (Object.keys(updates).length > 0) {
        setOptionTapeById((prev) => {
          const next = { ...prev };
          for (const [optId, print] of Object.entries(updates)) {
            const existing = next[optId] ?? EMPTY_TAPE;
            next[optId] = [print, ...existing].slice(0, MAX_TAPE_PRINTS);
          }
          const keys = Object.keys(next);
          if (keys.length > MAX_TAPE_TRACKED_KEYS) {
            for (const key of keys) {
              if (Object.keys(next).length <= MAX_TAPE_TRACKED_KEYS) break;
              if (!seenOptIds.has(key)) delete next[key];
            }
          }
          return next;
        });
      }
    }, [resolvedPods, podCount]);

    // Per-pod symbol change: updates ONLY the target pod when Unlinked (linkGroup === 0),
    // or all pods sharing the same linkGroup when linked (1..4).
    const handlePodChangeSymbol = useCallback(
      (idx: number, rawSym: string) => {
        const norm = normalizeSymbol(rawSym);
        if (!norm) return;
        setFocusedPodIdx(idx);
        setPods((prev) => {
          const targetGroup = prev[idx]?.linkGroup ?? 0;
          return prev.map((p, i) => {
            const shouldUpdate = i === idx || (targetGroup > 0 && p.linkGroup === targetGroup);
            if (!shouldUpdate) return p;
            return { ...p, symbol: norm, pickedOptionId: null };
          });
        });
        if (pendingLocalTimerRef.current !== null) {
          clearTimeout(pendingLocalTimerRef.current);
          pendingLocalTimerRef.current = null;
        }
        const pendingEntry = { symbol: norm, expiresAtMs: Date.now() + 8_000 };
        pendingLocalSymbolRef.current = pendingEntry;
        pendingLocalTimerRef.current = setTimeout(() => {
          pendingLocalTimerRef.current = null;
          if (pendingLocalSymbolRef.current !== pendingEntry) return;
          pendingLocalSymbolRef.current = null;
        }, 8_000);
        setEditingSymbol(false);
        setSymbolInput('');
        // Sync active chain / quotes for the newly selected ticker without mutating unlinked sibling pods
        setLinkedSymbol(norm);
        onSelectSymbol(norm);
      },
      [onSelectSymbol],
    );

    const handleCyclePodLinkGroup = useCallback((idx: number) => {
      setFocusedPodIdx(idx);
      setPods((prev) =>
        prev.map((p, i) =>
          i === idx ? { ...p, linkGroup: (((p.linkGroup + 1) % 5) as PodLinkGroup) } : p,
        ),
      );
    }, []);

    // Handlers (strictly zero side effects inside setState updaters!)
    // Sub-Toolbar & Left Rail symbol selection targets the focused pod (and its link group if linked)
    const handleSelectSymbolLocal = useCallback(
      (rawSym: string) => {
        handlePodChangeSymbol(focusedPodIdxRef.current, rawSym);
      },
      [handlePodChangeSymbol],
    );

    const handleToggleLeftRail = useCallback(() => {
      const next = !leftRailOpenRef.current;
      dirtyPrefKeysRef.current.add('tosLeftRailOpen');
      setLeftRailOpen(next);
      writeStoredValue(STORAGE_KEYS.leftRailOpen, String(next));
      onPersistPreference?.({ tosLeftRailOpen: next });
    }, [onPersistPreference]);

    const handleCollapseLeftRail = useCallback(() => {
      dirtyPrefKeysRef.current.add('tosLeftRailOpen');
      setLeftRailOpen(false);
      writeStoredValue(STORAGE_KEYS.leftRailOpen, 'false');
      onPersistPreference?.({ tosLeftRailOpen: false });
    }, [onPersistPreference]);

    const handleChangePodCount = useCallback(
      (next: PodCount) => {
        dirtyPrefKeysRef.current.add('tosPodCount');
        setPodCount(next);
        writeStoredValue(STORAGE_KEYS.podCount, JSON.stringify(next));
        onPersistPreference?.({ tosPodCount: next });
      },
      [onPersistPreference],
    );

    const handleToggleStudies = useCallback(() => {
      const next = !showStudiesRef.current;
      dirtyPrefKeysRef.current.add('tosShowStudies');
      setShowStudies(next);
      writeStoredValue(STORAGE_KEYS.showStudies, String(next));
      onPersistPreference?.({ tosShowStudies: next });
    }, [onPersistPreference]);

    const handleToggleMovingAverages = useCallback(() => {
      const next = !showMovingAveragesRef.current;
      dirtyPrefKeysRef.current.add('tosShowMovingAverages');
      setShowMovingAverages(next);
      writeStoredValue(STORAGE_KEYS.showMovingAverages, String(next));
      onPersistPreference?.({ tosShowMovingAverages: next });
    }, [onPersistPreference]);

    const handleChangeBounds = useCallback(
      (next: ChartBounds) => {
        dirtyPrefKeysRef.current.add('tosBounds');
        setBounds(next);
        writeStoredValue(STORAGE_KEYS.bounds, next);
        onPersistPreference?.({ tosBounds: next });
      },
      [onPersistPreference],
    );

    const handleManualRefresh = useCallback(() => {
      void loadVisibleTimeframes(linkedSymbol, bounds, requiredIntervalsRef.current, true);
      if (isAuthenticated && linkedSymbol && !CASH_INDEX_SYMBOLS.has(linkedSymbol)) {
        setL2RefreshNonce((n) => n + 1);
      }
    }, [bounds, isAuthenticated, linkedSymbol, loadVisibleTimeframes]);

    // Per-pod updates (side effects strictly outside setState updaters)
    const handlePodChangeTimeframe = useCallback((idx: number, nextTf: TosTimeframeId) => {
      const next = podsRef.current.map((p, i) => (i === idx ? { ...p, timeframeId: nextTf } : p));
      podsRef.current = next;
      setPods(next);
      writeStoredValue(
        STORAGE_KEYS.podTimeframes,
        JSON.stringify(next.map((p) => p.timeframeId)),
      );
    }, []);

    // Apply keyboard number-key timeframe switches (1..9) to the focused or maximized pod (default pod 0)
    useEffect(() => {
      if (!timeframeRequest || timeframeRequest.seq === lastTimeframeSeqRef.current) return;
      lastTimeframeSeqRef.current = timeframeRequest.seq;
      const targetRaw = maximizedPodIdxRef.current ?? focusedPodIdxRef.current;
      const targetIdx = Math.max(0, Math.min(podCountRef.current - 1, targetRaw));
      handlePodChangeTimeframe(targetIdx, timeframeRequest.timeframeId);
      onConsumeTimeframeRequest?.();
    }, [timeframeRequest, handlePodChangeTimeframe, onConsumeTimeframeRequest]);

    const handlePodChangeMode = useCallback((idx: number, nextMode: PodMode) => {
      setPods((prev) =>
        prev.map((p, i) => (i === idx ? { ...p, mode: nextMode } : p)),
      );
    }, []);

    const handlePodSelectOptionId = useCallback((idx: number, optionId: string) => {
      setPods((prev) =>
        prev.map((p, i) => (i === idx ? { ...p, pickedOptionId: optionId } : p)),
      );
    }, []);

    const handleToggleMaximizePod = useCallback((idx: number) => {
      setMaximizedPodIdx((cur) => (cur === idx ? null : idx));
    }, []);

    // Multi-symbol candle loader for pods displaying an independent symbol != linkedSymbol
    const extraPodTargetsKey = useMemo(() => {
      const pairs = new Set<string>();
      for (let i = 0; i < podCount; i++) {
        const pod = pods[i];
        if (!pod) continue;
        const sym = normalizeSymbol(pod.symbol) || linkedSymbol;
        if (sym === linkedSymbol) continue;
        const iv = TILE_SPEC_BY_ID[pod.timeframeId].sourceInterval;
        pairs.add(`${sym}|${iv}`);
      }
      return Array.from(pairs).sort().join(',');
    }, [pods, podCount, linkedSymbol]);

    const extraFetchAbortRef = useRef<AbortController | null>(null);
    const refreshExtraPods = useCallback(
      (forceRefresh: boolean) => {
        if (!isAuthenticated || !extraPodTargetsKey) return;
        if (rateLimitedUntilRef.current > Date.now()) return;
        const byInterval = new Map<FetchInterval, string[]>();
        for (const token of extraPodTargetsKey.split(',')) {
          const [sym, iv] = token.split('|') as [string, FetchInterval];
          if (!sym || !iv) continue;
          const arr = byInterval.get(iv) ?? [];
          arr.push(sym);
          byInterval.set(iv, arr);
        }
        if (byInterval.size === 0) return;

        extraFetchAbortRef.current?.abort();
        const controller = new AbortController();
        extraFetchAbortRef.current = controller;

        const hydrated: Record<string, CandleBar[]> = {};
        const loadingUpdates: Record<string, boolean> = {};
        const toFetch: Array<[FetchInterval, string[]]> = [];

        for (const [iv, syms] of byInterval.entries()) {
          const missing: string[] = [];
          for (const sym of syms) {
            const cacheKey = `${sym}|${iv}|${bounds}`;
            const fresh = forceRefresh ? null : readCachedBars(sym, iv, bounds, false);
            if (fresh !== null) {
              hydrated[cacheKey] = fresh;
              loadingUpdates[cacheKey] = false;
            } else {
              const stale = readCachedBars(sym, iv, bounds, true);
              if (stale) hydrated[cacheKey] = stale;
              loadingUpdates[cacheKey] = true;
              missing.push(sym);
            }
          }
          if (missing.length > 0) toFetch.push([iv, missing]);
        }

        if (Object.keys(hydrated).length > 0) {
          setExtraBarsByKey((prev) => ({ ...prev, ...hydrated }));
        }
        if (Object.keys(loadingUpdates).length > 0) {
          setExtraLoadingByKey((prev) => ({ ...prev, ...loadingUpdates }));
        }
        if (toFetch.length === 0) return;

        void Promise.allSettled(
          toFetch.map(async ([iv, syms]) => {
            const res = await cockpitApi.getChartCandles(syms, iv, bounds, controller.signal);
            return { iv, syms, charts: res.charts };
          }),
        ).then((settled) => {
          if (controller.signal.aborted) return;
          const nextBars: Record<string, CandleBar[]> = {};
          const nextLoading: Record<string, boolean> = {};
          const nextErrors: Record<string, string | null> = {};
          for (let i = 0; i < settled.length; i++) {
            const item = settled[i]!;
            const [iv, syms] = toFetch[i]!;
            if (item.status === 'fulfilled') {
              for (const sym of syms) {
                const cacheKey = `${sym}|${iv}|${bounds}`;
                const bars = item.value.charts[sym]?.bars ?? [];
                nextLoading[cacheKey] = false;
                nextErrors[cacheKey] = null;
                if (bars.length > 0) {
                  writeCachedBars(sym, iv, bounds, bars);
                  nextBars[cacheKey] = bars;
                }
              }
            } else {
              const reason = item.reason;
              const msg =
                reason instanceof Error && reason.message ? reason.message : 'Candle fetch failed';
              for (const sym of syms) {
                const cacheKey = `${sym}|${iv}|${bounds}`;
                nextLoading[cacheKey] = false;
                if (!(reason instanceof DOMException && reason.name === 'AbortError')) {
                  nextErrors[cacheKey] = msg;
                }
              }
            }
          }
          if (Object.keys(nextBars).length > 0) {
            setExtraBarsByKey((prev) => ({ ...prev, ...nextBars }));
          }
          if (Object.keys(nextLoading).length > 0) {
            setExtraLoadingByKey((prev) => ({ ...prev, ...nextLoading }));
          }
          if (Object.keys(nextErrors).length > 0) {
            setExtraErrorsByKey((prev) => ({ ...prev, ...nextErrors }));
          }
        });
      },
      [isAuthenticated, extraPodTargetsKey, bounds, readCachedBars, writeCachedBars],
    );

    useEffect(() => {
      refreshExtraPods(false);
      if (!isAuthenticated || !extraPodTargetsKey) {
        return () => {
          extraFetchAbortRef.current?.abort();
        };
      }
      const extraIntervals = extraPodTargetsKey
        .split(',')
        .map((tok) => tok.split('|')[1] as FetchInterval | undefined)
        .filter((iv): iv is FetchInterval => Boolean(iv));
      const extraRefreshMs = getIntradayRefreshMs(extraIntervals);
      const intervalId = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return;
        refreshExtraPods(false);
      }, extraRefreshMs);
      const onVisibility = () => {
        if (document.visibilityState === 'visible') {
          refreshExtraPods(false);
        }
      };
      document.addEventListener('visibilitychange', onVisibility);
      return () => {
        window.clearInterval(intervalId);
        document.removeEventListener('visibilitychange', onVisibility);
        extraFetchAbortRef.current?.abort();
      };
    }, [isAuthenticated, extraPodTargetsKey, refreshExtraPods]);

    const handleManualRefreshAll = useCallback(() => {
      handleManualRefresh();
      refreshExtraPods(true);
    }, [handleManualRefresh, refreshExtraPods]);

    // Pre-memoize per-symbol availableOptions so React.memo on TosActiveTraderCell/TosChartTile holds
    const availableOptionsBySymbol = useMemo(() => {
      const map = new Map<string, OptionContractQuote[]>();
      for (const q of availableOptions) {
        const sym = normalizeSymbol(q.symbol);
        if (!sym) continue;
        let list = map.get(sym);
        if (!list) {
          list = [];
          map.set(sym, list);
        }
        list.push(q);
      }
      return map;
    }, [availableOptions]);

    // Pre-memoized per-pod callback arrays (indices 0..5) so React.memo on TosChartTile
    // and TosActiveTraderCell is preserved across 1.5s WebSocket quote ticks
    const podToggleMaximizeHandlers = useMemo(
      () => Array.from({ length: 6 }, (_, idx) => () => handleToggleMaximizePod(idx)),
      [handleToggleMaximizePod],
    );
    const podChangeSymbolHandlers = useMemo(
      () =>
        Array.from(
          { length: 6 },
          (_, idx) => (sym: string) => handlePodChangeSymbol(idx, sym),
        ),
      [handlePodChangeSymbol],
    );
    const podCycleLinkGroupHandlers = useMemo(
      () => Array.from({ length: 6 }, (_, idx) => () => handleCyclePodLinkGroup(idx)),
      [handleCyclePodLinkGroup],
    );
    const podChangeTimeframeHandlers = useMemo(
      () =>
        Array.from(
          { length: 6 },
          (_, idx) => (tf: TosTimeframeId) => handlePodChangeTimeframe(idx, tf),
        ),
      [handlePodChangeTimeframe],
    );
    const podChangeModeHandlers = useMemo(
      () =>
        Array.from(
          { length: 6 },
          (_, idx) => (nextMode: PodMode) => handlePodChangeMode(idx, nextMode),
        ),
      [handlePodChangeMode],
    );
    const podSelectOptionIdHandlers = useMemo(
      () =>
        Array.from(
          { length: 6 },
          (_, idx) => (optId: string) => handlePodSelectOptionId(idx, optId),
        ),
      [handlePodSelectOptionId],
    );

    const persistPodSplit = useCallback((idx: number, splitPct: number) => {
      const clamped = clampPodSplit(splitPct);
      const nextPods = podsRef.current.map((p, i) =>
        i === idx ? { ...p, chartSplitPct: clamped } : p,
      );
      setPods(nextPods);
      writeStoredValue(
        STORAGE_KEYS.podSplits,
        JSON.stringify(nextPods.map((p) => p.chartSplitPct)),
      );
    }, []);

    const persistRailWidth = useCallback(
      (width: number) => {
        const clamped = clampRailWidth(width);
        dirtyPrefKeysRef.current.add('tosLeftRailWidthPx');
        setLeftRailWidthPx(clamped);
        writeStoredValue(STORAGE_KEYS.leftRailWidthPx, JSON.stringify(clamped));
        onPersistPreference?.({ tosLeftRailWidthPx: clamped });
      },
      [onPersistPreference],
    );

    const persistCol2Pcts = useCallback(
      (next: PairPcts) => {
        dirtyPrefKeysRef.current.add('tosColPcts');
        setCol2Pcts(next);
        writeStoredValue(STORAGE_KEYS.col2Pcts, JSON.stringify(next));
        onPersistPreference?.({ tosColPcts: next });
      },
      [onPersistPreference],
    );

    const persistRow2Pcts = useCallback(
      (next: PairPcts) => {
        dirtyPrefKeysRef.current.add('tosRowPcts');
        setRow2Pcts(next);
        writeStoredValue(STORAGE_KEYS.row2Pcts, JSON.stringify(next));
        onPersistPreference?.({ tosRowPcts: next });
      },
      [onPersistPreference],
    );

    const persistRow3Pcts = useCallback(
      (next: TriplePcts) => {
        dirtyPrefKeysRef.current.add('tosRowPcts');
        setRow3Pcts(next);
        writeStoredValue(STORAGE_KEYS.row3Pcts, JSON.stringify(next));
        onPersistPreference?.({ tosRowPcts: next });
      },
      [onPersistPreference],
    );

    const handleResetLayout = useCallback(() => {
      const defCols: PairPcts = [...DEFAULT_COL2_PCTS];
      const defRow2: PairPcts = [...DEFAULT_ROW2_PCTS];
      const defRow3: TriplePcts = [...DEFAULT_ROW3_PCTS];
      const resetPods = podsRef.current.map((p) => ({
        ...p,
        chartSplitPct: DEFAULT_POD_SPLIT_PCT,
      }));
      dirtyPrefKeysRef.current.add('tosLeftRailWidthPx');
      dirtyPrefKeysRef.current.add('tosColPcts');
      dirtyPrefKeysRef.current.add('tosRowPcts');
      setLeftRailWidthPx(DEFAULT_LEFT_RAIL_WIDTH_PX);
      setCol2Pcts(defCols);
      setRow2Pcts(defRow2);
      setRow3Pcts(defRow3);
      setPods(resetPods);
      writeStoredValue(STORAGE_KEYS.leftRailWidthPx, JSON.stringify(DEFAULT_LEFT_RAIL_WIDTH_PX));
      writeStoredValue(STORAGE_KEYS.col2Pcts, JSON.stringify(defCols));
      writeStoredValue(STORAGE_KEYS.row2Pcts, JSON.stringify(defRow2));
      writeStoredValue(STORAGE_KEYS.row3Pcts, JSON.stringify(defRow3));
      writeStoredValue(
        STORAGE_KEYS.podSplits,
        JSON.stringify(resetPods.map((p) => p.chartSplitPct)),
      );
      onPersistPreference?.({
        tosLeftRailWidthPx: DEFAULT_LEFT_RAIL_WIDTH_PX,
        tosColPcts: defCols,
        tosRowPcts: podCount === 6 ? defRow3 : defRow2,
      });
    }, [onPersistPreference, podCount]);

    // Shared pointer-capture drag lifecycle for all ToS layout splitters
    const startPointerDrag = useCallback(
      (
        e: React.PointerEvent<HTMLDivElement>,
        opts: {
          handleId: string;
          cursor: 'col-resize' | 'row-resize';
          onMove: (ev: PointerEvent) => void;
          onCommit: () => void;
        },
      ) => {
        activeDragCleanupRef.current?.();
        const targetEl = e.currentTarget;
        const pointerId = e.pointerId;
        if (typeof targetEl.setPointerCapture === 'function') {
          try {
            targetEl.setPointerCapture(pointerId);
          } catch {
            // ignore
          }
        }
        const prevUserSelect = document.body.style.userSelect;
        const prevCursor = document.body.style.cursor;
        document.body.style.userSelect = 'none';
        document.body.style.cursor = opts.cursor;
        setDraggingHandle(opts.handleId);

        let rafId: number | null = null;
        let pendingEv: PointerEvent | null = null;
        const flushPendingMove = () => {
          rafId = null;
          const ev = pendingEv;
          pendingEv = null;
          if (ev) {
            opts.onMove(ev);
          }
        };
        const onMove = (ev: PointerEvent) => {
          pendingEv = ev;
          if (rafId === null) {
            rafId = window.requestAnimationFrame(flushPendingMove);
          }
        };

        let cleaned = false;
        const cleanup = (commit: boolean) => {
          if (cleaned) return;
          cleaned = true;
          if (rafId !== null) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
          }
          document.body.style.userSelect = prevUserSelect;
          document.body.style.cursor = prevCursor;
          setDraggingHandle(null);
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          window.removeEventListener('blur', onUp);
          if (typeof targetEl.releasePointerCapture === 'function') {
            try {
              targetEl.releasePointerCapture(pointerId);
            } catch {
              // ignore
            }
          }
          if (activeDragCleanupRef.current === abortCleanup) {
            activeDragCleanupRef.current = null;
          }
          if (commit) {
            if (pendingEv) {
              opts.onMove(pendingEv);
              pendingEv = null;
            }
            opts.onCommit();
          } else {
            pendingEv = null;
          }
        };

        const onUp = () => cleanup(true);
        const abortCleanup = () => cleanup(false);
        activeDragCleanupRef.current = abortCleanup;
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        window.addEventListener('blur', onUp);
      },
      [],
    );

    // Left rail drag handler
    const handleStartRailResize = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const startX = e.clientX;
        const startWidth = leftRailWidthRef.current;
        let latestWidth = startWidth;
        startPointerDrag(e, {
          handleId: 'rail',
          cursor: 'col-resize',
          onMove: (ev) => {
            latestWidth = clampRailWidth(startWidth + (ev.clientX - startX));
            setLeftRailWidthPx(latestWidth);
          },
          onCommit: () => persistRailWidth(latestWidth),
        });
      },
      [persistRailWidth, startPointerDrag],
    );

    const handleRailResizeKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          persistRailWidth(leftRailWidthRef.current + (e.key === 'ArrowLeft' ? -12 : 12));
        } else if (e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          persistRailWidth(DEFAULT_LEFT_RAIL_WIDTH_PX);
        }
      },
      [persistRailWidth],
    );

    // Outer column splitter (for 4 and 6 pod 2-column layouts)
    const handleStartColResize = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = gridContainerRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const usableWidth = Math.max(1, rect.width - 6);
        const startX = e.clientX;
        const startA = col2PctsRef.current[0];
        let latestPcts: PairPcts = [...col2PctsRef.current];
        startPointerDrag(e, {
          handleId: 'col-0',
          cursor: 'col-resize',
          onMove: (ev) => {
            const deltaPct = ((ev.clientX - startX) / usableWidth) * 100;
            const nextA =
              Math.round(
                Math.max(MIN_COL2_PCT, Math.min(100 - MIN_COL2_PCT, startA + deltaPct)) * 100,
              ) / 100;
            const nextB = Math.round((100 - nextA) * 100) / 100;
            latestPcts = [nextA, nextB];
            setCol2Pcts(latestPcts);
          },
          onCommit: () => persistCol2Pcts(latestPcts),
        });
      },
      [persistCol2Pcts, startPointerDrag],
    );

    const handleColResizeKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.key === 'ArrowLeft' ? -2 : 2;
          const nextA =
            Math.round(
              Math.max(MIN_COL2_PCT, Math.min(100 - MIN_COL2_PCT, col2PctsRef.current[0] + delta)) *
                100,
            ) / 100;
          persistCol2Pcts([nextA, Math.round((100 - nextA) * 100) / 100]);
        } else if (e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          persistCol2Pcts([...DEFAULT_COL2_PCTS]);
        }
      },
      [persistCol2Pcts],
    );

    // Outer row splitter (supports 2-row layouts for 2/4 pods and 3-row layout for 6 pods)
    const handleStartRowResize = useCallback(
      (handleIdx: 0 | 1, e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = gridContainerRef.current;
        if (!container) return;
        const isThreeRows = podCount === 6;
        const rect = container.getBoundingClientRect();
        const usableHeight = Math.max(1, rect.height - (isThreeRows ? 12 : 6));
        const startY = e.clientY;
        let latestRow2: PairPcts = [...row2PctsRef.current];
        let latestRow3: TriplePcts = [...row3PctsRef.current];
        const startRow2A = row2PctsRef.current[0];
        const startRow3: TriplePcts = [...row3PctsRef.current];
        const nextIdx3 = (handleIdx + 1) as 1 | 2;
        const pairTotal3 = startRow3[handleIdx] + startRow3[nextIdx3];

        startPointerDrag(e, {
          handleId: `row-${handleIdx}`,
          cursor: 'row-resize',
          onMove: (ev) => {
            const deltaPct = ((ev.clientY - startY) / usableHeight) * 100;
            if (!isThreeRows) {
              const nextA =
                Math.round(
                  Math.max(MIN_ROW2_PCT, Math.min(100 - MIN_ROW2_PCT, startRow2A + deltaPct)) * 100,
                ) / 100;
              latestRow2 = [nextA, Math.round((100 - nextA) * 100) / 100];
              setRow2Pcts(latestRow2);
            } else {
              const nextA =
                Math.round(
                  Math.max(
                    MIN_ROW3_PCT,
                    Math.min(pairTotal3 - MIN_ROW3_PCT, startRow3[handleIdx] + deltaPct),
                  ) * 100,
                ) / 100;
              const next: TriplePcts = [...startRow3];
              next[handleIdx] = nextA;
              next[nextIdx3] = Math.round((pairTotal3 - nextA) * 100) / 100;
              latestRow3 = next;
              setRow3Pcts(next);
            }
          },
          onCommit: () => {
            if (!isThreeRows) persistRow2Pcts(latestRow2);
            else persistRow3Pcts(latestRow3);
          },
        });
      },
      [podCount, persistRow2Pcts, persistRow3Pcts, startPointerDrag],
    );

    const handleRowResizeKeyDown = useCallback(
      (handleIdx: 0 | 1, e: React.KeyboardEvent<HTMLDivElement>) => {
        const isThreeRows = podCount === 6;
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
          e.preventDefault();
          e.stopPropagation();
          const delta = e.key === 'ArrowUp' ? -2 : 2;
          if (!isThreeRows) {
            const nextA =
              Math.round(
                Math.max(
                  MIN_ROW2_PCT,
                  Math.min(100 - MIN_ROW2_PCT, row2PctsRef.current[0] + delta),
                ) * 100,
              ) / 100;
            persistRow2Pcts([nextA, Math.round((100 - nextA) * 100) / 100]);
          } else {
            const cur: TriplePcts = [...row3PctsRef.current];
            const nextIdx = (handleIdx + 1) as 1 | 2;
            const pairTotal = cur[handleIdx] + cur[nextIdx];
            const nextA =
              Math.round(
                Math.max(
                  MIN_ROW3_PCT,
                  Math.min(pairTotal - MIN_ROW3_PCT, cur[handleIdx] + delta),
                ) * 100,
              ) / 100;
            cur[handleIdx] = nextA;
            cur[nextIdx] = Math.round((pairTotal - nextA) * 100) / 100;
            persistRow3Pcts(cur);
          }
        } else if (e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          if (!isThreeRows) persistRow2Pcts([...DEFAULT_ROW2_PCTS]);
          else persistRow3Pcts([...DEFAULT_ROW3_PCTS]);
        }
      },
      [podCount, persistRow2Pcts, persistRow3Pcts],
    );

    // Per-pod internal Chart | Active Trader vertical splitter
    const handleStartPodSplit = useCallback(
      (podIdx: number, e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = podContainerRefs.current[podIdx];
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const usableWidth = Math.max(1, rect.width - 6);
        const startX = e.clientX;
        const startPct = podsRef.current[podIdx]?.chartSplitPct ?? DEFAULT_POD_SPLIT_PCT;
        let latestPct = startPct;

        startPointerDrag(e, {
          handleId: `pod-split-${podIdx}`,
          cursor: 'col-resize',
          onMove: (ev) => {
            const deltaPct = ((ev.clientX - startX) / usableWidth) * 100;
            latestPct = clampPodSplit(startPct + deltaPct);
            setPods((prev) =>
              prev.map((p, i) => (i === podIdx ? { ...p, chartSplitPct: latestPct } : p)),
            );
          },
          onCommit: () => persistPodSplit(podIdx, latestPct),
        });
      },
      [persistPodSplit, startPointerDrag],
    );

    const handlePodSplitKeyDown = useCallback(
      (podIdx: number, e: React.KeyboardEvent<HTMLDivElement>) => {
        const curPct = podsRef.current[podIdx]?.chartSplitPct ?? DEFAULT_POD_SPLIT_PCT;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          persistPodSplit(podIdx, curPct + (e.key === 'ArrowLeft' ? -2 : 2));
        } else if (e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          persistPodSplit(podIdx, DEFAULT_POD_SPLIT_PCT);
        }
      },
      [persistPodSplit],
    );

    const handleChangeTapeSymbols = useCallback((nextSymbols: string[]) => {
      const cleaned = Array.from(
        new Set(nextSymbols.map(normalizeSymbol).filter((s) => s.length > 0)),
      ).slice(0, 4);
      if (cleaned.length > 0) {
        setTapeSymbols(cleaned);
      }
    }, []);

    const handleSubmitSymbolInput = useCallback(
      (e: React.FormEvent) => {
        e.preventDefault();
        const norm = normalizeSymbol(symbolInput);
        if (norm) {
          handleSelectSymbolLocal(norm);
        } else {
          setEditingSymbol(false);
          setSymbolInput('');
        }
      },
      [handleSelectSymbolLocal, symbolInput],
    );

    const focusedPod = pods[focusedPodIdx] ?? pods[0]!;
    const focusedSymbol = normalizeSymbol(focusedPod?.symbol) || linkedSymbol;
    const focusedMeta = useMemo(
      () =>
        getSymbolQuoteMeta(
          snapshot,
          focusedSymbol,
          focusedSymbol === linkedSymbol ? matchedEquityBook : null,
        ),
      [snapshot, focusedSymbol, linkedSymbol, matchedEquityBook],
    );

    // Quick ticker tape items: canonical quick list + extra marketPulse symbols, excluding the focused symbol (no duplicate pill!)
    const tickerTapeItems = useMemo(() => {
      const syms: string[] = [];
      const seen = new Set<string>([focusedSymbol]);
      for (const sym of QUICK_TICKER_SYMBOLS) {
        if (!seen.has(sym)) {
          seen.add(sym);
          syms.push(sym);
        }
      }
      for (const pulse of snapshot?.marketPulse ?? []) {
        const norm = normalizeSymbol(pulse.symbol);
        if (norm && !seen.has(norm) && norm !== 'VIX') {
          seen.add(norm);
          syms.push(norm);
        }
      }
      return syms.map((sym) => {
        const meta = getSymbolQuoteMeta(
          snapshot,
          sym,
          sym === linkedSymbol ? matchedEquityBook : null,
        );
        return {
          symbol: sym,
          priceSubCents: meta.priceSubCents,
          changePct: meta.changePct,
        };
      });
    }, [snapshot, focusedSymbol, linkedSymbol, matchedEquityBook]);

    const linkedMeta = focusedMeta;

    const activeAccountNumber = snapshot?.activeAccountNumber ?? null;
    const isAccountTradable = Boolean(
      snapshot?.accounts.find((a) => a.accountNumber === activeAccountNumber)?.agenticAllowed,
    );

    const podTradeContexts = useMemo<Array<ChartTradeContext | null>>(() => {
      const activeAcct = snapshot?.activeAccountNumber ?? null;
      const eqPositions = snapshot?.equityPositions ?? [];
      const optPositions = (snapshot?.optionPositions ?? []).filter(
        (p) => !activeAcct || p.accountNumber === activeAcct,
      );
      const optOrders = (snapshot?.brokerOrders ?? []).filter(
        (o) => !activeAcct || o.accountNumber === activeAcct,
      );
      const eqOrders = (snapshot?.equityOrders ?? []).filter(
        (o) => !activeAcct || o.accountNumber === activeAcct,
      );
      const triggers = (snapshot?.priceTriggers ?? []).filter(
        (t) => !activeAcct || t.accountNumber === activeAcct,
      );

      return pods.map((pod, idx) => {
        const podSym = normalizeSymbol(pod.symbol) || linkedSymbol;
        const resolved = resolvedPods[idx];
        const podEqPos =
          eqPositions.find(
            (p) =>
              normalizeSymbol(p.symbol) === podSym &&
              (!activeAcct || p.accountNumber === activeAcct),
          ) ?? null;
        const podOptPos =
          resolved?.position ??
          (pod.pickedOptionId
            ? null
            : optPositions.find(
                (p) =>
                  normalizeSymbol(p.symbol) === podSym &&
                  p.tradable &&
                  p.quantity > 0 &&
                  (!activeAcct || p.accountNumber === activeAcct),
              ) ?? null);
        return {
          chartKind: 'underlying',
          symbol: podSym,
          accountNumber: activeAcct,
          isAccountTradable,
          safetyMode,
          isLiveMode,
          isFrozenQuotes,
          equityMarketSession: snapshot?.equityMarketSession ?? null,
          preferredTarget: pod.mode === 'option' && podOptPos ? 'option' : 'equity',
          equityPosition: podEqPos,
          optionPosition: podOptPos,
          allOptionPositions: optPositions,
          optionQuote: resolved?.quote ?? null,
          workingOptionOrders: optOrders,
          workingEquityOrders: eqOrders,
          priceTriggers: triggers,
          onSubmitOrder,
          onWalkOrder,
          onCancelOrder,
          onSubmitEquityOrder,
          onWalkEquityOrder,
          onCancelEquityOrder,
          onCreatePriceTrigger,
          onMovePriceTrigger,
          onCancelPriceTrigger,
          onToggleTradingMode,
        };
      });
    }, [
      pods,
      linkedSymbol,
      resolvedPods,
      snapshot?.activeAccountNumber,
      snapshot?.equityMarketSession,
      snapshot?.equityPositions,
      snapshot?.optionPositions,
      snapshot?.brokerOrders,
      snapshot?.equityOrders,
      snapshot?.priceTriggers,
      isAccountTradable,
      safetyMode,
      isLiveMode,
      isFrozenQuotes,
      onSubmitOrder,
      onWalkOrder,
      onCancelOrder,
      onSubmitEquityOrder,
      onWalkEquityOrder,
      onCancelEquityOrder,
      onCreatePriceTrigger,
      onMovePriceTrigger,
      onCancelPriceTrigger,
      onToggleTradingMode,
    ]);

    const renderPodChart = (idx: number, isMaximized: boolean) => {
      const pod = pods[idx]!;
      const podSym = normalizeSymbol(pod.symbol) || linkedSymbol;
      const spec = TILE_SPEC_BY_ID[pod.timeframeId];
      const isPrimarySym = podSym === linkedSymbol;
      const extraKey = `${podSym}|${spec.sourceInterval}|${bounds}`;
      const rawPodBars = isPrimarySym
        ? (activeBarsByInterval[spec.sourceInterval] ?? EMPTY_BARS)
        : (extraBarsByKey[extraKey] ?? EMPTY_BARS);
      const bars = rawPodBars;
      const isLoading = isPrimarySym
        ? Boolean(activeLoadingByInterval[spec.sourceInterval])
        : Boolean(extraLoadingByKey[extraKey]);
      const errorMessage = isPrimarySym
        ? (activeErrorsByInterval[spec.sourceInterval] ?? null)
        : (extraErrorsByKey[extraKey] ?? null);
      const podMeta = isPrimarySym
        ? getSymbolQuoteMeta(snapshot, podSym, matchedEquityBook)
        : getSymbolQuoteMeta(snapshot, podSym, null);

      return (
        <TosChartTile
          testId={`tos-pod-chart-${idx}`}
          timeframeId={spec.id}
          timeframeLabel={spec.label}
          interval={spec.interval}
          bounds={bounds}
          symbol={podSym}
          bars={bars}
          liveSpotSubCents={podMeta.priceSubCents > 0 ? podMeta.priceSubCents : null}
          bidSubCents={podMeta.bidSubCents > 0 ? podMeta.bidSubCents : undefined}
          askSubCents={podMeta.askSubCents > 0 ? podMeta.askSubCents : undefined}
          changePct={podMeta.changePct ?? undefined}
          isLoading={isLoading}
          errorMessage={errorMessage}
          showStudies={showStudies}
          showMovingAverages={showMovingAverages}
          isMaximized={isMaximized}
          linkGroup={pod.linkGroup}
          isFocused={idx === focusedPodIdx}
          onToggleMaximize={podToggleMaximizeHandlers[idx]!}
          onChangeTimeframe={podChangeTimeframeHandlers[idx]!}
          onChangeSymbol={podChangeSymbolHandlers[idx]!}
          onCycleLinkGroup={podCycleLinkGroupHandlers[idx]!}
          onRefresh={handleManualRefreshAll}
          chartTradeContext={podTradeContexts[idx] ?? null}
        />
      );
    };

    const renderPodActiveTrader = (idx: number) => {
      const pod = pods[idx]!;
      const podSym = normalizeSymbol(pod.symbol) || linkedSymbol;
      const resolved = resolvedPods[idx];
      const quote = resolved?.quote ?? null;
      const position = resolved?.position ?? null;
      const podAvailableOptions = availableOptionsBySymbol.get(podSym) ?? EMPTY_OPTIONS;
      const podMeta =
        podSym === linkedSymbol
          ? getSymbolQuoteMeta(snapshot, podSym, matchedEquityBook)
          : getSymbolQuoteMeta(snapshot, podSym, null);
      const activeAcct = snapshot?.activeAccountNumber ?? null;
      const podEqPos =
        (snapshot?.equityPositions ?? []).find(
          (p) =>
            normalizeSymbol(p.symbol) === podSym &&
            (!activeAcct || p.accountNumber === activeAcct),
        ) ?? null;
      const podEqTape = tapeBySymbol[podSym] ?? EMPTY_TAPE;
      const optTape = quote ? (optionTapeById[quote.optionId] ?? EMPTY_TAPE) : EMPTY_TAPE;

      return (
        <TosActiveTraderCell
          slotId={`pod-${idx}`}
          mode={pod.mode}
          onChangeMode={podChangeModeHandlers[idx]!}
          snapshot={snapshot}
          quote={quote ?? undefined}
          position={position ?? undefined}
          availableOptions={podAvailableOptions}
          onSelectOptionId={podSelectOptionIdHandlers[idx]!}
          equitySymbol={podSym}
          equityPriceSubCents={podMeta.priceSubCents}
          equityChangePct={podMeta.changePct ?? undefined}
          equityPosition={podEqPos ?? undefined}
          equityBook={podSym === linkedSymbol ? (matchedEquityBook ?? undefined) : undefined}
          onChangeEquitySymbol={podChangeSymbolHandlers[idx]!}
          tapePrints={pod.mode === 'equity' ? podEqTape : optTape}
          safetyMode={safetyMode}
          isLiveMode={isLiveMode}
          isFrozenQuotes={isFrozenQuotes}
          isFlatteningAll={isFlatteningAll}
          flatteningOptionIds={flatteningOptionIds}
          flattenLockedOptionIds={flattenLockedOptionIds}
          smartFastPace={smartFastPace}
          smartFallbackToMarket={smartFallbackToMarket}
          onSubmitOrder={onSubmitOrder}
          onCancelOrder={onCancelOrder}
          onFlattenPosition={onFlattenPosition}
          onSubmitEquityOrder={onSubmitEquityOrder}
          onCancelEquityOrder={onCancelEquityOrder}
          onFlattenEquityPosition={onFlattenEquityPosition}
          onCreatePriceTrigger={onCreatePriceTrigger}
          onCancelPriceTrigger={onCancelPriceTrigger}
          linkGroup={pod.linkGroup}
          onCycleLinkGroup={podCycleLinkGroupHandlers[idx]!}
          onLinkSymbol={podChangeSymbolHandlers[idx]!}
        />
      );
    };

    const renderDesktopPod = (idx: number, gridColumn: number, gridRow: number) => {
      const pod = pods[idx]!;
      const isSplitActive = draggingHandle === `pod-split-${idx}`;
      return (
        <div
          key={`pod-${idx}`}
          ref={(el) => {
            podContainerRefs.current[idx] = el;
          }}
          data-testid={`tos-pod-${idx}`}
          onPointerDown={() => setFocusedPodIdx(idx)}
          style={{ gridColumn, gridRow }}
          className={`min-w-0 min-h-0 h-full w-full flex overflow-hidden rounded-[6px] border bg-[#141517] transition-colors ${
            idx === focusedPodIdx ? 'border-[#26A69A]/40' : 'border-white/[0.08]'
          }`}
        >
          {/* Left: Chart */}
          <div
            style={{ width: `calc(${pod.chartSplitPct}% - 3px)` }}
            className="min-w-0 min-h-0 h-full shrink-0 overflow-hidden"
          >
            {renderPodChart(idx, false)}
          </div>

          {/* Center: Draggable Internal Vertical Splitter (Chart | Active Trader) */}
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={`Resize pod ${idx + 1} chart and active trader`}
            aria-valuenow={Math.round(pod.chartSplitPct)}
            aria-valuemin={MIN_POD_SPLIT_PCT}
            aria-valuemax={MAX_POD_SPLIT_PCT}
            data-testid={`tos-pod-split-${idx}`}
            data-dragging={isSplitActive ? 'true' : undefined}
            onPointerDown={(e) => handleStartPodSplit(idx, e)}
            onDoubleClick={() => persistPodSplit(idx, DEFAULT_POD_SPLIT_PCT)}
            onKeyDown={(e) => handlePodSplitKeyDown(idx, e)}
            title="Drag to resize Chart vs. Active Trader · Double-click to reset (54/46)"
            className={`w-[6px] shrink-0 cursor-col-resize select-none flex items-center justify-center transition-colors group ${
              isSplitActive ? 'bg-white/[0.22]' : 'bg-white/[0.06] hover:bg-white/[0.16]'
            }`}
          >
            <span
              aria-hidden="true"
              className={`w-px h-8 rounded-full transition-colors ${
                isSplitActive ? 'bg-white/60' : 'bg-white/[0.12] group-hover:bg-white/40'
              }`}
            />
          </div>

          {/* Right: Active Trader */}
          <div className="flex-1 min-w-0 min-h-0 h-full overflow-hidden">
            {renderPodActiveTrader(idx)}
          </div>
        </div>
      );
    };

    const gridTemplateStyle: React.CSSProperties =
      podCount === 1
        ? {
            gridTemplateColumns: '1fr',
            gridTemplateRows: '1fr',
          }
        : podCount === 2
          ? {
              gridTemplateColumns: `${col2Pcts[0]}fr 6px ${col2Pcts[1]}fr`,
              gridTemplateRows: '1fr',
            }
          : podCount === 4
            ? {
                gridTemplateColumns: `${col2Pcts[0]}fr 6px ${col2Pcts[1]}fr`,
                gridTemplateRows: `${row2Pcts[0]}fr 6px ${row2Pcts[1]}fr`,
              }
            : {
                gridTemplateColumns: `${col2Pcts[0]}fr 6px ${col2Pcts[1]}fr`,
                gridTemplateRows: `${row3Pcts[0]}fr 6px ${row3Pcts[1]}fr 6px ${row3Pcts[2]}fr`,
              };

    return (
      <div
        data-testid="tos-workspace"
        className="h-full w-full min-h-0 flex flex-col overflow-hidden bg-[#111214]"
      >
        {/* Top ToS Sub-Toolbar (~32px high) */}
        <div className="h-8 shrink-0 px-2 flex items-center justify-between gap-2 bg-[#141517] border-b border-white/[0.075] overflow-x-auto no-scrollbar">
          {/* Left: Rail Toggle + Linked Symbol Pill + Ticker Tape */}
          <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
            {isDesktop && (
              <button
                type="button"
                data-testid="tos-toggle-rail"
                aria-pressed={leftRailOpen}
                onClick={handleToggleLeftRail}
                title={leftRailOpen ? 'Hide Watchlist & Tape Sidebar' : 'Show Watchlist & Tape Sidebar'}
                className={`inline-flex h-6 px-2 rounded items-center gap-1 border text-data font-display font-medium active:scale-[0.98] transition-all duration-150 shrink-0 whitespace-nowrap ${
                  leftRailOpen
                    ? 'bg-white/[0.1] border-white/[0.18] text-[#F4F5F7]'
                    : 'bg-[#1B1D21] border-white/[0.075] text-[#9BA1AE] hover:text-[#F4F5F7] hover:bg-white/[0.06]'
                }`}
              >
                <PanelLeft className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
                <span>{leftRailOpen ? 'Hide Rail' : 'Sidebar'}</span>
              </button>
            )}

            {/* Linked Symbol Pill with Muted Burgundy "1" Link Badge */}
            {editingSymbol ? (
              <form onSubmit={handleSubmitSymbolInput} className="inline-flex items-center shrink-0">
                <span className="h-6 px-1.5 rounded-l bg-[#6E2B2B]/75 text-[#E5B4B4] border border-r-0 border-[#9E4242]/35 font-mono-num text-compact font-bold inline-flex items-center">
                  1
                </span>
                <input
                  type="text"
                  autoFocus
                  value={symbolInput}
                  onChange={(e) => setSymbolInput(e.target.value.toUpperCase())}
                  onBlur={() => {
                    setEditingSymbol(false);
                    setSymbolInput('');
                  }}
                  placeholder={linkedSymbol}
                  aria-label="Enter linked symbol"
                  className="h-6 w-20 px-1.5 rounded-r bg-[#1B1D21] border border-[#9E4242]/45 text-data font-mono-num font-bold text-[#F4F5F7] uppercase focus:outline-none"
                />
              </form>
            ) : (
              <button
                type="button"
                data-testid="tos-linked-symbol-btn"
                onClick={() => {
                  setSymbolInput(focusedSymbol);
                  setEditingSymbol(true);
                }}
                title={
                  focusedPod.linkGroup > 0
                    ? `Pod ${focusedPodIdx + 1} (Link Group ${focusedPod.linkGroup}) — Click to change ticker`
                    : `Pod ${focusedPodIdx + 1} (Unlinked) — Click to change ticker`
                }
                className="h-6 pl-1 pr-2 rounded bg-[#1B1D21] border border-white/[0.1] hover:border-white/[0.2] inline-flex items-center gap-1.5 shrink-0 transition-colors"
              >
                <span className="px-1 h-4 rounded-sm bg-[#26A69A]/18 text-[#7FE0D6] border border-[#26A69A]/35 font-mono-num text-compact font-bold inline-flex items-center justify-center leading-none">
                  {focusedPod.linkGroup > 0 ? `G${focusedPod.linkGroup}` : `P${focusedPodIdx + 1}`}
                </span>
                <TickerLogo symbol={focusedSymbol} size={14} />
                <span className="font-display font-bold text-xs text-[#F4F5F7] tracking-wide">
                  {focusedSymbol}
                </span>
                {linkedMeta.priceSubCents > 0 && (
                  <span className="font-mono-num text-data font-semibold text-[#C6CBD6]">
                    {(linkedMeta.priceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
                  </span>
                )}
                {linkedMeta.changePct !== null && (
                  <span
                    className={`font-mono-num text-compact font-semibold ${
                      linkedMeta.changePct >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'
                    }`}
                  >
                    {formatPct(linkedMeta.changePct, true, 2)}
                  </span>
                )}
              </button>
            )}

            <div className="w-px h-4 bg-white/[0.08] shrink-0" aria-hidden="true" />

            {/* Live Quick Symbol Switcher Ticker Tape */}
            <div className="flex items-center gap-1 min-w-0 overflow-x-auto no-scrollbar">
              {tickerTapeItems.map((item) => {
                const active = item.symbol === linkedSymbol;
                const pos = (item.changePct ?? 0) >= 0;
                return (
                  <button
                    key={item.symbol}
                    type="button"
                    onClick={() => handleSelectSymbolLocal(item.symbol)}
                    data-testid={`tos-quick-sym-${item.symbol}`}
                    className={`h-6 px-1.5 rounded text-data font-mono-num inline-flex items-center gap-1 shrink-0 whitespace-nowrap border active:scale-[0.98] transition-all duration-150 ${
                      active
                        ? 'bg-white/[0.11] border-white/[0.2] text-[#F4F5F7]'
                        : 'bg-[#181A1E] border-white/[0.06] text-[#9BA1AE] hover:text-[#F4F5F7] hover:bg-white/[0.05]'
                    }`}
                  >
                    <TickerLogo symbol={item.symbol} size={13} />
                    <span className="font-display font-bold text-[#F4F5F7]">{item.symbol}</span>
                    {item.priceSubCents > 0 && (
                      <span className="hidden min-[1200px]:inline text-[#B8BECB]">
                        {(item.priceSubCents / SUBCENTS_PER_DOLLAR).toFixed(2)}
                      </span>
                    )}
                    {item.changePct !== null && (
                      <span
                        className={`text-compact font-semibold ${
                          pos ? 'text-[#26A69A]' : 'text-[#D1594D]'
                        }`}
                      >
                        {formatPct(item.changePct, true, 2)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right: Restore + Pod Count (2|4|6) + Bounds + Studies + MAs + Reset + Refresh */}
          <div className="flex items-center gap-1 shrink-0">
            {maximizedPodIdx !== null && (
              <button
                type="button"
                data-testid="tos-restore-grid-btn"
                onClick={() => setMaximizedPodIdx(null)}
                className="h-6 px-2 rounded bg-[#26A69A]/14 border border-[#26A69A]/35 text-[#4DC4B8] hover:bg-[#26A69A]/22 text-data font-display font-semibold inline-flex items-center gap-1 shrink-0 active:scale-[0.98] transition-all duration-150"
              >
                <Minimize2 className="w-3 h-3" strokeWidth={1.65} aria-hidden="true" />
                <span>Restore Grid</span>
              </button>
            )}

            {/* 1 | 2 | 4 | 6 Paired Pod Layout Selector */}
            <div
              role="group"
              aria-label="ToS grid pod count"
              className="h-6 p-0.5 rounded bg-[#1B1D21] border border-white/[0.075] inline-flex items-center gap-0.5 shrink-0"
            >
              <span className="hidden min-[1280px]:inline text-2xs uppercase tracking-wider font-display font-semibold text-[#7A8190] px-1 select-none">
                Pods
              </span>
              {([1, 2, 4, 6] as const).map((count) => (
                <button
                  key={count}
                  type="button"
                  data-testid={`tos-layout-${count}`}
                  aria-pressed={podCount === count}
                  onClick={() => handleChangePodCount(count)}
                  title={
                    count === 1
                      ? '1 full-size paired [Chart | Active Trader] pod'
                      : `${count} paired [Chart | Active Trader] pods`
                  }
                  className={`h-5 px-2 rounded text-compact font-mono-num font-semibold active:scale-[0.98] transition-all duration-150 ${
                    podCount === count
                      ? 'bg-[#F4F5F7] text-[#141517]'
                      : 'text-[#9BA1AE] hover:text-[#F4F5F7]'
                  }`}
                >
                  {count}
                </button>
              ))}
            </div>

            {/* Bounds Toggle (RTH / EXT / 24/5) */}
            <div
              role="group"
              aria-label="Session bounds"
              className="h-6 p-0.5 rounded bg-[#1B1D21] border border-white/[0.075] inline-flex items-center gap-0.5 shrink-0"
            >
              {(
                [
                  { id: 'regular' as const, label: 'RTH', tip: 'Regular Trading Hours (9:30 AM – 4:00 PM ET)' },
                  { id: 'extended' as const, label: 'EXT', tip: 'Extended Hours (Pre-Market + After-Hours)' },
                  { id: '24_5' as const, label: '24H', tip: '24-Hour Market (Sun 8 PM – Fri 8 PM ET)' },
                ]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={bounds === opt.id}
                  title={opt.tip}
                  onClick={() => handleChangeBounds(opt.id)}
                  className={`h-5 px-1.5 rounded text-compact font-mono-num font-semibold active:scale-[0.98] transition-all duration-150 ${
                    bounds === opt.id
                      ? 'bg-[#F4F5F7] text-[#141517]'
                      : 'text-[#9BA1AE] hover:text-[#F4F5F7]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {/* Studies Toggle (RSI + MACD) */}
            <button
              type="button"
              aria-pressed={showStudies}
              onClick={handleToggleStudies}
              title="Toggle RSI(14) & MACD(12,26,9) lower panes"
              className={`h-6 px-1.5 rounded border text-compact font-display font-semibold inline-flex items-center gap-1 shrink-0 whitespace-nowrap active:scale-[0.98] transition-all duration-150 ${
                showStudies
                  ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#4DC4B8]'
                  : 'bg-[#1B1D21] border-white/[0.075] text-[#9BA1AE] hover:text-[#F4F5F7]'
              }`}
            >
              <BarChart2 className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
              <span>Studies</span>
            </button>

            {/* MAs Toggle */}
            <button
              type="button"
              aria-pressed={showMovingAverages}
              onClick={handleToggleMovingAverages}
              title="Toggle Moving Averages (EMA / VWAP)"
              className={`h-6 px-1.5 rounded border text-compact font-display font-semibold inline-flex items-center gap-1 shrink-0 whitespace-nowrap active:scale-[0.98] transition-all duration-150 ${
                showMovingAverages
                  ? 'bg-white/[0.1] border-white/[0.2] text-[#F4F5F7]'
                  : 'bg-[#1B1D21] border-white/[0.075] text-[#9BA1AE] hover:text-[#F4F5F7]'
              }`}
            >
              <Activity className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
              <span>MAs</span>
            </button>

            {/* Reset Pane Sizes Button */}
            {isDesktop && (
              <button
                type="button"
                data-testid="tos-reset-layout-btn"
                onClick={handleResetLayout}
                title="Reset sidebar, grid, and pod split sizes to defaults"
                className="h-6 px-1.5 rounded bg-[#1B1D21] border border-white/[0.075] hover:bg-white/[0.07] text-[#9BA1AE] hover:text-[#F4F5F7] text-compact font-display font-medium inline-flex items-center gap-1 shrink-0 whitespace-nowrap active:scale-[0.98] transition-all duration-150"
              >
                <RotateCcw className="w-3 h-3 shrink-0" strokeWidth={1.65} aria-hidden="true" />
                <span>Reset</span>
              </button>
            )}

            {/* Visible Chart Error Pill with Click-to-Retry */}
            {firstVisibleError && (
              <button
                type="button"
                data-testid="tos-chart-error-btn"
                onClick={handleManualRefreshAll}
                title={`${firstVisibleError} — Click to retry`}
                className="h-6 px-1.5 rounded bg-[#D1594D]/14 border border-[#D1594D]/40 hover:bg-[#D1594D]/22 text-[#EDA199] text-compact font-mono-num font-semibold max-w-[170px] truncate shrink-0 active:scale-[0.98] transition-all duration-150"
              >
                {firstVisibleError.length > 24
                  ? `${firstVisibleError.slice(0, 23)}…`
                  : firstVisibleError}
              </button>
            )}

            {/* Refresh Button */}
            <button
              type="button"
              onClick={handleManualRefreshAll}
              title="Refresh visible timeframes & L2 depth"
              aria-label="Refresh charts and depth"
              className="h-6 px-2 rounded bg-[#1B1D21] border border-white/[0.075] hover:bg-white/[0.08] text-[#9BA1AE] hover:text-[#F4F5F7] text-compact font-display font-medium inline-flex items-center gap-1 shrink-0 whitespace-nowrap active:scale-[0.98] transition-all duration-150"
            >
              <RefreshCw
                strokeWidth={1.65}
                className={`w-3 h-3 shrink-0 ${isRefreshingAll ? 'animate-spin text-[#26A69A]' : ''}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>

        {/* Viewport-Conditional Rendering: Desktop >=1100px Paired Pods Grid OR Narrow <1100px Stacked Tabs */}
        {!isDesktop ? (
          <>
            {/* Compact <1100px 2-Tab Switcher (Zero Horizontal Overflow) */}
            <div className="shrink-0 px-1.5 pt-1.5 pb-1 bg-[#111214]">
              <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-[#141517] border border-white/[0.075] text-data">
                {(
                  [
                    { id: 'pods' as const, label: `Pods (${podCount})` },
                    { id: 'rail' as const, label: 'Watchlist & Tape' },
                  ]
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setCompactTab(tab.id)}
                    className={`py-1 rounded-md font-display font-semibold transition-colors ${
                      compactTab === tab.id
                        ? 'bg-[#F4F5F7] text-[#141517]'
                        : 'text-[#9BA1AE] hover:text-[#F4F5F7]'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Compact <1100px Body */}
            <div className="flex-1 min-h-0 min-w-0 p-1.5 overflow-hidden">
              {compactTab === 'pods' ? (
                maximizedPodIdx !== null ? (
                  <div className="h-full w-full min-h-0 overflow-hidden">
                    {renderPodChart(maximizedPodIdx, true)}
                  </div>
                ) : (
                  <div className="h-full w-full overflow-y-auto cockpit-scroll space-y-2">
                    {Array.from({ length: podCount }, (_, idx) => (
                      <div
                        key={`mobile-pod-${idx}`}
                        data-testid={`tos-pod-${idx}`}
                        className="rounded-[6px] border border-white/[0.08] bg-[#141517] overflow-hidden flex flex-col"
                      >
                        <div className="h-[240px] w-full min-w-0 overflow-hidden border-b border-white/[0.075]">
                          {renderPodChart(idx, false)}
                        </div>
                        <div className="h-[310px] w-full min-w-0 overflow-hidden">
                          {renderPodActiveTrader(idx)}
                        </div>
                      </div>
                    ))}
                  </div>
                )
              ) : (
                <div className="h-full w-full min-h-0 overflow-hidden">
                  <TosLeftRail
                    snapshot={snapshot}
                    activeSymbol={linkedSymbol}
                    tapeBySymbol={tapeBySymbol}
                    tapeSymbols={tapeSymbols}
                    onSelectSymbol={handleSelectSymbolLocal}
                    onChangeTapeSymbols={handleChangeTapeSymbols}
                  />
                </div>
              )}
            </div>
          </>
        ) : (
          /* Desktop >=1100px Adjustable 2/4/6 Paired [Chart | Active Trader] Pods + Optional Draggable Left Rail */
          <div className="flex flex-1 min-h-0 min-w-0 p-1.5 overflow-hidden">
            {leftRailOpen && (
              <>
                <div
                  style={{ width: `${leftRailWidthPx}px` }}
                  className="shrink-0 min-h-0 h-full overflow-hidden"
                >
                  <TosLeftRail
                    snapshot={snapshot}
                    activeSymbol={linkedSymbol}
                    tapeBySymbol={tapeBySymbol}
                    tapeSymbols={tapeSymbols}
                    onSelectSymbol={handleSelectSymbolLocal}
                    onChangeTapeSymbols={handleChangeTapeSymbols}
                    onCollapse={handleCollapseLeftRail}
                  />
                </div>

                {/* Vertical Resize Handle between Left Rail and Pod Grid */}
                <div
                  role="separator"
                  tabIndex={0}
                  aria-orientation="vertical"
                  aria-label="Resize left rail width"
                  aria-valuenow={leftRailWidthPx}
                  aria-valuemin={MIN_LEFT_RAIL_WIDTH_PX}
                  aria-valuemax={MAX_LEFT_RAIL_WIDTH_PX}
                  data-testid="tos-rail-resize"
                  data-dragging={draggingHandle === 'rail' ? 'true' : undefined}
                  onPointerDown={handleStartRailResize}
                  onDoubleClick={() => persistRailWidth(DEFAULT_LEFT_RAIL_WIDTH_PX)}
                  onKeyDown={handleRailResizeKeyDown}
                  title="Drag to resize left rail · Double-click to reset"
                  className={`w-[5px] shrink-0 cursor-col-resize select-none flex items-center justify-center rounded-sm transition-colors group ${
                    draggingHandle === 'rail'
                      ? 'bg-white/[0.22]'
                      : 'bg-white/[0.06] hover:bg-white/[0.16]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`w-px h-8 rounded-full transition-colors ${
                      draggingHandle === 'rail'
                        ? 'bg-white/60'
                        : 'bg-white/[0.1] group-hover:bg-white/40'
                    }`}
                  />
                </div>
              </>
            )}

            {maximizedPodIdx !== null ? (
              <div className="flex-1 min-w-0 min-h-0 h-full overflow-hidden">
                {renderPodChart(maximizedPodIdx, true)}
              </div>
            ) : (
              <div
                ref={gridContainerRef}
                data-testid="tos-flexible-grid"
                style={gridTemplateStyle}
                className="flex-1 min-w-0 min-h-0 grid overflow-hidden"
              >
                {/* Render visible paired pods (1 -> 1x1 full-size, 2 -> 2x1 side-by-side, 4 -> 2x2, 6 -> 2x3) */}
                {podCount === 1 ? (
                  renderDesktopPod(0, 1, 1)
                ) : podCount === 2 ? (
                  <>
                    {renderDesktopPod(0, 1, 1)}
                    {renderDesktopPod(1, 3, 1)}
                  </>
                ) : podCount === 4 ? (
                  <>
                    {renderDesktopPod(0, 1, 1)}
                    {renderDesktopPod(1, 3, 1)}
                    {renderDesktopPod(2, 1, 3)}
                    {renderDesktopPod(3, 3, 3)}
                  </>
                ) : (
                  <>
                    {renderDesktopPod(0, 1, 1)}
                    {renderDesktopPod(1, 3, 1)}
                    {renderDesktopPod(2, 1, 3)}
                    {renderDesktopPod(3, 3, 3)}
                    {renderDesktopPod(4, 1, 5)}
                    {renderDesktopPod(5, 3, 5)}
                  </>
                )}

                {/* Outer Vertical Column Resize Handle (only for 2-column layouts: 2, 4, and 6 pods) */}
                {podCount > 1 && (
                  <div
                    role="separator"
                    tabIndex={0}
                    aria-orientation="vertical"
                    aria-label="Resize left and right pod columns"
                    aria-valuenow={Math.round(col2Pcts[0])}
                    aria-valuemin={MIN_COL2_PCT}
                    aria-valuemax={100 - MIN_COL2_PCT}
                    data-testid="tos-col-resize-0"
                    data-dragging={draggingHandle === 'col-0' ? 'true' : undefined}
                    style={{ gridColumn: 2, gridRow: '1 / -1' }}
                    onPointerDown={handleStartColResize}
                    onDoubleClick={() => persistCol2Pcts([...DEFAULT_COL2_PCTS])}
                    onKeyDown={handleColResizeKeyDown}
                    title="Drag to resize columns · Double-click to reset"
                    className={`cursor-col-resize select-none flex items-center justify-center rounded-sm z-10 transition-colors group ${
                      draggingHandle === 'col-0'
                        ? 'bg-white/[0.22]'
                        : 'bg-white/[0.06] hover:bg-white/[0.16]'
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`w-px h-10 rounded-full transition-colors ${
                        draggingHandle === 'col-0'
                          ? 'bg-white/60'
                          : 'bg-white/[0.08] group-hover:bg-white/40'
                      }`}
                    />
                  </div>
                )}

                {/* Outer Horizontal Row Resize Handles (0 for 2-pod side-by-side; 1 for 4 pods; 2 for 6 pods) */}
                {(podCount === 6
                  ? ([0, 1] as const)
                  : podCount === 4
                    ? ([0] as const)
                    : ([] as const)
                ).map((rowIdx) => {
                  const isActive = draggingHandle === `row-${rowIdx}`;
                  const curVal = podCount === 6 ? Math.round(row3Pcts[rowIdx]) : Math.round(row2Pcts[0]);
                  const minVal = podCount === 6 ? MIN_ROW3_PCT : MIN_ROW2_PCT;
                  const maxVal = podCount === 6 ? 100 - MIN_ROW3_PCT * 2 : 100 - MIN_ROW2_PCT;
                  return (
                    <div
                      key={`row-resize-${rowIdx}`}
                      role="separator"
                      tabIndex={0}
                      aria-orientation="horizontal"
                      aria-label={`Resize row ${rowIdx + 1} and ${rowIdx + 2}`}
                      aria-valuenow={curVal}
                      aria-valuemin={minVal}
                      aria-valuemax={maxVal}
                      data-testid={`tos-row-resize-${rowIdx}`}
                      data-dragging={isActive ? 'true' : undefined}
                      style={{ gridColumn: '1 / -1', gridRow: (rowIdx + 1) * 2 }}
                      onPointerDown={(e) => handleStartRowResize(rowIdx, e)}
                      onDoubleClick={() =>
                        podCount === 6
                          ? persistRow3Pcts([...DEFAULT_ROW3_PCTS])
                          : persistRow2Pcts([...DEFAULT_ROW2_PCTS])
                      }
                      onKeyDown={(e) => handleRowResizeKeyDown(rowIdx, e)}
                      title="Drag to resize rows · Double-click to reset"
                      className={`cursor-row-resize select-none flex items-center justify-center rounded-sm z-10 transition-colors group ${
                        isActive ? 'bg-white/[0.22]' : 'bg-white/[0.06] hover:bg-white/[0.16]'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className={`h-px w-12 rounded-full transition-colors ${
                          isActive ? 'bg-white/60' : 'bg-white/[0.08] group-hover:bg-white/40'
                        }`}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  },
  (prev, next) => {
    for (const k of Object.keys(prev) as Array<keyof TosWorkspaceProps>) {
      if (k === 'snapshot') continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    for (const k of Object.keys(next) as Array<keyof TosWorkspaceProps>) {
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
      ps.brokerOrders === ns.brokerOrders &&
      ps.equityCapabilities === ns.equityCapabilities &&
      ps.equityOrders === ns.equityOrders &&
      ps.equityPositions === ns.equityPositions &&
      ps.isSimServer === ns.isSimServer &&
      ps.localOrders === ns.localOrders &&
      ps.marketPulse === ns.marketPulse &&
      ps.marketSession === ns.marketSession &&
      ps.marketSessionLabel === ns.marketSessionLabel &&
      ps.optionPositions === ns.optionPositions &&
      ps.policy === ns.policy &&
      ps.priceTriggers === ns.priceTriggers &&
      ps.rateLimitedUntilMs === ns.rateLimitedUntilMs &&
      ps.transportState === ns.transportState &&
      ps.underlyingQuotes === ns.underlyingQuotes &&
      ps.watchlistSymbols === ns.watchlistSymbols &&
      Math.floor((ps.serverNowMs ?? 0) / 60_000) === Math.floor((ns.serverNowMs ?? 0) / 60_000)
    );
  },
);
TosWorkspace.displayName = 'TosWorkspace';
