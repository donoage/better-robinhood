import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  resolveIndexQuoteSymbol,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CreatePriceTriggerRequest,
  type EquityBrokerOrder,
  type EquityMarketSessionState,
  type EquityOrderIntentInput,
  type EquityPosition,
  type IndexQuotePulse,
  type OptionContractQuote,
  type OptionPosition,
  type PriceTrigger,
  type SingleLegOrderIntent,
  type TransportState,
} from '@better-robinhood/shared';
import type { ExecutionSafetyMode } from '../hooks/useHoldAction';
import type { ChartTradeContext } from './ChartOrderOverlay';
import { Briefcase, Link2, PanelRight, RefreshCw, Unlink2 } from 'lucide-react';
import { cockpitApi } from '../api/client';
import { decideRateLimitRecoveryAction } from '../lib/chainSyncHelpers';
import { CASH_INDEX_SYMBOLS } from '../lib/chartUtils';
import { PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import type {
  CandleBar,
  ChartBounds,
  ChartInterval,
  SymbolCandles,
} from '../lib/chartsAndAnalytics';
import {
  NORMALIZED_CHART_TIMEFRAMES,
  normalizeChartInterval,
  TIMEFRAME_SPEC_BY_ID,
  type NormalizedTimeframeId,
} from '../lib/chartTimeframes';
import {
  formatDteBadge,
  formatExpNumeric,
  formatStrikeCompact,
  formatSubCentsPlain,
} from '../utils/format';
import {
  MultiChartTile,
  useIsPaperTheme,
  type ChartSyncBus,
  type ChartSyncPeer,
  type TilePriceLineSpec,
} from './MultiChartTile';

export type MultiChartLayout = 1 | 2 | 4 | 6;
type DeskChartLayout = 1 | 2 | 4;

export interface SelectedContractLevels {
  label: string;
  strikePrice: number;
  breakevenPrice: number | null;
  isCall: boolean;
}

export interface MultiChartGridProps {
  activeChainSymbol: string;
  underlyingQuotes: Record<string, number> | undefined;
  marketPulse?: readonly IndexQuotePulse[];
  optionPositions: readonly OptionPosition[];
  priceTriggers: readonly PriceTrigger[];
  focusSymbolRequest?: { symbol: string; seq: number } | null;
  onConsumeFocusRequest?: () => void;
  timeframeRequest?: { timeframeId: NormalizedTimeframeId; seq: number } | null;
  onConsumeTimeframeRequest?: () => void;
  onLinkToChain: (symbol: string, openBlade?: boolean) => void;
  onPickChartTrigger: (symbol: string, targetSubCents: number) => void;
  embeddedDeskMode?: boolean;
  selectedContractLevels?: SelectedContractLevels | null;
  selectedQuote?: OptionContractQuote | null;
  workingOrders?: readonly BrokerOrder[];
  tradeBladeOpen?: boolean;
  onToggleTradeBlade?: () => void;
  isAuthenticated?: boolean;
  transportState?: TransportState | null;
  rateLimitedUntilMs?: number | null;
  serverPreferences?: Record<string, unknown> | null;
  onPersistPreference?: (patch: Record<string, unknown>) => void;
  /** Called once after the initial non-aborted candle batch settles (success or error) */
  onInitialReady?: () => void;
  accountNumber?: string | null;
  isAccountTradable?: boolean;
  safetyMode?: ExecutionSafetyMode;
  isLiveMode?: boolean;
  isFrozenQuotes?: boolean;
  equityMarketSession?: EquityMarketSessionState | null;
  equityPositions?: readonly EquityPosition[];
  equityOrders?: readonly EquityBrokerOrder[];
  onSubmitOrder?: (refId: string, intent: SingleLegOrderIntent) => Promise<boolean>;
  onWalkOrder?: (
    order: BrokerOrder,
    newLimitPriceSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder?: (brokerOrderId: string) => Promise<void>;
  onSubmitEquityOrder?: (refId: string, intent: EquityOrderIntentInput) => Promise<boolean>;
  onWalkEquityOrder?: (
    brokerOrderId: string,
    newLimitPriceSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void>;
  onCreatePriceTrigger?: (req: CreatePriceTriggerRequest) => Promise<void>;
  onMovePriceTrigger?: (triggerId: string, newTargetSubCents: number) => Promise<void>;
  onCancelPriceTrigger?: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onToggleTradingMode?: (mode: 'READ_ONLY' | 'LIVE') => Promise<void>;
}

const WALL_STORAGE_KEY = 'rh_cockpit_multichart_prefs_v1';
const DESK_LAYOUT_STORAGE_KEY = 'rh_cockpit_desk_chart_layout_v1';
const DESK_SLOTS_STORAGE_KEY = 'rh_cockpit_desk_chart_slots_v1';
const DESK_SHOW_CONTRACT_STORAGE_KEY = 'rh_cockpit_desk_show_contract_chart_v1';
const DESK_CONTRACT_SPLIT_STORAGE_KEY = 'rh_cockpit_desk_contract_split_pct_v1';
const VALID_SLOT_SYMBOL_RE = /^[A-Z0-9.\-^]{1,12}$/;
const DEFAULT_CONTRACT_SPLIT_PCT = 54;
const MIN_CONTRACT_SPLIT_PCT = 30;
const MAX_CONTRACT_SPLIT_PCT = 70;
const CONTRACT_SLOT_IDX = -1;
const DEFAULT_SLOTS = ['SPY', 'QQQ', 'NVDA', 'TSLA', 'AAPL', 'IWM'] as const;
const EMPTY_BARS: readonly CandleBar[] = [];
const EMPTY_PRICE_LINES: readonly TilePriceLineSpec[] = [];
const EMPTY_ORDERS: readonly BrokerOrder[] = [];
const CANDLES_CACHE_MAX_ENTRIES = 24;

function clampContractSplitPct(raw: number): number {
  return Math.max(MIN_CONTRACT_SPLIT_PCT, Math.min(MAX_CONTRACT_SPLIT_PCT, Math.round(raw * 10) / 10));
}

function loadDeskShowContractChart(): boolean {
  try {
    const raw = window.localStorage.getItem(DESK_SHOW_CONTRACT_STORAGE_KEY);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // ignore storage errors
  }
  return true;
}

function saveDeskShowContractChart(show: boolean): void {
  try {
    window.localStorage.setItem(DESK_SHOW_CONTRACT_STORAGE_KEY, show ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

function loadDeskContractSplitPct(): number {
  try {
    const raw = window.localStorage.getItem(DESK_CONTRACT_SPLIT_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampContractSplitPct(parsed);
      }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_CONTRACT_SPLIT_PCT;
}

function saveDeskContractSplitPct(pct: number): void {
  try {
    window.localStorage.setItem(DESK_CONTRACT_SPLIT_STORAGE_KEY, String(clampContractSplitPct(pct)));
  } catch {
    // ignore storage errors
  }
}

function getCandleRefreshMs(interval: ChartInterval): number {
  switch (interval) {
    case '15second':
    case '30second':
      return 5_000;
    case 'minute':
      return 10_000;
    case 'hour':
    case '4hour':
    case 'day':
    case 'week':
    case 'month':
      return 60_000;
    default:
      return 20_000;
  }
}

interface PersistedPrefs {
  layout: MultiChartLayout;
  interval: ChartInterval;
  bounds: ChartBounds;
  syncEnabled: boolean;
  slots: string[];
}

const VALID_LAYOUTS = new Set<MultiChartLayout>([1, 2, 4, 6]);
const VALID_DESK_LAYOUTS = new Set<DeskChartLayout>([1, 2, 4]);
const VALID_BOUNDS = new Set<ChartBounds>(['regular', 'extended', '24_5']);

function parseChartIntervalPref(raw: unknown): ChartInterval | null {
  return normalizeChartInterval(raw);
}

function parseSlotsPref(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const slots: string[] = [...DEFAULT_SLOTS];
  let validCount = 0;
  for (let i = 0; i < 6; i++) {
    const s = typeof raw[i] === 'string' ? resolveIndexQuoteSymbol(raw[i]!) : '';
    if (s && VALID_SLOT_SYMBOL_RE.test(s)) {
      slots[i] = s;
      validCount += 1;
    }
  }
  return validCount > 0 ? slots : null;
}

function loadPersistedPrefs(): PersistedPrefs {
  const fallback: PersistedPrefs = {
    layout: 4,
    interval: '5minute',
    bounds: '24_5',
    syncEnabled: true,
    slots: [...DEFAULT_SLOTS],
  };
  try {
    const raw = window.localStorage.getItem(WALL_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedPrefs>;
    const layout = VALID_LAYOUTS.has(parsed.layout as MultiChartLayout)
      ? (parsed.layout as MultiChartLayout)
      : fallback.layout;
    const interval = parseChartIntervalPref(parsed.interval) ?? fallback.interval;
    const bounds = VALID_BOUNDS.has(parsed.bounds as ChartBounds)
      ? (parsed.bounds as ChartBounds)
      : fallback.bounds;
    const syncEnabled = typeof parsed.syncEnabled === 'boolean' ? parsed.syncEnabled : true;
    const rawSlots = Array.isArray(parsed.slots) ? parsed.slots : [];
    const slots: string[] = [...DEFAULT_SLOTS];
    for (let i = 0; i < 6; i++) {
      const s = typeof rawSlots[i] === 'string' ? resolveIndexQuoteSymbol(rawSlots[i]!) : '';
      if (s && VALID_SLOT_SYMBOL_RE.test(s)) {
        slots[i] = s;
      }
    }
    return { layout, interval, bounds, syncEnabled, slots };
  } catch {
    return fallback;
  }
}

function savePersistedPrefs(prefs: PersistedPrefs): void {
  try {
    window.localStorage.setItem(WALL_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota / privacy errors
  }
}

function loadDeskSlots(): string[] | null {
  try {
    const raw = window.localStorage.getItem(DESK_SLOTS_STORAGE_KEY);
    if (!raw) return null;
    return parseSlotsPref(JSON.parse(raw));
  } catch {
    return null;
  }
}

function saveDeskSlots(slots: string[]): void {
  try {
    window.localStorage.setItem(DESK_SLOTS_STORAGE_KEY, JSON.stringify(slots));
  } catch {
    // ignore storage errors
  }
}

function loadDeskLayout(): DeskChartLayout {
  try {
    const raw = window.localStorage.getItem(DESK_LAYOUT_STORAGE_KEY);
    if (!raw) return 1;
    const parsed = Number(raw) as DeskChartLayout;
    return VALID_DESK_LAYOUTS.has(parsed) ? parsed : 1;
  } catch {
    return 1;
  }
}

function saveDeskLayout(layout: DeskChartLayout): void {
  try {
    window.localStorage.setItem(DESK_LAYOUT_STORAGE_KEY, String(layout));
  } catch {
    // ignore storage errors
  }
}

function placeSymbolInSlot(prev: string[], symbol: string, targetSlotIdx: number): string[] {
  const upper = resolveIndexQuoteSymbol(symbol);
  const idx = Math.max(0, Math.min(prev.length - 1, targetSlotIdx));
  if (!upper || prev[idx] === upper) return prev;
  const next = [...prev];
  const existingIdx = next.indexOf(upper);
  if (existingIdx >= 0 && existingIdx !== idx) {
    next[existingIdx] = next[idx]!;
  }
  next[idx] = upper;
  return next;
}

const TIMEFRAME_OPTIONS: ReadonlyArray<{
  id: ChartInterval;
  label: string;
  hotkey: string;
}> = NORMALIZED_CHART_TIMEFRAMES.map((tf) => ({
  id: tf.interval,
  label: tf.label,
  hotkey: tf.hotkey,
}));

const WALL_LAYOUT_OPTIONS: ReadonlyArray<{ id: MultiChartLayout; label: string; tip: string }> = [
  { id: 1, label: '1', tip: 'Single chart (1×1)' },
  { id: 2, label: '2', tip: 'Dual charts (2×1)' },
  { id: 4, label: '4', tip: 'Quad grid (2×2)' },
  { id: 6, label: '6', tip: 'Six-chart wall (3×2)' },
];

const DESK_LAYOUT_OPTIONS: ReadonlyArray<{ id: DeskChartLayout; label: string; tip: string }> = [
  { id: 1, label: '1', tip: 'Hero single chart (1×1)' },
  { id: 2, label: '2', tip: 'Dual mini charts (2×1)' },
  { id: 4, label: '4', tip: 'Quad mini grid (2×2)' },
];

export const MultiChartGrid: React.FC<MultiChartGridProps> = React.memo(
  ({
    activeChainSymbol,
    underlyingQuotes,
    marketPulse,
    optionPositions,
    priceTriggers,
    focusSymbolRequest,
    onConsumeFocusRequest,
    timeframeRequest,
    onConsumeTimeframeRequest,
    onLinkToChain,
    onPickChartTrigger,
    embeddedDeskMode = false,
    selectedContractLevels = null,
    selectedQuote = null,
    workingOrders = EMPTY_ORDERS,
    tradeBladeOpen = false,
    onToggleTradeBlade,
    isAuthenticated = true,
    transportState = null,
    rateLimitedUntilMs = null,
    serverPreferences,
    onPersistPreference,
    onInitialReady,
    accountNumber = null,
    isAccountTradable = false,
    safetyMode = 'SAFE',
    isLiveMode = false,
    isFrozenQuotes = false,
    equityMarketSession = null,
    equityPositions = [],
    equityOrders = [],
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
  }) => {
    const hasInteractiveChartTrading = Boolean(
      onSubmitEquityOrder || onSubmitOrder || onCreatePriceTrigger,
    );
    const initialReadyFiredRef = useRef<boolean>(false);
    const onInitialReadyRef = useRef(onInitialReady);
    onInitialReadyRef.current = onInitialReady;
    const transportStateRef = useRef(transportState);
    transportStateRef.current = transportState;
    const activeUpper = resolveIndexQuoteSymbol(activeChainSymbol) || 'SPY';
    const isPaper = useIsPaperTheme();
    const privacyMode = usePrivacyMode();
    const initialPrefs = useMemo(loadPersistedPrefs, []);
    const [wallLayout, setWallLayout] = useState<MultiChartLayout>(() => {
      const raw = serverPreferences?.wallLayout;
      if (typeof raw === 'number' && VALID_LAYOUTS.has(raw as MultiChartLayout)) {
        return raw as MultiChartLayout;
      }
      return initialPrefs.layout;
    });
    const [deskLayout, setDeskLayout] = useState<DeskChartLayout>(() => {
      const raw = serverPreferences?.deskLayout;
      if (typeof raw === 'number' && VALID_DESK_LAYOUTS.has(raw as DeskChartLayout)) {
        return raw as DeskChartLayout;
      }
      return loadDeskLayout();
    });
    const [interval, setIntervalState] = useState<ChartInterval>(
      () => parseChartIntervalPref(serverPreferences?.chartInterval) ?? initialPrefs.interval,
    );
    const [bounds, setBounds] = useState<ChartBounds>(() => {
      const raw = serverPreferences?.chartBounds;
      return VALID_BOUNDS.has(raw as ChartBounds) ? (raw as ChartBounds) : initialPrefs.bounds;
    });
    const [syncEnabled, setSyncEnabled] = useState<boolean>(() =>
      typeof serverPreferences?.chartSyncEnabled === 'boolean'
        ? serverPreferences.chartSyncEnabled
        : initialPrefs.syncEnabled,
    );
    // Keep Charts wall slots completely isolated from embedded Desk hero slots
    const [wallSlots, setWallSlots] = useState<string[]>(
      () => parseSlotsPref(serverPreferences?.wallSlots) ?? initialPrefs.slots,
    );
    const [deskSlots, setDeskSlots] = useState<string[]>(() => {
      const base = parseSlotsPref(serverPreferences?.deskSlots) ?? loadDeskSlots() ?? initialPrefs.slots;
      if (!embeddedDeskMode) return base;
      const visibleCount = deskLayout;
      const savedActiveSym =
        typeof serverPreferences?.activeSymbol === 'string'
          ? resolveIndexQuoteSymbol(serverPreferences.activeSymbol)
          : '';
      if (savedActiveSym && base.slice(0, visibleCount).includes(savedActiveSym)) {
        return base;
      }
      if (base.slice(0, visibleCount).includes(activeUpper)) {
        return base;
      }
      return placeSymbolInSlot(base, activeUpper, 0);
    });
    const [maximizedSlotIdx, setMaximizedSlotIdx] = useState<number | null>(null);
    const [showContractChart, setShowContractChart] = useState<boolean>(() => {
      if (typeof serverPreferences?.deskShowContractChart === 'boolean') {
        return serverPreferences.deskShowContractChart;
      }
      return loadDeskShowContractChart();
    });
    const [contractSplitPct, setContractSplitPct] = useState<number>(() => {
      const raw = serverPreferences?.deskContractSplitPct;
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        return clampContractSplitPct(raw);
      }
      return loadDeskContractSplitPct();
    });
    const [isDraggingContractSplit, setIsDraggingContractSplit] = useState(false);
    const contractSplitContainerRef = useRef<HTMLDivElement | null>(null);
    const showContractChartRef = useRef(showContractChart);
    showContractChartRef.current = showContractChart;
    const contractSplitPctRef = useRef(contractSplitPct);
    contractSplitPctRef.current = contractSplitPct;
    const contractDragCleanupRef = useRef<(() => void) | null>(null);

    const layout: MultiChartLayout = embeddedDeskMode ? deskLayout : wallLayout;
    const slots = embeddedDeskMode ? deskSlots : wallSlots;

    const hydratedPrefsRef = useRef<boolean>(Boolean(serverPreferences));
    const dirtyPrefKeysRef = useRef<Set<string>>(new Set());
    const activeUpperRef = useRef<string>(activeUpper);
    activeUpperRef.current = activeUpper;
    const prevActiveUpperRef = useRef<string>(activeUpper);
    const deskLayoutRef = useRef<DeskChartLayout>(deskLayout);
    deskLayoutRef.current = deskLayout;
    const wallLayoutRef = useRef<MultiChartLayout>(wallLayout);
    wallLayoutRef.current = wallLayout;
    const deskSlotsRef = useRef(deskSlots);
    deskSlotsRef.current = deskSlots;
    const wallSlotsRef = useRef(wallSlots);
    wallSlotsRef.current = wallSlots;
    const layoutRef = useRef(layout);
    layoutRef.current = layout;
    const maximizedSlotIdxRef = useRef(maximizedSlotIdx);
    maximizedSlotIdxRef.current = maximizedSlotIdx;

    // Track which visible chart slot is currently active (white top highlight) so changing ticker
    // via Watchlist / Command Palette replaces THAT active chart slot instead of overwriting slot 0!
    const activeSlotIdxRef = useRef<number>(0);
    const currentLinkedSlotIdx = slots.slice(0, layout).indexOf(activeUpper);
    if (currentLinkedSlotIdx >= 0) {
      activeSlotIdxRef.current = currentLinkedSlotIdx;
    }

    // Hydrate MultiChart preferences once when serverPreferences arrive
    useEffect(() => {
      if (!serverPreferences) {
        hydratedPrefsRef.current = false;
        return;
      }
      if (hydratedPrefsRef.current) return;
      hydratedPrefsRef.current = true;
      const dirty = dirtyPrefKeysRef.current;

      let nextDeskLayout = deskLayoutRef.current;
      const rawDeskLayout = serverPreferences.deskLayout;
      if (
        !dirty.has('deskLayout') &&
        typeof rawDeskLayout === 'number' &&
        VALID_DESK_LAYOUTS.has(rawDeskLayout as DeskChartLayout)
      ) {
        nextDeskLayout = rawDeskLayout as DeskChartLayout;
        deskLayoutRef.current = nextDeskLayout;
        setDeskLayout(nextDeskLayout);
      }

      let nextWallLayout = wallLayoutRef.current;
      const rawWallLayout = serverPreferences.wallLayout;
      if (
        !dirty.has('wallLayout') &&
        typeof rawWallLayout === 'number' &&
        VALID_LAYOUTS.has(rawWallLayout as MultiChartLayout)
      ) {
        nextWallLayout = rawWallLayout as MultiChartLayout;
        wallLayoutRef.current = nextWallLayout;
        setWallLayout(nextWallLayout);
      }

      layoutRef.current = embeddedDeskMode ? nextDeskLayout : nextWallLayout;

      if (!dirty.has('wallSlots')) {
        const parsedWallSlots = parseSlotsPref(serverPreferences.wallSlots);
        if (parsedWallSlots) {
          wallSlotsRef.current = parsedWallSlots;
          setWallSlots(parsedWallSlots);
        }
      }

      let nextDeskSlots = deskSlotsRef.current;
      let deskSlotsChanged = false;
      if (!dirty.has('deskSlots')) {
        const parsedDeskSlots = parseSlotsPref(serverPreferences.deskSlots);
        if (parsedDeskSlots) {
          nextDeskSlots = parsedDeskSlots;
          deskSlotsRef.current = nextDeskSlots;
          deskSlotsChanged = true;
        }
      }

      if (embeddedDeskMode) {
        const visibleCount = layoutRef.current;
        const savedActiveSym =
          typeof serverPreferences.activeSymbol === 'string'
            ? resolveIndexQuoteSymbol(serverPreferences.activeSymbol)
            : '';
        const savedMatchesDesk =
          Boolean(savedActiveSym) &&
          deskSlotsRef.current.slice(0, visibleCount).includes(savedActiveSym);
        const curActive = savedMatchesDesk ? savedActiveSym : activeUpperRef.current;
        const existingVisibleIdx = deskSlotsRef.current.slice(0, visibleCount).indexOf(curActive);
        if (existingVisibleIdx >= 0) {
          activeSlotIdxRef.current = existingVisibleIdx;
        } else {
          const targetSlot = Math.max(
            0,
            Math.min(visibleCount - 1, maximizedSlotIdxRef.current ?? activeSlotIdxRef.current),
          );
          activeSlotIdxRef.current = targetSlot;
          const placed = placeSymbolInSlot(deskSlotsRef.current, curActive, targetSlot);
          if (placed !== deskSlotsRef.current) {
            nextDeskSlots = placed;
            deskSlotsRef.current = placed;
            deskSlotsChanged = true;
          }
        }
      }

      if (deskSlotsChanged) {
        setDeskSlots(nextDeskSlots);
      }

      if (!dirty.has('chartInterval')) {
        const parsedInterval = parseChartIntervalPref(serverPreferences.chartInterval);
        if (parsedInterval) {
          setIntervalState(parsedInterval);
        }
      }

      const rawBounds = serverPreferences.chartBounds;
      if (!dirty.has('chartBounds') && VALID_BOUNDS.has(rawBounds as ChartBounds)) {
        setBounds(rawBounds as ChartBounds);
      }

      const rawSync = serverPreferences.chartSyncEnabled;
      if (!dirty.has('chartSyncEnabled') && typeof rawSync === 'boolean') {
        setSyncEnabled(rawSync);
      }

      const rawShowContract = serverPreferences.deskShowContractChart;
      if (!dirty.has('deskShowContractChart') && typeof rawShowContract === 'boolean') {
        setShowContractChart(rawShowContract);
      }

      const rawContractSplit = serverPreferences.deskContractSplitPct;
      if (
        !dirty.has('deskContractSplitPct') &&
        typeof rawContractSplit === 'number' &&
        Number.isFinite(rawContractSplit) &&
        rawContractSplit > 0
      ) {
        setContractSplitPct(clampContractSplitPct(rawContractSplit));
      }
    }, [serverPreferences, embeddedDeskMode]);

    const syncEnabledRef = useRef<boolean>(syncEnabled);
    syncEnabledRef.current = syncEnabled;
    const syncPeersRef = useRef<Map<number, ChartSyncPeer>>(new Map());
    const syncingRangeRef = useRef<boolean>(false);
    const syncingCrosshairRef = useRef<boolean>(false);
    const draggingSlotRef = useRef<number | null>(null);
    const wheelLeaderRef = useRef<{ slotIndex: number; claimedAtMs: number } | null>(null);
    const lastSyncedRangeRef = useRef<{
      timeRange: Parameters<ChartSyncPeer['applyTimeRange']>[0];
      logicalRange: Parameters<ChartSyncPeer['applyTimeRange']>[1];
      sourceLastIdx: number;
    } | null>(null);

    // Imperative 120fps chart sync bus (pan + zoom + crosshair across all visible charts, 0 React re-renders)
    const syncBus = useMemo<ChartSyncBus>(
      () => ({
        isEnabled: () => syncEnabledRef.current,
        getLastSyncedRange: () => lastSyncedRangeRef.current,
        register: (slotIdx, peer) => {
          syncPeersRef.current.set(slotIdx, peer);
          // Immediately sync newly mounted tile if a synced range is already active
          if (syncEnabledRef.current && lastSyncedRangeRef.current && !syncingRangeRef.current) {
            const cached = lastSyncedRangeRef.current;
            syncingRangeRef.current = true;
            try {
              peer.applyTimeRange(cached.timeRange, cached.logicalRange, cached.sourceLastIdx);
            } finally {
              syncingRangeRef.current = false;
            }
          }
          return () => {
            if (syncPeersRef.current.get(slotIdx) === peer) {
              syncPeersRef.current.delete(slotIdx);
            }
            if (draggingSlotRef.current === slotIdx) {
              draggingSlotRef.current = null;
            }
            if (wheelLeaderRef.current?.slotIndex === slotIdx) {
              wheelLeaderRef.current = null;
            }
          };
        },
        startDragLeader: (slotIdx) => {
          draggingSlotRef.current = slotIdx;
          wheelLeaderRef.current = null;
        },
        endDragLeader: (slotIdx) => {
          if (draggingSlotRef.current === slotIdx) {
            draggingSlotRef.current = null;
            wheelLeaderRef.current = { slotIndex: slotIdx, claimedAtMs: performance.now() };
          }
        },
        claimWheelLeader: (slotIdx) => {
          if (draggingSlotRef.current !== null && draggingSlotRef.current !== slotIdx) return;
          wheelLeaderRef.current = { slotIndex: slotIdx, claimedAtMs: performance.now() };
        },
        isRangeLeader: (slotIdx) => {
          if (draggingSlotRef.current !== null) {
            return draggingSlotRef.current === slotIdx;
          }
          const leader = wheelLeaderRef.current;
          return (
            leader !== null &&
            leader.slotIndex === slotIdx &&
            performance.now() - leader.claimedAtMs <= 800
          );
        },
        clearRangeLeader: () => {
          draggingSlotRef.current = null;
          wheelLeaderRef.current = null;
          lastSyncedRangeRef.current = null;
        },
        broadcastRange: (sourceSlot, timeRange, logicalRange, sourceLastIdx) => {
          if (!syncEnabledRef.current || syncingRangeRef.current) return;
          lastSyncedRangeRef.current = { timeRange, logicalRange, sourceLastIdx };
          syncingRangeRef.current = true;
          try {
            for (const [idx, peer] of syncPeersRef.current.entries()) {
              if (idx !== sourceSlot) {
                peer.applyTimeRange(timeRange, logicalRange, sourceLastIdx);
              }
            }
          } finally {
            syncingRangeRef.current = false;
          }
        },
        broadcastCrosshair: (sourceSlot, timeSec) => {
          if (!syncEnabledRef.current || syncingCrosshairRef.current) return;
          syncingCrosshairRef.current = true;
          try {
            for (const [idx, peer] of syncPeersRef.current.entries()) {
              if (idx !== sourceSlot) {
                peer.applyCrosshair(timeSec);
              }
            }
          } finally {
            syncingCrosshairRef.current = false;
          }
        },
        fitAll: () => {
          draggingSlotRef.current = null;
          wheelLeaderRef.current = null;
          lastSyncedRangeRef.current = null;
          syncingRangeRef.current = true;
          try {
            for (const peer of syncPeersRef.current.values()) {
              peer.fitContent();
            }
          } finally {
            syncingRangeRef.current = false;
          }
        },
        clearAllCrosshairs: () => {
          syncingCrosshairRef.current = true;
          try {
            for (const peer of syncPeersRef.current.values()) {
              peer.applyCrosshair(null);
            }
          } finally {
            syncingCrosshairRef.current = false;
          }
        },
      }),
      [],
    );

    const [candlesByKey, setCandlesByKey] = useState<Record<string, SymbolCandles>>({});
    const [isFetching, setIsFetching] = useState(false);
    const [fetchError, setFetchError] = useState<string | null>(null);

    const [optionCandlesByKey, setOptionCandlesByKey] = useState<Record<string, readonly CandleBar[]>>({});
    const [isFetchingContract, setIsFetchingContract] = useState(false);
    const [contractFetchError, setContractFetchError] = useState<string | null>(null);

    const lastFetchMsRef = useRef<number>(0);
    const lastContractFetchMsRef = useRef<number>(0);
    const abortRef = useRef<AbortController | null>(null);
    const contractAbortRef = useRef<AbortController | null>(null);
    const contractPriceLinesCacheRef = useRef<{ sig: string; lines: readonly TilePriceLineSpec[] } | null>(null);
    const priceLinesCacheRef = useRef<
      Map<string, { sig: string; lines: readonly TilePriceLineSpec[] }>
    >(new Map());
    const lastFocusSeqRef = useRef<number>(-1);

    useEffect(() => {
      return () => {
        contractDragCleanupRef.current?.();
        contractDragCleanupRef.current = null;
      };
    }, []);

    useEffect(() => {
      saveDeskShowContractChart(showContractChart);
    }, [showContractChart]);

    useEffect(() => {
      saveDeskContractSplitPct(contractSplitPct);
    }, [contractSplitPct]);

    // Exit contract maximize cleanly if contract is cleared or hidden
    useEffect(() => {
      if ((!embeddedDeskMode || !showContractChart || !selectedQuote) && maximizedSlotIdx === CONTRACT_SLOT_IDX) {
        setMaximizedSlotIdx(null);
      }
    }, [embeddedDeskMode, showContractChart, selectedQuote, maximizedSlotIdx]);

    // Clear active sync leader when timeframe, bounds, layout, or embedded mode changes
    useEffect(() => {
      syncBus.clearRangeLeader();
    }, [interval, bounds, layout, embeddedDeskMode, syncBus]);

    // Persist full-screen wall prefs separately from embedded Desk layout (Desk never overwrites saved wall slots!)
    useEffect(() => {
      savePersistedPrefs({ layout: wallLayout, interval, bounds, syncEnabled, slots: wallSlots });
    }, [wallLayout, interval, bounds, syncEnabled, wallSlots]);

    useEffect(() => {
      saveDeskLayout(deskLayout);
    }, [deskLayout]);

    useEffect(() => {
      saveDeskSlots(deskSlots);
    }, [deskSlots]);

    // In embedded Desk mode, show activeChainSymbol in the grid when it changes —
    // keep existing 2-chart / 4-chart tile positions stable if the symbol is already visible,
    // and otherwise replace the currently active chart slot!
    useEffect(() => {
      if (!embeddedDeskMode) {
        prevActiveUpperRef.current = activeUpper;
        return;
      }
      if (prevActiveUpperRef.current !== activeUpper) {
        prevActiveUpperRef.current = activeUpper;
        const visibleCount = layoutRef.current;
        const existingVisibleIdx = deskSlotsRef.current.slice(0, visibleCount).indexOf(activeUpper);
        if (existingVisibleIdx >= 0) {
          activeSlotIdxRef.current = existingVisibleIdx;
          setMaximizedSlotIdx((cur) => (cur !== null && cur >= 0 ? existingVisibleIdx : cur));
          return;
        }
        const targetSlot = Math.max(
          0,
          Math.min(
            visibleCount - 1,
            maximizedSlotIdxRef.current !== null && maximizedSlotIdxRef.current >= 0
              ? maximizedSlotIdxRef.current
              : activeSlotIdxRef.current,
          ),
        );
        activeSlotIdxRef.current = targetSlot;
        const nextDesk = placeSymbolInSlot(deskSlotsRef.current, activeUpper, targetSlot);
        if (nextDesk !== deskSlotsRef.current) {
          deskSlotsRef.current = nextDesk;
          setDeskSlots(nextDesk);
          if (hydratedPrefsRef.current) {
            dirtyPrefKeysRef.current.add('deskSlots');
            onPersistPreference?.({ deskSlots: nextDesk });
          }
        }
        setMaximizedSlotIdx((cur) => (cur !== null && cur >= 0 ? targetSlot : cur));
      }
    }, [embeddedDeskMode, activeUpper, onPersistPreference]);

    const lastTimeframeSeqRef = useRef<number>(0);

    // Apply keyboard number-key timeframe switches (1..9) to the active Desk chart(s)
    useEffect(() => {
      if (!timeframeRequest || timeframeRequest.seq === lastTimeframeSeqRef.current) return;
      lastTimeframeSeqRef.current = timeframeRequest.seq;
      const nextInterval = TIMEFRAME_SPEC_BY_ID[timeframeRequest.timeframeId].interval;
      dirtyPrefKeysRef.current.add('chartInterval');
      setIntervalState(nextInterval);
      onPersistPreference?.({ chartInterval: nextInterval });
      onConsumeTimeframeRequest?.();
    }, [timeframeRequest, onPersistPreference, onConsumeTimeframeRequest]);

    // Handle external focus requests cleanly outside state updater (never triggers duplicate chain loads!)
    useEffect(() => {
      if (!focusSymbolRequest || focusSymbolRequest.seq === lastFocusSeqRef.current) return;
      lastFocusSeqRef.current = focusSymbolRequest.seq;
      const target = resolveIndexQuoteSymbol(focusSymbolRequest.symbol);
      onConsumeFocusRequest?.();
      if (!target) return;

      const visibleCount = layoutRef.current;
      const curMaximized = maximizedSlotIdxRef.current;

      if (embeddedDeskMode) {
        const existingDeskIdx = deskSlotsRef.current.slice(0, visibleCount).indexOf(target);
        if (existingDeskIdx >= 0) {
          activeSlotIdxRef.current = existingDeskIdx;
          if (curMaximized !== null && curMaximized >= 0 && curMaximized !== existingDeskIdx) {
            setMaximizedSlotIdx(existingDeskIdx);
          }
          return;
        }
        const targetSlot = Math.max(
          0,
          Math.min(
            visibleCount - 1,
            curMaximized !== null && curMaximized >= 0 ? curMaximized : activeSlotIdxRef.current,
          ),
        );
        activeSlotIdxRef.current = targetSlot;
        const nextDesk = placeSymbolInSlot(deskSlotsRef.current, target, targetSlot);
        if (nextDesk !== deskSlotsRef.current) {
          dirtyPrefKeysRef.current.add('deskSlots');
          deskSlotsRef.current = nextDesk;
          setDeskSlots(nextDesk);
          onPersistPreference?.({ deskSlots: nextDesk });
        }
        setMaximizedSlotIdx((cur) => (cur !== null && cur >= 0 ? targetSlot : cur));
        return;
      }

      const existingVisibleIdx = wallSlotsRef.current.slice(0, visibleCount).indexOf(target);
      if (existingVisibleIdx >= 0) {
        activeSlotIdxRef.current = existingVisibleIdx;
        if (curMaximized !== null && curMaximized !== existingVisibleIdx) {
          setMaximizedSlotIdx(existingVisibleIdx);
        }
        return;
      }
      const targetSlot = Math.max(
        0,
        Math.min(visibleCount - 1, curMaximized ?? activeSlotIdxRef.current),
      );
      activeSlotIdxRef.current = targetSlot;
      const nextWall = placeSymbolInSlot(wallSlotsRef.current, target, targetSlot);
      if (nextWall !== wallSlotsRef.current) {
        dirtyPrefKeysRef.current.add('wallSlots');
        wallSlotsRef.current = nextWall;
        setWallSlots(nextWall);
        onPersistPreference?.({ wallSlots: nextWall });
      }
      if (curMaximized !== null) {
        setMaximizedSlotIdx(targetSlot);
      }
    }, [focusSymbolRequest, embeddedDeskMode, onConsumeFocusRequest, onPersistPreference]);

    const visibleSlotIndices = useMemo(() => {
      if (maximizedSlotIdx !== null && maximizedSlotIdx >= 0 && maximizedSlotIdx < slots.length) {
        return [maximizedSlotIdx];
      }
      const indices: number[] = [];
      for (let i = 0; i < layout; i++) {
        indices.push(i);
      }
      return indices;
    }, [layout, maximizedSlotIdx, slots.length]);

    const visibleSymbolsKey = useMemo(() => {
      const unique = Array.from(
        new Set(visibleSlotIndices.map((idx) => resolveIndexQuoteSymbol(slots[idx] ?? 'SPY') || 'SPY')),
      ).sort();
      return unique.join(',');
    }, [visibleSlotIndices, slots]);

    const allVisibleAreIndexes = useMemo(() => {
      if (visibleSlotIndices.length === 0) return false;
      return visibleSlotIndices.every((idx) =>
        CASH_INDEX_SYMBOLS.has(resolveIndexQuoteSymbol(slots[idx] ?? '')),
      );
    }, [visibleSlotIndices, slots]);

    const marketPulseBySymbol = useMemo(() => {
      const map = new Map<string, number>();
      for (const item of marketPulse ?? []) {
        const sym = resolveIndexQuoteSymbol(item.symbol);
        if (sym && item.priceSubCents > 0) {
          map.set(sym, item.priceSubCents);
        }
      }
      return map;
    }, [marketPulse]);

    const fetchCandles = useCallback(async () => {
      if (!isAuthenticated) return;
      const syms = visibleSymbolsKey.split(',').filter(Boolean);
      if (syms.length === 0) return;

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      setIsFetching(true);
      setFetchError(null);
      let receivedBars = false;
      try {
        const res = await cockpitApi.getChartCandles(syms, interval, bounds, controller.signal);
        if (controller.signal.aborted) return;
        lastFetchMsRef.current = Date.now();
        if (res && res.charts) {
          receivedBars = Object.values(res.charts).some((data) => data.bars.length > 0);
          setCandlesByKey((prev) => {
            const next: Record<string, SymbolCandles> = { ...prev };
            for (const [sym, data] of Object.entries(res.charts)) {
              const canonSym = resolveIndexQuoteSymbol(sym);
              const key = `${canonSym}:${interval}:${bounds}`;
              // Preserve previously hydrated non-empty bars if a transient poll returns empty bars
              if (data.bars.length === 0 && (prev[key]?.bars.length ?? 0) > 0) {
                continue;
              }
              // Touch LRU insertion order
              delete next[key];
              next[key] = data;
            }
            const keys = Object.keys(next);
            if (keys.length > CANDLES_CACHE_MAX_ENTRIES) {
              const excess = keys.length - CANDLES_CACHE_MAX_ENTRIES;
              for (let i = 0; i < excess; i++) {
                delete next[keys[i]!];
              }
            }
            return next;
          });
        }
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setFetchError(err instanceof Error ? err.message : 'Candle fetch failed');
      } finally {
        if (!controller.signal.aborted) {
          setIsFetching(false);
          if (!initialReadyFiredRef.current && (receivedBars || transportStateRef.current === 'READY')) {
            initialReadyFiredRef.current = true;
            onInitialReadyRef.current?.();
          }
        }
      }
    }, [isAuthenticated, visibleSymbolsKey, interval, bounds]);

    // Timeframe-adaptive batched candle polling (5s sub-minute, 10s 1m, 20s 5m/15m, 60s 1h/1d),
    // paused while document is hidden or unauthenticated
    useEffect(() => {
      if (!isAuthenticated) {
        setIsFetching(false);
        return;
      }
      const refreshMs = getCandleRefreshMs(interval);
      void fetchCandles();

      const timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return;
        }
        void fetchCandles();
      }, refreshMs);

      const handleVisibility = () => {
        if (
          document.visibilityState === 'visible' &&
          Date.now() - lastFetchMsRef.current >= Math.max(2_000, refreshMs - 3_000)
        ) {
          void fetchCandles();
        }
      };
      document.addEventListener('visibilitychange', handleVisibility);

      return () => {
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', handleVisibility);
        abortRef.current?.abort();
      };
    }, [fetchCandles, interval]);

    const selectedOptionId = selectedQuote?.optionId ?? null;
    const isContractPaneActive = Boolean(
      embeddedDeskMode && showContractChart && selectedOptionId && (maximizedSlotIdx === null || maximizedSlotIdx === CONTRACT_SLOT_IDX),
    );

    const fetchContractCandles = useCallback(async () => {
      if (!isAuthenticated || !embeddedDeskMode || !showContractChart || !selectedOptionId) {
        return;
      }
      contractAbortRef.current?.abort();
      const controller = new AbortController();
      contractAbortRef.current = controller;

      setIsFetchingContract(true);
      setContractFetchError(null);
      try {
        const res = await cockpitApi.getOptionCandles(
          selectedOptionId,
          interval,
          bounds,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        lastContractFetchMsRef.current = Date.now();
        const key = `${selectedOptionId}:${interval}:${bounds}`;
        setOptionCandlesByKey((prev) => {
          if (res.bars.length === 0 && (prev[key]?.length ?? 0) > 0) {
            return prev;
          }
          const next: Record<string, readonly CandleBar[]> = { ...prev };
          delete next[key];
          next[key] = res.bars;
          const keys = Object.keys(next);
          if (keys.length > CANDLES_CACHE_MAX_ENTRIES) {
            const excess = keys.length - CANDLES_CACHE_MAX_ENTRIES;
            for (let i = 0; i < excess; i++) {
              delete next[keys[i]!];
            }
          }
          return next;
        });
      } catch (err) {
        if (controller.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) {
          return;
        }
        setContractFetchError(err instanceof Error ? err.message : 'Option candle fetch failed');
      } finally {
        if (!controller.signal.aborted) {
          setIsFetchingContract(false);
        }
      }
    }, [isAuthenticated, embeddedDeskMode, showContractChart, selectedOptionId, interval, bounds]);

    useEffect(() => {
      if (!isAuthenticated || !isContractPaneActive) {
        setIsFetchingContract(false);
        setContractFetchError(null);
        contractAbortRef.current?.abort();
        return;
      }
      const refreshMs = getCandleRefreshMs(interval);
      void fetchContractCandles();

      const timer = window.setInterval(() => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          return;
        }
        void fetchContractCandles();
      }, refreshMs);

      const handleVisibility = () => {
        if (
          document.visibilityState === 'visible' &&
          Date.now() - lastContractFetchMsRef.current >= Math.max(2_000, refreshMs - 3_000)
        ) {
          void fetchContractCandles();
        }
      };
      document.addEventListener('visibilitychange', handleVisibility);

      return () => {
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', handleVisibility);
        contractAbortRef.current?.abort();
      };
    }, [isAuthenticated, isContractPaneActive, fetchContractCandles, interval]);

    // Track latest candle/error state in refs so transport READY & rate-limit recovery re-fetches immediately
    const candlesByKeyRef = useRef(candlesByKey);
    candlesByKeyRef.current = candlesByKey;
    const fetchErrorRef = useRef(fetchError);
    fetchErrorRef.current = fetchError;
    const optionCandlesByKeyRef = useRef(optionCandlesByKey);
    optionCandlesByKeyRef.current = optionCandlesByKey;
    const contractFetchErrorRef = useRef(contractFetchError);
    contractFetchErrorRef.current = contractFetchError;
    const prevTransportStateRef = useRef<TransportState | null | undefined>(transportState);
    const prevRateLimitedUntilMsRef = useRef<number>(0);
    const rateLimitRetryTimerRef = useRef<number | null>(null);

    const hasMissingOrErroredVisibleCandles = useCallback(() => {
      if (fetchErrorRef.current !== null) return true;
      const syms = visibleSymbolsKey.split(',').filter(Boolean);
      return syms.some((sym) => {
        const key = `${sym}:${interval}:${bounds}`;
        return (candlesByKeyRef.current[key]?.bars.length ?? 0) === 0;
      });
    }, [visibleSymbolsKey, interval, bounds]);

    const hasMissingOrErroredContractCandles = useCallback(() => {
      if (!isContractPaneActive || !selectedOptionId) return false;
      if (contractFetchErrorRef.current !== null) return true;
      const key = `${selectedOptionId}:${interval}:${bounds}`;
      return (optionCandlesByKeyRef.current[key]?.length ?? 0) === 0;
    }, [isContractPaneActive, selectedOptionId, interval, bounds]);

    // Immediately re-fetch empty/errored charts when MCP transport transitions to READY on cold boot / reconnect
    useEffect(() => {
      const prev = prevTransportStateRef.current;
      prevTransportStateRef.current = transportState;
      if (!isAuthenticated || transportState !== 'READY' || prev === 'READY') return;
      if (hasMissingOrErroredVisibleCandles()) {
        void fetchCandles();
      }
      if (hasMissingOrErroredContractCandles()) {
        void fetchContractCandles();
      }
    }, [
      isAuthenticated,
      transportState,
      hasMissingOrErroredVisibleCandles,
      hasMissingOrErroredContractCandles,
      fetchCandles,
      fetchContractCandles,
    ]);

    // Immediately re-fetch empty/errored charts once rateLimitedUntilMs cooldown elapses (or clears to null/0)
    useEffect(() => {
      if (rateLimitRetryTimerRef.current !== null) {
        window.clearTimeout(rateLimitRetryTimerRef.current);
        rateLimitRetryTimerRef.current = null;
      }
      const untilMs = rateLimitedUntilMs ?? 0;
      const prevUntil = prevRateLimitedUntilMsRef.current;
      prevRateLimitedUntilMsRef.current = untilMs;
      if (!isAuthenticated) return;
      const triggerIfNeeded = () => {
        if (hasMissingOrErroredVisibleCandles()) {
          void fetchCandles();
        }
        if (hasMissingOrErroredContractCandles()) {
          void fetchContractCandles();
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
      rateLimitRetryTimerRef.current = window.setTimeout(() => {
        rateLimitRetryTimerRef.current = null;
        triggerIfNeeded();
      }, decision.delayMs);
      return () => {
        if (rateLimitRetryTimerRef.current !== null) {
          window.clearTimeout(rateLimitRetryTimerRef.current);
          rateLimitRetryTimerRef.current = null;
        }
      };
    }, [
      isAuthenticated,
      rateLimitedUntilMs,
      hasMissingOrErroredVisibleCandles,
      hasMissingOrErroredContractCandles,
      fetchCandles,
      fetchContractCandles,
    ]);

    // Build live price lines for the selected option contract chart (skipped when ChartOrderOverlay renders interactive pills)
    const contractOverlay = useMemo(() => {
      if (!selectedQuote || hasInteractiveChartTrading) {
        return { sig: '', lines: EMPTY_PRICE_LINES };
      }
      const oid = selectedQuote.optionId;
      const lines: TilePriceLineSpec[] = [];

      const heldPos = optionPositions.find((p) => p.optionId === oid && p.quantity > 0);
      if (heldPos && heldPos.averageCostPerShareSubCents > 0) {
        const avgPx = heldPos.averageCostPerShareSubCents / SUBCENTS_PER_DOLLAR;
        lines.push({
          price: avgPx,
          title: `${heldPos.positionType === 'short' ? 'SHORT' : 'LONG'} ${
            privacyMode ? PRIVACY_MASK_QTY : heldPos.quantity
          }× AVG $${formatSubCentsPlain(
            heldPos.averageCostPerShareSubCents,
          )}`,
          color: heldPos.positionType === 'short' ? '#D1594D' : '#26A69A',
          lineStyle: 'dashed',
          lineWidth: 2,
        });
      }

      for (const tr of priceTriggers) {
        if (tr.optionId !== oid || tr.priceBasis !== 'OPTION_MARK') continue;
        if (tr.status !== 'ARMED' && tr.status !== 'TRIGGERED') continue;
        const targetPx = tr.targetUnderlyingSubCents / SUBCENTS_PER_DOLLAR;
        if (!Number.isFinite(targetPx) || targetPx <= 0) continue;
        const isTrail = tr.trailOffsetSubCents != null || tr.trailPercentBps != null;
        const isEntry = tr.triggerRole === 'ENTRY_BUY' || tr.triggerRole === 'ENTRY_SELL';
        const isShortExit = !isEntry && (tr.positionType === 'short' || heldPos?.positionType === 'short');
        const isTakeProfit = isShortExit ? tr.condition === 'LTE' : tr.condition === 'GTE';
        const tag = isTrail ? 'TRL' : isEntry ? 'STP' : isTakeProfit ? 'TP' : 'SL';
        const lineColor =
          isTrail || isEntry ? '#D4A14B' : isTakeProfit ? '#26A69A' : '#D1594D';
        lines.push({
          price: targetPx,
          title: `${tag} ${tr.condition === 'GTE' ? '≥' : '≤'} $${targetPx.toFixed(2)}`,
          color: lineColor,
          lineStyle: 'dashed',
          lineWidth: 1,
        });
      }

      for (const ord of workingOrders) {
        if (!WORKING_ORDER_STATE_SET.has(ord.state.toLowerCase()) || ord.remainingQuantity <= 0) {
          continue;
        }
        if (ord.legs.length !== 1 || ord.legs[0]?.optionId !== oid) continue;
        if (ord.limitPriceSubCents <= 0) continue;
        const limPx = ord.limitPriceSubCents / SUBCENTS_PER_DOLLAR;
        const isBuyOrd = ord.legs[0].side === 'buy';
        lines.push({
          price: limPx,
          title: `${isBuyOrd ? 'BUY' : 'SELL'} ${
            privacyMode ? PRIVACY_MASK_QTY : ord.remainingQuantity
          }× @ $${limPx.toFixed(2)}`,
          color: isBuyOrd ? '#26A69A' : '#D1594D',
          lineStyle: 'dotted',
          lineWidth: 1,
        });
      }

      const sig = lines
        .map((l) => `${l.price.toFixed(4)}|${l.title}|${l.color}|${l.lineStyle}|${l.lineWidth ?? 1}`)
        .join(';');
      const cached = contractPriceLinesCacheRef.current;
      if (cached && cached.sig === sig) {
        return cached;
      }
      const next = { sig, lines: lines.length > 0 ? lines : EMPTY_PRICE_LINES };
      contractPriceLinesCacheRef.current = next;
      return next;
    }, [selectedQuote, optionPositions, priceTriggers, workingOrders, privacyMode]);

    const handleToggleContractChart = useCallback(() => {
      const next = !showContractChartRef.current;
      showContractChartRef.current = next;
      setShowContractChart(next);
      dirtyPrefKeysRef.current.add('deskShowContractChart');
      onPersistPreference?.({ deskShowContractChart: next });
      if (!next && maximizedSlotIdxRef.current === CONTRACT_SLOT_IDX) {
        setMaximizedSlotIdx(null);
      }
    }, [onPersistPreference]);

    const handleStartContractSplitDrag = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const container = contractSplitContainerRef.current;
        if (!container) return;
        const rect = container.getBoundingClientRect();
        const usableWidth = Math.max(1, rect.width - 6);
        const startX = e.clientX;
        const startPct = contractSplitPctRef.current;
        let latestPct = startPct;

        contractDragCleanupRef.current?.();
        setIsDraggingContractSplit(true);
        document.body.style.cursor = 'col-resize';

        let rafId: number | null = null;
        let pendingPct: number | null = null;
        const flushPendingPct = () => {
          rafId = null;
          if (pendingPct !== null) {
            setContractSplitPct(pendingPct);
            pendingPct = null;
          }
        };

        const onMove = (ev: PointerEvent) => {
          const deltaPct = ((ev.clientX - startX) / usableWidth) * 100;
          latestPct = clampContractSplitPct(startPct + deltaPct);
          pendingPct = latestPct;
          if (rafId === null) {
            rafId = window.requestAnimationFrame(flushPendingPct);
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
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onUp);
          window.removeEventListener('blur', onBlur);
          document.body.style.cursor = '';
          setIsDraggingContractSplit(false);
          contractDragCleanupRef.current = null;
          if (commit) {
            if (pendingPct !== null) {
              setContractSplitPct(pendingPct);
              pendingPct = null;
            }
            dirtyPrefKeysRef.current.add('deskContractSplitPct');
            onPersistPreference?.({ deskContractSplitPct: latestPct });
          } else {
            pendingPct = null;
          }
        };

        const onUp = () => cleanup(true);
        const onBlur = () => cleanup(false);
        contractDragCleanupRef.current = () => cleanup(false);

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
        window.addEventListener('blur', onBlur);
      },
      [onPersistPreference],
    );

    const handleResetContractSplit = useCallback(() => {
      dirtyPrefKeysRef.current.add('deskContractSplitPct');
      setContractSplitPct(DEFAULT_CONTRACT_SPLIT_PCT);
      onPersistPreference?.({ deskContractSplitPct: DEFAULT_CONTRACT_SPLIT_PCT });
    }, [onPersistPreference]);

    const handleContractSplitKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          e.stopPropagation();
          const next = clampContractSplitPct(
            contractSplitPctRef.current + (e.key === 'ArrowLeft' ? -2 : 2),
          );
          dirtyPrefKeysRef.current.add('deskContractSplitPct');
          setContractSplitPct(next);
          onPersistPreference?.({ deskContractSplitPct: next });
        } else if (e.key === 'Home') {
          e.preventDefault();
          e.stopPropagation();
          handleResetContractSplit();
        }
      },
      [handleResetContractSplit, onPersistPreference],
    );

    // Pre-index tradable positions, active triggers, and LIVE Selected Contract Strike + Breakeven projection
    const { tradableSymbols, overlaysBySymbol } = useMemo(() => {
      const tradable = new Set<string>();
      const positionsBySym = new Map<string, OptionPosition[]>();
      const posByOptionId = new Map<string, OptionPosition>();

      for (const pos of optionPositions) {
        const sym = resolveIndexQuoteSymbol(pos.symbol);
        posByOptionId.set(pos.optionId, pos);
        if (pos.tradable && pos.quantity > 0) {
          tradable.add(sym);
        }
        const arr = positionsBySym.get(sym) ?? [];
        arr.push(pos);
        positionsBySym.set(sym, arr);
      }

      const triggersBySym = new Map<string, PriceTrigger[]>();
      for (const tr of priceTriggers) {
        if (tr.status !== 'ARMED' && tr.status !== 'TRIGGERED') continue;
        // Option-mark triggers belong on the contract chart, never the underlying equity chart
        if (tr.priceBasis === 'OPTION_MARK') continue;
        const sym = resolveIndexQuoteSymbol(tr.underlyingSymbol);
        const arr = triggersBySym.get(sym) ?? [];
        arr.push(tr);
        triggersBySym.set(sym, arr);
      }

      const overlays = new Map<string, { sig: string; lines: readonly TilePriceLineSpec[] }>();
      const allSyms = new Set<string>([
        ...positionsBySym.keys(),
        ...triggersBySym.keys(),
      ]);
      if (selectedContractLevels) {
        allSyms.add(activeUpper);
      }

      for (const sym of allSyms) {
        const lines: TilePriceLineSpec[] = [];

        // Armed underlying triggers on this symbol (skipped when ChartOrderOverlay renders interactive pills)
        if (!hasInteractiveChartTrading) {
          for (const tr of triggersBySym.get(sym) ?? []) {
          if (tr.priceBasis === 'OPTION_MARK') continue;
          const price = tr.targetUnderlyingSubCents / SUBCENTS_PER_DOLLAR;
          if (!Number.isFinite(price) || price <= 0) continue;
          const isTrail = tr.trailOffsetSubCents != null || tr.trailPercentBps != null;
          const isEntryBuy = tr.triggerRole === 'ENTRY_BUY';
          const isEntrySell = tr.triggerRole === 'ENTRY_SELL';
          const isEntry = isEntryBuy || isEntrySell;
          const matchedPos = posByOptionId.get(tr.optionId);
          const bullish = matchedPos
            ? (matchedPos.positionType === 'long' && matchedPos.optionType === 'call') ||
              (matchedPos.positionType === 'short' && matchedPos.optionType === 'put')
            : true;
          const isTp = !isEntry && (bullish ? tr.condition === 'GTE' : tr.condition === 'LTE');
          const op = tr.condition === 'GTE' ? '≥' : '≤';
          const tag = isTrail
            ? 'TRL'
            : isEntryBuy
              ? 'ENTRY BUY'
              : isEntrySell
                ? 'ENTRY SELL'
                : isTp
                  ? 'TP'
                  : 'SL';
          const color =
            isTrail || isEntry
              ? isPaper
                ? '#A88132'
                : '#D4A14B'
              : isTp
                ? isPaper
                  ? '#1E8A7E'
                  : '#26A69A'
                : isPaper
                  ? '#C44E43'
                  : '#D1594D';
          lines.push({
            price,
            title: `⚡ ${tag} ${op} $${price.toFixed(2)}`,
            color,
            lineStyle: 'dashed',
            lineWidth: 1,
          });
          }
        }

        // Open option position breakeven / strike references
        for (const pos of positionsBySym.get(sym) ?? []) {
          const strike = pos.strikeSubCents / SUBCENTS_PER_DOLLAR;
          const avg = pos.averageCostPerShareSubCents / SUBCENTS_PER_DOLLAR;
          const be =
            pos.optionType === 'call' ? strike + avg : Math.max(0.01, strike - avg);
          const cp = pos.optionType === 'call' ? 'C' : 'P';
          const sideLabel = pos.positionType === 'short' ? 'SHORT' : 'LONG';
          lines.push({
            price: be,
            title: `${sideLabel} ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}× ${formatStrikeCompact(pos.strikeSubCents)}${cp} · BE $${be.toFixed(2)}`,
            color:
              pos.positionType === 'short'
                ? isPaper
                  ? '#B8623A'
                  : '#C97B55'
                : isPaper
                  ? '#1E8A7E'
                  : '#26A69A',
            lineStyle: 'dotted',
            lineWidth: 1,
          });
        }

        // LIVE Selected Option Contract Strike & Breakeven Projection on activeChainSymbol tile
        if (sym === activeUpper && selectedContractLevels) {
          const { label, strikePrice, breakevenPrice, isCall } = selectedContractLevels;
          if (Number.isFinite(strikePrice) && strikePrice > 0) {
            lines.push({
              price: strikePrice,
              title: `${label} STRIKE`,
              color: isPaper ? 'rgba(24,26,30,0.55)' : 'rgba(232,234,238,0.62)',
              lineStyle: 'dotted',
              lineWidth: 1,
            });
          }
          if (
            breakevenPrice != null &&
            Number.isFinite(breakevenPrice) &&
            breakevenPrice > 0
          ) {
            lines.push({
              price: breakevenPrice,
              title: `BE $${breakevenPrice.toFixed(2)}`,
              color: isCall
                ? isPaper
                  ? '#1E8A7E'
                  : '#26A69A'
                : isPaper
                  ? '#C44E43'
                  : '#D1594D',
              lineStyle: 'dashed',
              lineWidth: 1,
            });
          }
        }

        const sig = lines
          .map((l) => `${l.price.toFixed(4)}|${l.title}|${l.color}|${l.lineStyle}|${l.lineWidth ?? 1}`)
          .join(';;');

        const cached = priceLinesCacheRef.current.get(sym);
        if (cached && cached.sig === sig) {
          overlays.set(sym, cached);
        } else {
          const entry = { sig, lines };
          priceLinesCacheRef.current.set(sym, entry);
          overlays.set(sym, entry);
        }
      }

      // Prune stale symbols from cache to prevent unbounded growth across long sessions
      for (const key of priceLinesCacheRef.current.keys()) {
        if (!allSyms.has(key)) {
          priceLinesCacheRef.current.delete(key);
        }
      }

      return { tradableSymbols: tradable, overlaysBySymbol: overlays };
    }, [
      optionPositions,
      priceTriggers,
      activeUpper,
      selectedContractLevels,
      isPaper,
      privacyMode,
      hasInteractiveChartTrading,
    ]);

    // Memoized interactive chart trading contexts for visible underlying tiles & side-by-side contract chart
    const tradeContextBySymbol = useMemo(() => {
      if (!hasInteractiveChartTrading) return new Map<string, ChartTradeContext>();
      const map = new Map<string, ChartTradeContext>();
      const eqBySym = new Map<string, EquityPosition>();
      for (const ep of equityPositions) {
        eqBySym.set(resolveIndexQuoteSymbol(ep.symbol), ep);
      }
      const optBySym = new Map<string, OptionPosition>();
      // Prefer the currently selected option contract if it is an open tradable position.
      if (selectedQuote?.optionId) {
        const selectedPos = optionPositions.find(
          (op) => op.optionId === selectedQuote.optionId && op.tradable && op.quantity > 0,
        );
        if (selectedPos) {
          optBySym.set(resolveIndexQuoteSymbol(selectedPos.symbol), selectedPos);
        }
      }
      for (const op of optionPositions) {
        const canon = resolveIndexQuoteSymbol(op.symbol);
        if (!optBySym.has(canon) && op.tradable && op.quantity > 0) {
          optBySym.set(canon, op);
        }
      }
      const visibleSyms = new Set<string>();
      for (const slotIdx of visibleSlotIndices) {
        const sym = resolveIndexQuoteSymbol(slots[slotIdx] ?? 'SPY') || 'SPY';
        visibleSyms.add(sym);
      }
      for (const sym of visibleSyms) {
        map.set(sym, {
          chartKind: 'underlying',
          symbol: sym,
          accountNumber,
          isAccountTradable,
          safetyMode,
          isLiveMode,
          isFrozenQuotes,
          equityMarketSession,
          equityPosition: eqBySym.get(sym) ?? null,
          optionPosition: optBySym.get(sym) ?? null,
          allOptionPositions: optionPositions,
          workingEquityOrders: equityOrders,
          priceTriggers,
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
        });
      }
      return map;
    }, [
      hasInteractiveChartTrading,
      visibleSlotIndices,
      slots,
      accountNumber,
      isAccountTradable,
      safetyMode,
      isLiveMode,
      isFrozenQuotes,
      equityMarketSession,
      equityPositions,
      optionPositions,
      selectedQuote?.optionId,
      equityOrders,
      priceTriggers,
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

    const contractTradeContext = useMemo<ChartTradeContext | null>(() => {
      if (!hasInteractiveChartTrading || !selectedQuote) return null;
      const matchedOptPos =
        optionPositions.find((p) => p.optionId === selectedQuote.optionId && p.quantity > 0) ??
        null;
      return {
        chartKind: 'option_contract',
        symbol: selectedQuote.symbol,
        optionId: selectedQuote.optionId,
        accountNumber,
        isAccountTradable,
        safetyMode,
        isLiveMode,
        isFrozenQuotes,
        preferredTarget: 'option',
        optionPosition: matchedOptPos,
        allOptionPositions: optionPositions,
        optionQuote: selectedQuote,
        workingOptionOrders: workingOrders,
        priceTriggers,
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
    }, [
      hasInteractiveChartTrading,
      selectedQuote,
      optionPositions,
      accountNumber,
      isAccountTradable,
      safetyMode,
      isLiveMode,
      isFrozenQuotes,
      workingOrders,
      priceTriggers,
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

    const optionPositionsRef = useRef(optionPositions);
    optionPositionsRef.current = optionPositions;

    // Normalize index aliases (e.g. SPXW position on SPX chart) when forwarding chart trigger picks
    const handlePickChartTrigger = useCallback(
      (symbol: string, targetSubCents: number) => {
        const canon = resolveIndexQuoteSymbol(symbol);
        const positions = optionPositionsRef.current;
        const hasExact = positions.some(
          (p) => p.symbol.toUpperCase() === canon && p.tradable && p.quantity > 0,
        );
        if (hasExact) {
          onPickChartTrigger(canon, targetSubCents);
          return;
        }
        const aliasMatch = positions.find(
          (p) => resolveIndexQuoteSymbol(p.symbol) === canon && p.tradable && p.quantity > 0,
        );
        onPickChartTrigger(aliasMatch ? aliasMatch.symbol.toUpperCase() : canon, targetSubCents);
      },
      [onPickChartTrigger],
    );

    const handleChangeSymbol = useCallback(
      (slotIndex: number, nextSymbol: string) => {
        const upper = resolveIndexQuoteSymbol(nextSymbol);
        if (!upper) return;
        if (embeddedDeskMode) {
          activeSlotIdxRef.current = slotIndex;
          const nextDesk = placeSymbolInSlot(deskSlotsRef.current, upper, slotIndex);
          if (nextDesk !== deskSlotsRef.current) {
            dirtyPrefKeysRef.current.add('deskSlots');
            setDeskSlots(nextDesk);
            onPersistPreference?.({ deskSlots: nextDesk });
          }
          onLinkToChain(upper, false);
          return;
        }
        const prevWall = wallSlotsRef.current;
        if (prevWall[slotIndex] !== upper) {
          const nextWall = [...prevWall];
          nextWall[slotIndex] = upper;
          dirtyPrefKeysRef.current.add('wallSlots');
          setWallSlots(nextWall);
          onPersistPreference?.({ wallSlots: nextWall });
        }
      },
      [embeddedDeskMode, onLinkToChain, onPersistPreference],
    );

    const handleToggleMaximize = useCallback((slotIndex: number) => {
      setMaximizedSlotIdx((cur) => (cur === slotIndex ? null : slotIndex));
    }, []);

    const handlePopulateHeld = useCallback(() => {
      const uniqueHeld: string[] = [];
      const seen = new Set<string>();
      for (const pos of optionPositions) {
        const sym = resolveIndexQuoteSymbol(pos.symbol);
        if (sym && !seen.has(sym)) {
          seen.add(sym);
          uniqueHeld.push(sym);
        }
      }
      const padded = [...uniqueHeld];
      for (const def of DEFAULT_SLOTS) {
        if (padded.length >= 6) break;
        if (!seen.has(def)) {
          seen.add(def);
          padded.push(def);
        }
      }
      const nextWall = padded.slice(0, 6);
      setMaximizedSlotIdx(null);
      dirtyPrefKeysRef.current.add('wallSlots');
      setWallSlots(nextWall);
      onPersistPreference?.({ wallSlots: nextWall });
    }, [optionPositions, onPersistPreference]);

    const effectiveLayout: MultiChartLayout = maximizedSlotIdx !== null ? 1 : layout;
    const gridClass =
      effectiveLayout === 1
        ? 'grid-cols-1 grid-rows-1'
        : effectiveLayout === 2
          ? 'grid-cols-2 grid-rows-1'
          : effectiveLayout === 4
            ? 'grid-cols-2 grid-rows-2'
            : 'grid-cols-3 grid-rows-2';

    const showSideBySideContract = Boolean(
      embeddedDeskMode && showContractChart && selectedQuote && maximizedSlotIdx === null,
    );
    const showMaximizedContract = Boolean(
      embeddedDeskMode && showContractChart && selectedQuote && maximizedSlotIdx === CONTRACT_SLOT_IDX,
    );
    const showSyncControl = !embeddedDeskMode || effectiveLayout > 1 || showSideBySideContract;

    const contractDisplayLabel = selectedQuote
      ? `${selectedQuote.symbol} ${formatStrikeCompact(selectedQuote.strikeSubCents)}${
          selectedQuote.optionType === 'call' ? 'C' : 'P'
        }`
      : '';
    const contractDisplayBadge = selectedQuote
      ? `${formatExpNumeric(selectedQuote.expirationDate)} · ${formatDteBadge(
          computeDte(selectedQuote.expirationDate, Date.now()),
        )}`
      : '';
    const contractCacheKey = selectedQuote
      ? `${selectedQuote.optionId}:${interval}:${bounds}`
      : '';
    const contractBars = contractCacheKey
      ? (optionCandlesByKey[contractCacheKey] ?? EMPTY_BARS)
      : EMPTY_BARS;

    return (
      <section
        aria-label={embeddedDeskMode ? 'Hero Live Chart' : 'Multi-Chart Live Wall'}
        className={`@container relative h-full w-full min-h-0 flex flex-col overflow-hidden transition-colors ${
          embeddedDeskMode
            ? isPaper
              ? 'bg-[#EAE6DC]'
              : 'bg-[#111215]'
            : isPaper
              ? 'bg-[#EAE6DC] border border-[#181A1E]/[0.10] rounded-[4px]'
              : 'bg-[#111215] border border-white/[0.075] rounded-[4px]'
        }`}
      >
        {/* Top Shimmer Loading Rail */}
        {isFetching && (
          <div
            aria-hidden="true"
            className={`pointer-events-none absolute top-0 inset-x-0 h-[2px] z-20 overflow-hidden ${
              isPaper ? 'bg-[#181A1E]/[0.08]' : 'bg-white/[0.06]'
            }`}
          >
            <div
              className={`h-full w-full bg-gradient-to-r from-transparent ${
                isPaper ? 'via-[#181A1E]/45' : 'via-[#E8EAEE]/55'
              } to-transparent animate-pulse`}
            />
          </div>
        )}

        {/* OpenMarket Editorial Flat Toolbar: 32px in Desk Mode, 36px in Full Charts Wall */}
        <div
          className={`shrink-0 ${
            embeddedDeskMode ? 'h-[32px] px-2.5' : 'h-[36px] px-2.5'
          } border-b flex items-center justify-between gap-2 select-none ${
            isPaper
              ? 'border-[#181A1E]/[0.10] bg-[#EFECE4]'
              : 'border-white/[0.075] bg-[#181A1E]'
          }`}
        >
          {/* Left + Middle Scrollable Strip: Layout + Timeframe + Bounds + Sync/Fit/Held (never clips pinned right actions!) */}
          <div className="relative min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto no-scrollbar pr-3">
            <div
              role="group"
              aria-label="Chart grid layout"
              className={`flex items-center border rounded-[4px] p-0.5 text-data font-mono-num shrink-0 ${
                isPaper
                  ? 'bg-[#E5E1D6] border-[#181A1E]/[0.10]'
                  : 'bg-[#141517] border-white/[0.075]'
              }`}
            >
              {(embeddedDeskMode ? DESK_LAYOUT_OPTIONS : WALL_LAYOUT_OPTIONS).map((opt) => {
                const active = maximizedSlotIdx === null && layout === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={active}
                    title={opt.tip}
                    onClick={() => {
                      setMaximizedSlotIdx(null);
                      if (embeddedDeskMode) {
                        const next = opt.id as DeskChartLayout;
                        dirtyPrefKeysRef.current.add('deskLayout');
                        setDeskLayout(next);
                        const curDesk = deskSlotsRef.current;
                        if (!curDesk.slice(0, next).includes(activeUpper)) {
                          const nextDesk = placeSymbolInSlot(curDesk, activeUpper, 0);
                          activeSlotIdxRef.current = 0;
                          if (nextDesk !== curDesk) {
                            dirtyPrefKeysRef.current.add('deskSlots');
                            setDeskSlots(nextDesk);
                            onPersistPreference?.({ deskLayout: next, deskSlots: nextDesk });
                            return;
                          }
                        }
                        onPersistPreference?.({ deskLayout: next });
                      } else {
                        const next = opt.id;
                        dirtyPrefKeysRef.current.add('wallLayout');
                        setWallLayout(next);
                        onPersistPreference?.({ wallLayout: next });
                      }
                    }}
                    className={`h-5 px-1.5 @[640px]:px-2 rounded-[3px] transition-colors ${
                      active
                        ? isPaper
                          ? 'bg-[#181A1E] text-[#F6F3EB] font-bold'
                          : 'bg-[#E8EAEE] text-[#141517] font-bold'
                        : isPaper
                          ? 'text-[#646A75] hover:text-[#181A1E] font-semibold'
                          : 'text-[#7E8591] hover:text-[#E8EAEE] font-semibold'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="Chart timeframe"
              className={`flex items-center border rounded-[4px] p-0.5 text-data font-mono-num shrink-0 ${
                isPaper
                  ? 'bg-[#E5E1D6] border-[#181A1E]/[0.10]'
                  : 'bg-[#141517] border-white/[0.075]'
              }`}
            >
              {TIMEFRAME_OPTIONS.map((tf) => {
                const active = interval === tf.id;
                return (
                  <button
                    key={tf.id}
                    type="button"
                    aria-pressed={active}
                    title={`Switch chart to ${tf.label} (${tf.hotkey})`}
                    onClick={() => {
                      dirtyPrefKeysRef.current.add('chartInterval');
                      setIntervalState(tf.id);
                      onPersistPreference?.({ chartInterval: tf.id });
                    }}
                    className={`h-5 px-1 @[640px]:px-1.5 rounded-[3px] whitespace-nowrap transition-colors ${
                      active
                        ? isPaper
                          ? 'bg-[#181A1E] text-[#F6F3EB] font-bold'
                          : 'bg-[#E8EAEE] text-[#141517] font-bold'
                        : isPaper
                          ? 'text-[#646A75] hover:text-[#181A1E] font-semibold'
                          : 'text-[#7E8591] hover:text-[#E8EAEE] font-semibold'
                    }`}
                  >
                    {tf.label}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="Chart session bounds"
              title={
                allVisibleAreIndexes && bounds !== 'regular'
                  ? 'Cash index charts (SPX/NDX/RUT/VIX) report RTH bars only'
                  : undefined
              }
              className={`flex items-center border rounded-[4px] p-0.5 text-compact font-mono-num shrink-0 ${
                isPaper
                  ? 'bg-[#E5E1D6] border-[#181A1E]/[0.10]'
                  : 'bg-[#141517] border-white/[0.075]'
              }`}
            >
              {(
                [
                  { id: 'regular', label: 'RTH', tip: 'Regular Trading Hours' },
                  { id: 'extended', label: 'EXT', tip: 'Extended Hours (Pre + After Market)' },
                  { id: '24_5', label: '24H', tip: '24-Hour Market (Sun 8 PM – Fri 8 PM ET)' },
                ] as const
              ).map((b) => (
                <button
                  key={b.id}
                  type="button"
                  aria-pressed={bounds === b.id}
                  title={
                    allVisibleAreIndexes && b.id !== 'regular'
                      ? `${b.tip} (cash indexes plot RTH bars only)`
                      : b.tip
                  }
                  onClick={() => {
                    dirtyPrefKeysRef.current.add('chartBounds');
                    setBounds(b.id);
                    onPersistPreference?.({ chartBounds: b.id });
                  }}
                  className={`h-5 px-1 @[640px]:px-1.5 rounded-[3px] font-semibold transition-colors ${
                    bounds === b.id
                      ? isPaper
                        ? 'bg-[#181A1E] text-[#F6F3EB]'
                        : 'bg-[#E8EAEE] text-[#141517]'
                      : isPaper
                        ? 'text-[#646A75] hover:text-[#181A1E]'
                        : 'text-[#7E8591] hover:text-[#E8EAEE]'
                  }`}
                >
                  {b.label}
                </button>
              ))}
            </div>

            {allVisibleAreIndexes && bounds !== 'regular' && (
              <span
                title="Cash market indexes (SPX, NDX, RUT, VIX) plot Regular Trading Hours bars only — extended/24H bounds apply to equities."
                className={`text-compact font-mono-num rounded-[3px] px-1.5 py-0.5 shrink-0 whitespace-nowrap border ${
                  isPaper
                    ? 'text-[#8C6820] bg-[#A88132]/[0.12] border-[#A88132]/35'
                    : 'text-[#C9A255] bg-[#C9A255]/[0.10] border-[#C9A255]/30'
                }`}
              >
                Index RTH
              </span>
            )}

            <div className="flex items-center gap-1.5 shrink-0 ml-auto">
              {showSyncControl && (
                <button
                  type="button"
                  onClick={() => {
                    const next = !syncEnabledRef.current;
                    dirtyPrefKeysRef.current.add('chartSyncEnabled');
                    setSyncEnabled(next);
                    if (!next) syncBus.clearAllCrosshairs();
                    onPersistPreference?.({ chartSyncEnabled: next });
                  }}
                  aria-pressed={syncEnabled}
                  title={
                    syncEnabled
                      ? 'Charts move together (pan, zoom & crosshair synced) — click to decouple'
                      : 'Charts move independently — click to sync pan, zoom & crosshair'
                  }
                  className={`h-6 px-2 rounded-[4px] font-display text-data font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
                    syncEnabled
                      ? isPaper
                        ? 'bg-[#181A1E] text-[#F6F3EB]'
                        : 'bg-[#E8EAEE] text-[#141517]'
                      : isPaper
                        ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.06]'
                        : 'text-[#7E8591] hover:text-[#E8EAEE] hover:bg-white/[0.06]'
                  }`}
                >
                  {syncEnabled ? <Link2 className="w-3 h-3" /> : <Unlink2 className="w-3 h-3" />}
                  <span>Sync</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => syncBus.fitAll()}
                title="Reset zoom to recent candles"
                className={`h-6 px-2 rounded-[4px] font-mono-num text-compact font-semibold transition-colors whitespace-nowrap ${
                  isPaper
                    ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.07]'
                    : 'text-[#9BA1AE] hover:text-[#E8EAEE] hover:bg-white/[0.07]'
                }`}
              >
                Fit
              </button>

              {!embeddedDeskMode && (
                <button
                  type="button"
                  onClick={handlePopulateHeld}
                  title="Populate chart tiles with unique underlyings from your open option positions"
                  className={`h-6 px-2 rounded-[4px] border font-display text-data font-semibold inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                    isPaper
                      ? 'bg-[#181A1E]/[0.04] border-[#181A1E]/[0.10] text-[#2E323A] hover:bg-[#1E8A7E]/[0.12] hover:border-[#1E8A7E]/35 hover:text-[#1E8A7E]'
                      : 'bg-white/[0.04] border-white/[0.075] text-[#C5CBD6] hover:bg-[#26A69A]/[0.12] hover:border-[#26A69A]/35 hover:text-[#26A69A]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`w-1.5 h-1.5 rounded-full ${
                      isPaper ? 'bg-[#1E8A7E]' : 'bg-[#26A69A]'
                    }`}
                  />
                  <Briefcase className="w-3 h-3" />
                  <span>Held</span>
                </button>
              )}
            </div>
            </div>
            <div
              aria-hidden="true"
              className={`pointer-events-none absolute inset-y-0 right-0 w-5 bg-gradient-to-l ${
                isPaper ? 'from-[#EFECE4]' : 'from-[#181A1E]'
              } to-transparent`}
            />
          </div>

          {/* Pinned Right Controls: Error Badge + Contract Toggle + Refresh + Order Blade (always visible outside overflow-x-auto strip!) */}
          <div className="flex items-center gap-1 shrink-0">
            {fetchError && (
              <button
                type="button"
                data-testid="chart-fetch-error-btn"
                onClick={() => {
                  void fetchCandles();
                  if (isContractPaneActive) {
                    void fetchContractCandles();
                  }
                }}
                title={`${fetchError} — Click to retry`}
                className={`h-6 px-1.5 rounded-[4px] font-mono-num text-compact font-semibold max-w-[180px] truncate border transition-colors ${
                  isPaper
                    ? 'text-[#C44E43] bg-[#C44E43]/[0.10] border-[#C44E43]/35 hover:bg-[#C44E43]/[0.18]'
                    : 'text-[#D1594D] bg-[#D1594D]/[0.12] border-[#D1594D]/40 hover:bg-[#D1594D]/[0.20]'
                }`}
              >
                {fetchError.length > 26 ? `${fetchError.slice(0, 25)}…` : fetchError}
              </button>
            )}
            {embeddedDeskMode && selectedQuote && (
              <button
                type="button"
                data-testid="toggle-contract-chart-btn"
                aria-pressed={showContractChart}
                onClick={handleToggleContractChart}
                title={
                  showContractChart
                    ? `Hide live chart for ${contractDisplayLabel}`
                    : `Show live chart for ${contractDisplayLabel} beside underlying`
                }
                className={`h-6 px-1.5 rounded-[4px] border font-display text-compact font-semibold inline-flex items-center gap-1 transition-colors whitespace-nowrap ${
                  showContractChart
                    ? isPaper
                      ? 'bg-[#181A1E] border-[#181A1E] text-[#F6F3EB]'
                      : 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517]'
                    : isPaper
                      ? 'bg-transparent border-[#181A1E]/[0.12] text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.06]'
                      : 'bg-transparent border-white/[0.09] text-[#9BA1AE] hover:text-[#E8EAEE] hover:bg-white/[0.06]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                    selectedQuote.optionType === 'call' ? 'bg-[#26A69A]' : 'bg-[#D1594D]'
                  }`}
                />
                <span>Contract</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => {
                void fetchCandles();
                if (isContractPaneActive) {
                  void fetchContractCandles();
                }
              }}
              disabled={isFetching || isFetchingContract}
              title="Refresh all visible chart candles now"
              aria-label="Refresh charts"
              className={`h-6 px-1.5 rounded-[4px] font-mono-num text-compact font-semibold inline-flex items-center gap-1 transition-colors disabled:opacity-50 ${
                isPaper
                  ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.07]'
                  : 'text-[#7E8591] hover:text-[#E8EAEE] hover:bg-white/[0.07]'
              }`}
            >
              <RefreshCw
                className={`w-3 h-3 ${
                  isFetching || isFetchingContract
                    ? isPaper
                      ? 'animate-spin text-[#181A1E]'
                      : 'animate-spin text-[#E8EAEE]'
                    : ''
                }`}
              />
              <span className="hidden @[660px]:inline">Refresh</span>
            </button>

            {!embeddedDeskMode && onToggleTradeBlade && (
              <button
                type="button"
                data-testid="toggle-charts-blade-btn"
                aria-pressed={Boolean(tradeBladeOpen)}
                onClick={onToggleTradeBlade}
                title={
                  tradeBladeOpen
                    ? 'Hide Right Order Blade'
                    : 'Open Right Order Blade beside charts'
                }
                className={`h-6 px-2.5 rounded-[4px] font-display text-data inline-flex items-center gap-1.5 transition-colors whitespace-nowrap ${
                  tradeBladeOpen
                    ? isPaper
                      ? 'bg-[#181A1E] text-[#F6F3EB] font-bold'
                      : 'bg-[#E8EAEE] text-[#141517] font-bold'
                    : isPaper
                      ? 'bg-[#181A1E]/[0.05] border border-[#181A1E]/[0.12] text-[#2E323A] hover:bg-[#181A1E]/[0.10] hover:text-[#181A1E] font-semibold'
                      : 'bg-white/[0.05] border border-white/[0.09] text-[#C5CBD6] hover:bg-white/[0.11] hover:text-[#E8EAEE] font-semibold'
                }`}
              >
                <PanelRight className="w-3 h-3" />
                <span>Order Blade</span>
              </button>
            )}
          </div>
        </div>

        {/* Responsive Zero-Overflow Multi-Chart Grid + Optional Side-by-Side Selected Contract Chart */}
        {(() => {
          const renderUnderlyingTiles = () =>
            visibleSlotIndices.map((slotIdx) => {
              const sym = resolveIndexQuoteSymbol(slots[slotIdx] ?? 'SPY') || 'SPY';
              const cacheKey = `${sym}:${interval}:${bounds}`;
              const symBars = candlesByKey[cacheKey]?.bars ?? EMPTY_BARS;
              const liveSpotSubCents =
                underlyingQuotes?.[sym] ?? marketPulseBySymbol.get(sym) ?? null;
              const overlay = overlaysBySymbol.get(sym);

              return (
                <div key={`slot-${slotIdx}`} className="min-h-0 min-w-0 h-full w-full">
                  <MultiChartTile
                    slotIndex={slotIdx}
                    symbol={sym}
                    interval={interval}
                    bounds={bounds}
                    bars={symBars}
                    liveSpotSubCents={liveSpotSubCents}
                    isLinkedActive={sym === activeUpper}
                    isMaximized={maximizedSlotIdx === slotIdx}
                    isLoading={isFetching && symBars.length === 0}
                    hasTradablePosition={tradableSymbols.has(sym)}
                    priceLinesSignature={overlay?.sig ?? ''}
                    priceLines={overlay?.lines ?? EMPTY_PRICE_LINES}
                    syncBus={syncBus}
                    onChangeSymbol={handleChangeSymbol}
                    onLinkToChain={onLinkToChain}
                    onPickChartTrigger={handlePickChartTrigger}
                    onToggleMaximize={handleToggleMaximize}
                    chartTradeContext={tradeContextBySymbol.get(sym) ?? null}
                  />
                </div>
              );
            });

          const renderContractTile = (quote: OptionContractQuote, isMaximized: boolean) => (
            <MultiChartTile
              slotIndex={CONTRACT_SLOT_IDX}
              symbol={quote.symbol}
              seriesKey={`opt:${quote.optionId}`}
              testId="contract-chart-tile"
              displayLabel={contractDisplayLabel}
              displayBadge={contractDisplayBadge}
              badgeTone={quote.optionType}
              watermarkText={contractDisplayLabel}
              referenceCloseSubCents={quote.priorCloseSubCents}
              readOnlySymbol
              emptyStateText={
                contractFetchError
                  ? `Chart error: ${contractFetchError}`
                  : `No historical bars yet for ${contractDisplayLabel}`
              }
              interval={interval}
              bounds={bounds}
              bars={contractBars}
              liveSpotSubCents={
                quote.overnightStaleRth
                  ? null
                  : quote.markSubCents > 0
                    ? quote.markSubCents
                    : quote.bidSubCents > 0 && quote.askSubCents > 0
                      ? Math.round((quote.bidSubCents + quote.askSubCents) / 2)
                      : (quote.lastTradeSubCents ?? 0) > 0
                        ? quote.lastTradeSubCents
                        : quote.askSubCents > 0
                          ? quote.askSubCents
                          : quote.bidSubCents > 0
                            ? quote.bidSubCents
                            : null
              }
              isLinkedActive={isMaximized}
              isMaximized={isMaximized}
              isLoading={isFetchingContract && contractBars.length === 0}
              hasTradablePosition={false}
              priceLinesSignature={contractOverlay.sig}
              priceLines={contractOverlay.lines}
              syncBus={syncBus}
              onChangeSymbol={handleChangeSymbol}
              onLinkToChain={onLinkToChain}
              onPickChartTrigger={handlePickChartTrigger}
              onToggleMaximize={handleToggleMaximize}
              chartTradeContext={contractTradeContext}
            />
          );

          const hasContractPane = Boolean((showMaximizedContract || showSideBySideContract) && selectedQuote);

          return (
            <div
              ref={contractSplitContainerRef}
              className={`flex-1 min-h-0 p-1 flex flex-col @[520px]:flex-row gap-1 @[520px]:gap-0 overflow-hidden ${
                isPaper ? 'bg-[#EAE6DC]' : 'bg-[#111215]'
              }`}
            >
              {/* Underlying Chart Grid (always mounted at same tree position so toggling Contract/Expand never recreates charts!) */}
              <div
                style={
                  showSideBySideContract && selectedQuote
                    ? { ['--underlying-pct' as string]: `${contractSplitPct}%` }
                    : undefined
                }
                className={
                  showMaximizedContract && selectedQuote
                    ? 'hidden'
                    : showSideBySideContract && selectedQuote
                      ? `flex-1 min-h-0 min-w-0 @[520px]:flex-none @[520px]:w-[calc(var(--underlying-pct)-3px)] @[520px]:h-full grid gap-1 overflow-hidden ${gridClass}`
                      : `flex-1 min-h-0 min-w-0 h-full w-full grid gap-1 overflow-hidden ${gridClass}`
                }
              >
                {renderUnderlyingTiles()}
              </div>

              {/* Draggable Vertical Splitter between Underlying Chart(s) and Selected Contract Chart */}
              {showSideBySideContract && selectedQuote && (
                <div
                  role="separator"
                  tabIndex={0}
                  aria-orientation="vertical"
                  aria-label="Resize underlying and contract chart width"
                  aria-valuenow={Math.round(contractSplitPct)}
                  aria-valuemin={MIN_CONTRACT_SPLIT_PCT}
                  aria-valuemax={MAX_CONTRACT_SPLIT_PCT}
                  data-testid="desk-contract-chart-resize"
                  data-dragging={isDraggingContractSplit ? 'true' : undefined}
                  onPointerDown={handleStartContractSplitDrag}
                  onDoubleClick={handleResetContractSplit}
                  onKeyDown={handleContractSplitKeyDown}
                  title="Drag to resize underlying vs. contract chart · Double-click to reset"
                  className={`hidden @[520px]:flex w-[6px] shrink-0 cursor-col-resize select-none items-center justify-center transition-colors group ${
                    isDraggingContractSplit
                      ? isPaper
                        ? 'bg-[#181A1E]/[0.18]'
                        : 'bg-white/[0.22]'
                      : isPaper
                        ? 'bg-transparent hover:bg-[#181A1E]/[0.10]'
                        : 'bg-transparent hover:bg-white/[0.14]'
                  }`}
                >
                  <span
                    aria-hidden="true"
                    className={`w-[1px] h-8 rounded-full transition-colors ${
                      isDraggingContractSplit
                        ? isPaper
                          ? 'bg-[#181A1E]/70'
                          : 'bg-white/60'
                        : isPaper
                          ? 'bg-[#181A1E]/20 group-hover:bg-[#181A1E]/50'
                          : 'bg-white/[0.14] group-hover:bg-white/40'
                    }`}
                  />
                </div>
              )}

              {/* Selected Contract Chart (stable tree position across Side-by-Side <-> Maximized!) */}
              {hasContractPane && selectedQuote && (
                <div className="flex-1 min-h-0 min-w-0 h-full w-full overflow-hidden">
                  {renderContractTile(selectedQuote, showMaximizedContract)}
                </div>
              )}
            </div>
          );
        })()}
      </section>
    );
  },
);
MultiChartGrid.displayName = 'MultiChartGrid';

export default MultiChartGrid;
