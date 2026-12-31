import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  resolveIndexQuoteSymbol,
  type BrokerOrder,
  type ChainSnapshot,
  type CockpitSnapshot,
  type EquityBrokerOrder,
  type GexProfileResponse,
  type OptionContractQuote,
  type OptionPosition,
  type PriceTrigger,
} from '@better-robinhood/shared';
import {
  Activity,
  BarChart3,
  CandlestickChart,
  ChevronDown,
  ChevronUp,
  Layers,
  PanelBottom,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  X,
  Zap,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import { computeFlowHeatmapBuckets } from '../lib/chartIndicators';
import {
  DEFAULT_GEX_OVERLAY_OPTIONS,
  type GexOverlayOptions,
} from '../lib/chartPrimitives/GexProfilePrimitive';
import {
  clearDrawingsForSymbol,
  loadDrawingsForSymbol,
  saveDrawingsForSymbol,
  type ChartDrawing,
  type DrawingToolId,
} from '../lib/chartPrimitives/drawingsStorage';
import {
  aggregateTo12HourBars,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
} from '../lib/chartsAndAnalytics';
import { isCashIndexSymbol, sanitizeTickerSymbol } from '../lib/chartUtils';
import { formatPct, formatSubCentsPlain } from '../utils/format';
import { ChartBottomDock } from './ChartBottomDock';
import {
  ChartCanvas,
  DEFAULT_CHART_INDICATORS,
  type ChartIndicatorConfig,
  type ChartSeriesStyle,
} from './ChartCanvas';
import type { ChartTradeContext } from './ChartOrderOverlay';
import { ChartDrawingRail } from './ChartDrawingRail';
import { ChartRightDock, type LiveTapePrint } from './ChartRightDock';
import { TickerLogo } from './TickerLogo';

type ChartTabTimeframeId = '1m' | '5m' | '15m' | '30m' | '1h' | '4h' | '12h' | '1d' | '1w';

interface ChartTabTimeframeSpec {
  id: ChartTabTimeframeId;
  label: string;
  fetchInterval: ChartInterval;
  aggregate12h?: boolean;
  barDurationSec?: number;
}

const CHART_TIMEFRAMES: readonly ChartTabTimeframeSpec[] = [
  { id: '1m', label: '1m', fetchInterval: 'minute' },
  { id: '5m', label: '5m', fetchInterval: '5minute' },
  { id: '15m', label: '15m', fetchInterval: '15minute' },
  { id: '30m', label: '30m', fetchInterval: '30minute' },
  { id: '1h', label: '1h', fetchInterval: 'hour' },
  { id: '4h', label: '4h', fetchInterval: '4hour' },
  { id: '12h', label: '12h', fetchInterval: '4hour', aggregate12h: true, barDurationSec: 43_200 },
  { id: '1d', label: '1d', fetchInterval: 'day' },
  { id: '1w', label: '1w', fetchInterval: 'week' },
];

export function mergePolledBarsState(
  prev: { scopeKey: string; bars: CandleBar[] },
  scopeKey: string,
  finalBars: CandleBar[],
  silent: boolean,
): { scopeKey: string; bars: CandleBar[] } {
  if (finalBars.length === 0 && prev.scopeKey === scopeKey && prev.bars.length > 0) {
    return prev;
  }
  if (silent && finalBars.length === 0 && prev.scopeKey === scopeKey) {
    return prev;
  }
  return { scopeKey, bars: finalBars };
}

export function mergeGexProfileOnError(
  prev: GexProfileResponse | null,
  currentSymbol: string,
  silent: boolean,
): GexProfileResponse | null {
  if (prev && prev.symbol.toUpperCase() === currentSymbol.toUpperCase()) {
    return prev;
  }
  return silent ? prev : null;
}

export function filterTriggersForChartSymbol(
  priceTriggers: readonly PriceTrigger[],
  currentSymbol: string,
  accountNumber: string | null,
): PriceTrigger[] {
  const curUpper = currentSymbol.toUpperCase();
  const normCur = resolveIndexQuoteSymbol(curUpper);
  return priceTriggers.filter(
    (t) =>
      t.status === 'ARMED' &&
      (!accountNumber || t.accountNumber === accountNumber) &&
      (t.underlyingSymbol.toUpperCase() === curUpper ||
        resolveIndexQuoteSymbol(t.underlyingSymbol) === normCur),
  );
}

export function filterWorkingOrdersForChartSymbol(
  equityOrders: readonly EquityBrokerOrder[],
  brokerOrders: readonly BrokerOrder[],
  currentSymbol: string,
  accountNumber: string | null,
): (EquityBrokerOrder | BrokerOrder)[] {
  const curUpper = currentSymbol.toUpperCase();
  const normCur = resolveIndexQuoteSymbol(curUpper);
  const eq = equityOrders.filter(
    (o) =>
      WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()) &&
      (!accountNumber || o.accountNumber === accountNumber) &&
      o.symbol.toUpperCase() === curUpper,
  );
  const opt = brokerOrders.filter(
    (o) =>
      WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()) &&
      (!accountNumber || o.accountNumber === accountNumber) &&
      (o.chainSymbol.toUpperCase() === curUpper ||
        resolveIndexQuoteSymbol(o.chainSymbol) === normCur),
  );
  return [...eq, ...opt];
}

export function attachDockResizeListeners(params: {
  targetWindow: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  onMove: (ev: PointerEvent) => void;
  onCleanup?: () => void;
}): () => void {
  const { targetWindow, onMove, onCleanup } = params;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    targetWindow.removeEventListener('pointermove', onMove);
    targetWindow.removeEventListener('pointerup', cleanup);
    targetWindow.removeEventListener('pointercancel', cleanup);
    targetWindow.removeEventListener('blur', cleanup);
    onCleanup?.();
  };
  targetWindow.addEventListener('pointermove', onMove);
  targetWindow.addEventListener('pointerup', cleanup);
  targetWindow.addEventListener('pointercancel', cleanup);
  targetWindow.addEventListener('blur', cleanup);
  return cleanup;
}

export interface ChartTradeDrawerState {
  symbol: string;
  assetClass: 'option' | 'equity';
  limitPriceDollars?: number;
  side?: 'buy' | 'sell';
  seq: number;
}

export function resolveTradeDrawerProps(
  tradeDrawer: ChartTradeDrawerState,
  currentSymbol: string,
): {
  symbol: string;
  assetClass: 'option' | 'equity';
  limitPriceDollars?: number;
  side?: 'buy' | 'sell';
  requestSeq?: number;
} {
  const sameSymbol = tradeDrawer.symbol.toUpperCase() === currentSymbol.toUpperCase();
  const effectiveAssetClass: 'option' | 'equity' = isCashIndexSymbol(currentSymbol)
    ? 'option'
    : tradeDrawer.assetClass;
  if (!sameSymbol || effectiveAssetClass !== 'equity') {
    return {
      symbol: currentSymbol,
      assetClass: effectiveAssetClass,
    };
  }
  return {
    symbol: currentSymbol,
    assetClass: effectiveAssetClass,
    limitPriceDollars: tradeDrawer.limitPriceDollars,
    side: tradeDrawer.side,
    requestSeq: tradeDrawer.seq,
  };
}

interface ChartTabState {
  id: string;
  symbol: string;
  timeframe: ChartTabTimeframeId;
  bounds: ChartBounds;
  chartStyle: ChartSeriesStyle;
}

const CHART_TABS_STORAGE_KEY = 'brh:chart-workspace-tabs:v1';
const CHART_PREFS_STORAGE_KEY = 'brh:chart-workspace-prefs:v1';
const MAX_CHART_TABS = 8;
const MAX_TAPE_PRINTS = 60;

export interface ChartWorkspaceProps {
  snapshot: CockpitSnapshot | null;
  activeSymbol: string;
  activeChain: ChainSnapshot | null;
  watchlistSymbols: readonly string[];
  safetyMode?: ExecutionSafetyMode;
  isLiveMode?: boolean;
  isFrozenQuotes: boolean;
  isFlatteningAll?: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  flattenLockedOptionIds?: ReadonlySet<string>;
  onSelectSymbol: (symbol: string) => void;
  onSelectContractFromChart?: (quote: OptionContractQuote, side: 'buy' | 'sell') => void;
  onSelectContractById?: (optionId: string, symbol: string) => void;
  onCancelOptionOrder?: (brokerOrderId: string) => Promise<void> | void;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void> | void;
  onCancelTrigger?: (triggerId: string, cancelGroup?: boolean) => Promise<void> | void;
  onFlattenOption?: (pos: OptionPosition) => Promise<void> | void;
  onArmTriggerAtPrice?: (symbol: string, priceDollars: number) => void;
  onSubmitOrder?: ChartTradeContext['onSubmitOrder'];
  onWalkOrder?: ChartTradeContext['onWalkOrder'];
  onSubmitEquityOrder?: ChartTradeContext['onSubmitEquityOrder'];
  onWalkEquityOrder?: ChartTradeContext['onWalkEquityOrder'];
  onCreatePriceTrigger?: ChartTradeContext['onCreatePriceTrigger'];
  onMovePriceTrigger?: ChartTradeContext['onMovePriceTrigger'];
  onToggleTradingMode?: ChartTradeContext['onToggleTradingMode'];
  renderTradeDrawer?: (opts: {
    symbol: string;
    assetClass: 'option' | 'equity';
    limitPriceDollars?: number;
    side?: 'buy' | 'sell';
    requestSeq?: number;
    onClose: () => void;
  }) => React.ReactNode;
}

function loadSavedTabs(fallbackSymbol: string): ChartTabState[] {
  try {
    const raw = window.localStorage.getItem(CHART_TABS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        const valid: ChartTabState[] = [];
        for (const item of parsed.slice(0, MAX_CHART_TABS)) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const sym = sanitizeTickerSymbol(String(rec['symbol'] ?? ''));
          const tf = CHART_TIMEFRAMES.some((t) => t.id === rec['timeframe'])
            ? (rec['timeframe'] as ChartTabTimeframeId)
            : '15m';
          const bounds: ChartBounds =
            rec['bounds'] === 'regular' || rec['bounds'] === 'extended' || rec['bounds'] === '24_5'
              ? rec['bounds']
              : '24_5';
          const chartStyle: ChartSeriesStyle =
            rec['chartStyle'] === 'candles' ||
            rec['chartStyle'] === 'hollow' ||
            rec['chartStyle'] === 'area' ||
            rec['chartStyle'] === 'heikin_ashi'
              ? rec['chartStyle']
              : 'candles';
          if (sym) {
            valid.push({
              id: typeof rec['id'] === 'string' && rec['id'] ? rec['id'] : `tab-${valid.length + 1}`,
              symbol: sym,
              timeframe: tf,
              bounds,
              chartStyle,
            });
          }
        }
        if (valid.length > 0) return valid;
      }
    }
  } catch {
    // ignore storage errors
  }
  const initialSym = sanitizeTickerSymbol(fallbackSymbol) || 'SPY';
  return [
    {
      id: 'tab-1',
      symbol: initialSym,
      timeframe: '15m',
      bounds: '24_5',
      chartStyle: 'candles',
    },
  ];
}

interface ChartWorkspacePrefs {
  rightDockOpen: boolean;
  bottomDockOpen: boolean;
  rightDockWidthPx: number;
  bottomDockHeightPx: number;
  indicators: ChartIndicatorConfig;
  gexExpirations: number;
  gexOptions: GexOverlayOptions;
}

function loadSavedPrefs(): ChartWorkspacePrefs {
  const defaults: ChartWorkspacePrefs = {
    rightDockOpen: true,
    bottomDockOpen: true,
    rightDockWidthPx: 300,
    bottomDockHeightPx: 176,
    indicators: { ...DEFAULT_CHART_INDICATORS },
    gexExpirations: 2,
    gexOptions: { ...DEFAULT_GEX_OVERLAY_OPTIONS },
  };
  try {
    const raw = window.localStorage.getItem(CHART_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<ChartWorkspacePrefs>;
    return {
      rightDockOpen: typeof parsed.rightDockOpen === 'boolean' ? parsed.rightDockOpen : defaults.rightDockOpen,
      bottomDockOpen: typeof parsed.bottomDockOpen === 'boolean' ? parsed.bottomDockOpen : defaults.bottomDockOpen,
      rightDockWidthPx:
        typeof parsed.rightDockWidthPx === 'number'
          ? Math.max(240, Math.min(440, parsed.rightDockWidthPx))
          : defaults.rightDockWidthPx,
      bottomDockHeightPx:
        typeof parsed.bottomDockHeightPx === 'number'
          ? Math.max(120, Math.min(340, parsed.bottomDockHeightPx))
          : defaults.bottomDockHeightPx,
      indicators: { ...defaults.indicators, ...(parsed.indicators ?? {}) },
      gexExpirations:
        typeof parsed.gexExpirations === 'number' && parsed.gexExpirations >= 1 && parsed.gexExpirations <= 4
          ? Math.trunc(parsed.gexExpirations)
          : defaults.gexExpirations,
      gexOptions: { ...defaults.gexOptions, ...(parsed.gexOptions ?? {}) },
    };
  } catch {
    return defaults;
  }
}

export const ChartWorkspace: React.FC<ChartWorkspaceProps> = ({
  snapshot,
  activeSymbol,
  activeChain,
  watchlistSymbols,
  safetyMode = 'SAFE',
  isLiveMode,
  isFrozenQuotes,
  isFlatteningAll = false,
  flatteningOptionIds,
  flattenLockedOptionIds,
  onSelectSymbol,
  onSelectContractFromChart,
  onSelectContractById,
  onCancelOptionOrder,
  onCancelEquityOrder,
  onCancelTrigger,
  onFlattenOption,
  onArmTriggerAtPrice,
  onSubmitOrder,
  onWalkOrder,
  onSubmitEquityOrder,
  onWalkEquityOrder,
  onCreatePriceTrigger,
  onMovePriceTrigger,
  onToggleTradingMode,
  renderTradeDrawer,
}) => {
  const isPaper = useIsPaperTheme();
  const [tabs, setTabs] = useState<ChartTabState[]>(() => loadSavedTabs(activeSymbol));
  const [activeTabId, setActiveTabId] = useState<string>(() => tabs[0]?.id ?? 'tab-1');
  const [prefs, setPrefs] = useState<ChartWorkspacePrefs>(() => loadSavedPrefs());

  const activeTab = useMemo(
    () => tabs.find((t) => t.id === activeTabId) ?? tabs[0]!,
    [tabs, activeTabId],
  );
  const currentSymbol = activeTab.symbol;
  const activeTfSpec = useMemo(
    () => CHART_TIMEFRAMES.find((t) => t.id === activeTab.timeframe) ?? CHART_TIMEFRAMES[2]!,
    [activeTab.timeframe],
  );

  // Persist tabs & prefs cleanly
  useEffect(() => {
    try {
      window.localStorage.setItem(CHART_TABS_STORAGE_KEY, JSON.stringify(tabs));
    } catch {
      // ignore
    }
  }, [tabs]);

  useEffect(() => {
    try {
      window.localStorage.setItem(CHART_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // ignore
    }
  }, [prefs]);

  // Candle + GEX state (scoped by symbol/TF/bounds so prior ticker bars/GEX never bleed on switch)
  const [barsState, setBarsState] = useState<{ scopeKey: string; bars: CandleBar[] }>({
    scopeKey: '',
    bars: [],
  });
  const [isLoadingBars, setIsLoadingBars] = useState(false);
  const [barsError, setBarsError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [gexProfile, setGexProfile] = useState<GexProfileResponse | null>(null);
  const [gexLoading, setGexLoading] = useState(false);

  const currentBarsScopeKey = `${currentSymbol}:${activeTfSpec.id}:${activeTab.bounds}`;
  const bars = barsState.scopeKey === currentBarsScopeKey ? barsState.bars : [];
  const scopedGexProfile =
    gexProfile && gexProfile.symbol.toUpperCase() === currentSymbol ? gexProfile : null;

  // Popover / Drawer states
  const [openMenu, setOpenMenu] = useState<'symbol' | 'indicators' | 'gex' | 'style' | null>(null);
  const [symbolQuery, setSymbolQuery] = useState('');
  const tradeDrawerSeqRef = useRef(0);
  const [tradeDrawer, setTradeDrawer] = useState<ChartTradeDrawerState | null>(null);
  const activeDockDragCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      activeDockDragCleanupRef.current?.();
      activeDockDragCleanupRef.current = null;
    };
  }, []);

  // Drawing tool state (per-symbol persistence + undo stack)
  const [activeTool, setActiveTool] = useState<DrawingToolId>('cursor');
  const [magnetEnabled, setMagnetEnabled] = useState(false);
  const [drawingsLocked, setDrawingsLocked] = useState(false);
  const [drawingsVisible, setDrawingsVisible] = useState(true);
  const [selectedDrawingId, setSelectedDrawingId] = useState<string | null>(null);
  const [drawings, setDrawings] = useState<ChartDrawing[]>(() => loadDrawingsForSymbol(currentSymbol));
  const [undoStack, setUndoStack] = useState<ChartDrawing[][]>([]);

  // Reload drawings when symbol changes
  useEffect(() => {
    setDrawings(loadDrawingsForSymbol(currentSymbol));
    setUndoStack([]);
    setSelectedDrawingId(null);
  }, [currentSymbol]);

  const commitDrawings = useCallback(
    (updater: (prev: ChartDrawing[]) => ChartDrawing[], pushUndo = true) => {
      setDrawings((prev) => {
        if (pushUndo) {
          setUndoStack((stack) => [...stack.slice(-24), prev]);
        }
        const next = updater(prev);
        saveDrawingsForSymbol(currentSymbol, next);
        return next;
      });
    },
    [currentSymbol],
  );

  const handleAddDrawing = useCallback(
    (drawing: ChartDrawing) => {
      commitDrawings((prev) => [...prev, drawing], true);
    },
    [commitDrawings],
  );

  const handleUpdateDrawing = useCallback(
    (drawing: ChartDrawing) => {
      commitDrawings((prev) => prev.map((d) => (d.id === drawing.id ? drawing : d)), false);
    },
    [commitDrawings],
  );

  const handleDeleteDrawing = useCallback(
    (id: string) => {
      commitDrawings((prev) => prev.filter((d) => d.id !== id), true);
    },
    [commitDrawings],
  );

  const handleUndoDrawing = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0) return stack;
      const previous = stack[stack.length - 1]!;
      setDrawings(previous);
      saveDrawingsForSymbol(currentSymbol, previous);
      return stack.slice(0, -1);
    });
  }, [currentSymbol]);

  const handleClearAllDrawings = useCallback(() => {
    setUndoStack((stack) => [...stack.slice(-24), drawings]);
    setDrawings([]);
    setSelectedDrawingId(null);
    clearDrawingsForSymbol(currentSymbol);
  }, [currentSymbol, drawings]);

  const selectedHLinePrice = useMemo(() => {
    if (!selectedDrawingId) return null;
    const found = drawings.find((d) => d.id === selectedDrawingId);
    return found?.type === 'hline' ? found.price : null;
  }, [drawings, selectedDrawingId]);

  // Fetch candles for active tab (with 30s background refresh while tab visible)
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const scopeKey = `${currentSymbol}:${activeTfSpec.id}:${activeTab.bounds}`;

    const load = async (silent: boolean) => {
      if (!silent) {
        setIsLoadingBars(true);
        setBarsError(null);
      }
      try {
        const res = await cockpitApi.getChartCandles(
          [currentSymbol],
          activeTfSpec.fetchInterval,
          activeTab.bounds,
          controller.signal,
        );
        if (!active || controller.signal.aborted) return;
        const chartData = res.charts[currentSymbol] ?? Object.values(res.charts)[0];
        const rawBars = chartData?.bars ?? [];
        const finalBars = activeTfSpec.aggregate12h ? aggregateTo12HourBars(rawBars) : rawBars;
        setBarsState((prev) => mergePolledBarsState(prev, scopeKey, finalBars, silent));
        setBarsError(null);
      } catch (err) {
        if (!active || controller.signal.aborted) return;
        if (!silent) {
          setBarsState((prev) => (prev.scopeKey === scopeKey ? prev : { scopeKey, bars: [] }));
          setBarsError(err instanceof Error ? err.message : 'Failed to load candles');
        }
      } finally {
        if (active && !controller.signal.aborted && !silent) {
          setIsLoadingBars(false);
        }
      }
    };

    void load(false);
    const poll = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load(true);
      }
    }, 30_000);

    return () => {
      active = false;
      controller.abort();
      window.clearInterval(poll);
    };
  }, [currentSymbol, activeTfSpec, activeTab.bounds, refreshNonce]);

  // Fetch GEX Profile when enabled (30s server cache + single-flight dedupe; clears stale symbol immediately)
  useEffect(() => {
    setGexProfile((prev) =>
      prev && prev.symbol.toUpperCase() === currentSymbol ? prev : null,
    );
    if (!prefs.gexOptions.enabled) {
      setGexProfile(null);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const loadGex = async (silent: boolean) => {
      if (!silent) {
        setGexLoading(true);
      }
      try {
        const profile = await cockpitApi.getGexProfile(currentSymbol, {
          expirations: prefs.gexExpirations,
          strikeRadius: 25,
          signal: controller.signal,
        });
        if (active && !controller.signal.aborted) {
          setGexProfile(profile);
        }
      } catch {
        if (active && !controller.signal.aborted) {
          setGexProfile((prev) => mergeGexProfileOnError(prev, currentSymbol, silent));
        }
      } finally {
        if (active && !controller.signal.aborted && !silent) {
          setGexLoading(false);
        }
      }
    };
    void loadGex(false);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadGex(true);
      }
    }, 45_000);
    return () => {
      active = false;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [currentSymbol, prefs.gexOptions.enabled, prefs.gexExpirations, refreshNonce]);

  // Live spot & changePct for active symbol
  const liveSpotSubCents = useMemo(() => {
    if (!snapshot) return 0;
    const direct = snapshot.underlyingQuotes[currentSymbol];
    if (direct && direct > 0) return direct;
    const norm = resolveIndexQuoteSymbol(currentSymbol);
    if (norm && snapshot.underlyingQuotes[norm] && snapshot.underlyingQuotes[norm]! > 0) {
      return snapshot.underlyingQuotes[norm]!;
    }
    if (activeChain?.symbol === currentSymbol && activeChain.underlyingPriceSubCents > 0) {
      return activeChain.underlyingPriceSubCents;
    }
    const pulse = snapshot.marketPulse?.find((p) => p.symbol === currentSymbol);
    if (pulse && pulse.priceSubCents > 0) return pulse.priceSubCents;
    const last = bars[bars.length - 1];
    return last ? Math.round(last.close * SUBCENTS_PER_DOLLAR) : 0;
  }, [snapshot, currentSymbol, activeChain, bars]);

  const liveChangePct = useMemo(() => {
    if (activeChain?.symbol === currentSymbol && Number.isFinite(activeChain.underlyingChangePct)) {
      return activeChain.underlyingChangePct;
    }
    const pulse = snapshot?.marketPulse?.find((p) => p.symbol === currentSymbol);
    if (pulse) return pulse.changePct;
    if (bars.length >= 2) {
      const firstOpen = bars[0]!.open;
      const lastClose =
        liveSpotSubCents > 0 ? liveSpotSubCents / SUBCENTS_PER_DOLLAR : bars[bars.length - 1]!.close;
      if (firstOpen > 0) return ((lastClose - firstOpen) / firstOpen) * 100;
    }
    return null;
  }, [activeChain, currentSymbol, snapshot?.marketPulse, bars, liveSpotSubCents]);

  // Accumulate live WS ticks into Tape prints (reset on symbol switch)
  const [liveTapePrints, setLiveTapePrints] = useState<LiveTapePrint[]>([]);
  const prevTapeSpotRef = useRef<{ sym: string; subCents: number }>({ sym: '', subCents: 0 });
  useEffect(() => {
    if (prevTapeSpotRef.current.sym !== currentSymbol) {
      prevTapeSpotRef.current = { sym: currentSymbol, subCents: liveSpotSubCents };
      setLiveTapePrints(
        liveSpotSubCents > 0
          ? [
              {
                id: `init-${Date.now()}`,
                timeMs: Date.now(),
                priceDollars: liveSpotSubCents / SUBCENTS_PER_DOLLAR,
                size: null,
                side: 'flat',
              },
            ]
          : [],
      );
      return;
    }
    if (liveSpotSubCents > 0 && liveSpotSubCents !== prevTapeSpotRef.current.subCents) {
      const prev = prevTapeSpotRef.current.subCents;
      prevTapeSpotRef.current = { sym: currentSymbol, subCents: liveSpotSubCents };
      const side: 'up' | 'down' | 'flat' =
        prev > 0 ? (liveSpotSubCents > prev ? 'up' : 'down') : 'flat';
      setLiveTapePrints((list) =>
        [
          {
            id: `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timeMs: Date.now(),
            priceDollars: liveSpotSubCents / SUBCENTS_PER_DOLLAR,
            size: null,
            side,
          },
          ...list,
        ].slice(0, MAX_TAPE_PRINTS),
      );
    }
  }, [currentSymbol, liveSpotSubCents]);

  // Flow heatmap buckets derived from bars
  const flowBuckets = useMemo(() => computeFlowHeatmapBuckets(bars, { bucketCount: 10 }), [bars]);

  // Filter account positions, working orders, & triggers for the charted symbol
  const acct = snapshot?.activeAccountNumber ?? null;
  const positionsForSymbol = useMemo(
    () =>
      (snapshot?.optionPositions ?? []).filter(
        (p) =>
          p.quantity > 0 &&
          (!acct || p.accountNumber === acct) &&
          (p.symbol.toUpperCase() === currentSymbol ||
            resolveIndexQuoteSymbol(p.symbol) === resolveIndexQuoteSymbol(currentSymbol)),
      ),
    [snapshot?.optionPositions, acct, currentSymbol],
  );
  const equityPositionForSymbol = useMemo(
    () =>
      (snapshot?.equityPositions ?? []).find(
        (p) =>
          p.quantity > 0 &&
          (!acct || p.accountNumber === acct) &&
          p.symbol.toUpperCase() === currentSymbol,
      ) ?? null,
    [snapshot?.equityPositions, acct, currentSymbol],
  );
  const workingOrdersForSymbol = useMemo(
    () =>
      filterWorkingOrdersForChartSymbol(
        snapshot?.equityOrders ?? [],
        snapshot?.brokerOrders ?? [],
        currentSymbol,
        acct,
      ),
    [snapshot?.equityOrders, snapshot?.brokerOrders, acct, currentSymbol],
  );
  const triggersForSymbol = useMemo(
    () => filterTriggersForChartSymbol(snapshot?.priceTriggers ?? [], currentSymbol, acct),
    [snapshot?.priceTriggers, acct, currentSymbol],
  );

  // Tab mutators
  const updateActiveTab = useCallback(
    (patch: Partial<ChartTabState>) => {
      setTabs((prev) => prev.map((t) => (t.id === activeTab.id ? { ...t, ...patch } : t)));
    },
    [activeTab.id],
  );

  const handleAddTab = useCallback(() => {
    if (tabs.length >= MAX_CHART_TABS) return;
    const nextSym =
      watchlistSymbols.find((s) => !tabs.some((t) => t.symbol === s)) ?? currentSymbol;
    const id = `tab-${Date.now()}`;
    setTabs((prev) => [
      ...prev,
      { id, symbol: nextSym, timeframe: '15m', bounds: '24_5', chartStyle: 'candles' },
    ]);
    setActiveTabId(id);
  }, [tabs, watchlistSymbols, currentSymbol]);

  const handleCloseTab = useCallback(
    (id: string) => {
      setTabs((prev) => {
        if (prev.length <= 1) return prev;
        const idx = prev.findIndex((t) => t.id === id);
        const next = prev.filter((t) => t.id !== id);
        if (id === activeTabId) {
          const fallback = next[Math.max(0, idx - 1)] ?? next[0]!;
          setActiveTabId(fallback.id);
        }
        return next;
      });
    },
    [activeTabId],
  );

  const handleJumpSymbol = useCallback(
    (rawSym: string) => {
      const clean = sanitizeTickerSymbol(rawSym);
      if (!clean) return;
      updateActiveTab({ symbol: clean });
      setOpenMenu(null);
      setSymbolQuery('');
    },
    [updateActiveTab],
  );

  // Drag splitters for Right Dock & Bottom Dock
  const handleStartRightDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    activeDockDragCleanupRef.current?.();
    const startX = e.clientX;
    const startW = prefs.rightDockWidthPx;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(240, Math.min(440, startW - (ev.clientX - startX)));
      setPrefs((p) => ({ ...p, rightDockWidthPx: next }));
    };
    activeDockDragCleanupRef.current = attachDockResizeListeners({
      targetWindow: window,
      onMove,
      onCleanup: () => {
        activeDockDragCleanupRef.current = null;
      },
    });
  };

  const handleStartBottomDrag = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    e.preventDefault();
    activeDockDragCleanupRef.current?.();
    const startY = e.clientY;
    const startH = prefs.bottomDockHeightPx;
    const onMove = (ev: PointerEvent) => {
      const next = Math.max(120, Math.min(340, startH - (ev.clientY - startY)));
      setPrefs((p) => ({ ...p, bottomDockHeightPx: next }));
    };
    activeDockDragCleanupRef.current = attachDockResizeListeners({
      targetWindow: window,
      onMove,
      onCleanup: () => {
        activeDockDragCleanupRef.current = null;
      },
    });
  };

  // Close menus on outside Escape
  useEffect(() => {
    if (!openMenu) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpenMenu(null);
      }
    };
    window.addEventListener('keydown', onEsc);
    return () => window.removeEventListener('keydown', onEsc);
  }, [openMenu]);

  // Keyboard shortcuts for Drawing Rail tools (only when not typing in an input)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.target instanceof HTMLInputElement ||
        e.target instanceof HTMLTextAreaElement ||
        e.target instanceof HTMLSelectElement
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        handleUndoDrawing();
        return;
      }
      if (e.altKey && !e.metaKey && !e.ctrlKey) {
        const k = e.key.toLowerCase();
        if (k === 't') {
          e.preventDefault();
          setActiveTool('trendline');
        } else if (k === 'h') {
          e.preventDefault();
          setActiveTool('hline');
        } else if (k === 'c') {
          e.preventDefault();
          setActiveTool('channel');
        } else if (k === 'f') {
          e.preventDefault();
          setActiveTool('fib');
        } else if (k === 'r') {
          e.preventDefault();
          setActiveTool('rect');
        } else if (k === 'n') {
          e.preventDefault();
          setActiveTool('text');
        }
      } else if (!e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'm') {
        setMagnetEnabled((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleUndoDrawing]);

  const activeIndicatorCount = Object.values(prefs.indicators).filter(Boolean).length;
  const quickSymbolCandidates = useMemo(() => {
    const set = new Set<string>([
      ...watchlistSymbols,
      ...(snapshot?.optionPositions ?? []).map((p) => p.symbol),
      ...(snapshot?.equityPositions ?? []).map((p) => p.symbol),
      'SPY',
      'QQQ',
      'IWM',
      'SPX',
      'XSP',
      'NVDA',
      'TSLA',
      'AAPL',
    ]);
    const q = symbolQuery.trim().toUpperCase();
    return [...set].filter((s) => !q || s.includes(q)).slice(0, 14);
  }, [watchlistSymbols, snapshot?.optionPositions, snapshot?.equityPositions, symbolQuery]);

  const handleCancelOptionOrderAsync = useMemo(
    () =>
      onCancelOptionOrder
        ? async (id: string) => {
            await onCancelOptionOrder(id);
          }
        : undefined,
    [onCancelOptionOrder],
  );
  const handleCancelEquityOrderAsync = useMemo(
    () =>
      onCancelEquityOrder
        ? async (id: string) => {
            await onCancelEquityOrder(id);
          }
        : undefined,
    [onCancelEquityOrder],
  );
  const handleCancelTriggerAsync = useMemo(
    () =>
      onCancelTrigger
        ? async (id: string, cancelGroup?: boolean) => {
            await onCancelTrigger(id, cancelGroup);
          }
        : undefined,
    [onCancelTrigger],
  );
  const activeAccountNumber = snapshot?.activeAccountNumber ?? null;
  const isActiveAccountTradable = Boolean(
    snapshot?.accounts.find((a) => a.accountNumber === activeAccountNumber)?.agenticAllowed ?? true,
  );
  const equityMarketSession = snapshot?.equityMarketSession ?? null;
  const allOptionPositions = snapshot?.optionPositions;
  const allBrokerOrders = snapshot?.brokerOrders;
  const allEquityOrders = snapshot?.equityOrders;
  const allPriceTriggers = snapshot?.priceTriggers;
  const primaryOptionPosition = positionsForSymbol[0] ?? null;

  const chartTradeContext = useMemo<ChartTradeContext | null>(() => {
    if (!onSubmitEquityOrder && !onCreatePriceTrigger && !onSubmitOrder) return null;
    return {
      chartKind: 'underlying',
      symbol: currentSymbol,
      accountNumber: activeAccountNumber,
      isAccountTradable: isActiveAccountTradable,
      safetyMode,
      isLiveMode: Boolean(isLiveMode),
      isFrozenQuotes,
      equityMarketSession,
      equityPosition: equityPositionForSymbol,
      optionPosition: primaryOptionPosition,
      allOptionPositions: allOptionPositions ?? [],
      workingOptionOrders: allBrokerOrders ?? [],
      workingEquityOrders: allEquityOrders ?? [],
      priceTriggers: allPriceTriggers ?? [],
      onSubmitOrder,
      onWalkOrder,
      onCancelOrder: handleCancelOptionOrderAsync,
      onSubmitEquityOrder,
      onWalkEquityOrder,
      onCancelEquityOrder: handleCancelEquityOrderAsync,
      onCreatePriceTrigger,
      onMovePriceTrigger,
      onCancelPriceTrigger: handleCancelTriggerAsync,
      onToggleTradingMode,
    };
  }, [
    currentSymbol,
    activeAccountNumber,
    isActiveAccountTradable,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    equityMarketSession,
    equityPositionForSymbol,
    primaryOptionPosition,
    allOptionPositions,
    allBrokerOrders,
    allEquityOrders,
    allPriceTriggers,
    onSubmitOrder,
    onWalkOrder,
    handleCancelOptionOrderAsync,
    onSubmitEquityOrder,
    onWalkEquityOrder,
    handleCancelEquityOrderAsync,
    onCreatePriceTrigger,
    onMovePriceTrigger,
    handleCancelTriggerAsync,
    onToggleTradingMode,
  ]);

  return (
    <div
      data-testid="chart-workspace"
      className="flex-1 min-h-0 min-w-0 flex flex-col bg-[#111214] overflow-hidden select-none"
    >
      {/* Row 1: Multi-Tab Chart Workspace Strip + Main Chart Toolbar */}
      <div className="shrink-0 h-[34px] px-2 bg-[#141517] border-b border-white/[0.075] flex items-center justify-between gap-2 min-w-0">
        {/* Left: Symbol Picker + Multi-Tab Strip + Inline Timeframes */}
        <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto no-scrollbar">
          {/* Symbol Selector Pill */}
          <div className="relative shrink-0">
            <button
              type="button"
              data-testid="chart-symbol-picker-btn"
              onClick={() => setOpenMenu((m) => (m === 'symbol' ? null : 'symbol'))}
              className="h-6 px-2 rounded bg-[#1B1D21] hover:bg-white/[0.08] border border-white/[0.1] inline-flex items-center gap-1.5 font-mono-num text-xs font-bold text-[#F4F5F7]"
            >
              <TickerLogo symbol={currentSymbol} size={14} />
              <span>{currentSymbol}</span>
              <span className="text-[#9BA1AE] font-semibold tabular-nums">
                {liveSpotSubCents > 0 ? `$${formatSubCentsPlain(liveSpotSubCents)}` : '—'}
              </span>
              {liveChangePct != null && (
                <span
                  className={`text-compact font-semibold ${
                    liveChangePct >= 0 ? 'text-[#33B8AB]' : 'text-[#DE6E62]'
                  }`}
                >
                  {formatPct(liveChangePct, true, 2)}
                </span>
              )}
              <ChevronDown className="w-3 h-3 text-[#7A8190]" />
            </button>

            {openMenu === 'symbol' && (
              <div className="absolute left-0 top-[30px] z-50 w-56 rounded-md cockpit-elevated border border-white/[0.1] shadow-2xl p-2 space-y-1.5">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleJumpSymbol(symbolQuery);
                  }}
                  className="flex items-center gap-1"
                >
                  <Search className="w-3.5 h-3.5 text-[#7A8190] shrink-0" />
                  <input
                    type="text"
                    autoFocus
                    value={symbolQuery}
                    onChange={(e) => setSymbolQuery(e.target.value)}
                    placeholder="Type ticker & Enter…"
                    className="flex-1 min-w-0 h-6 bg-[#111214] border border-white/[0.1] rounded px-1.5 font-mono-num text-xs text-[#F4F5F7] uppercase focus:outline-none focus:border-[#26A69A]/50"
                  />
                </form>
                <div className="max-h-48 overflow-y-auto cockpit-scroll space-y-0.5">
                  {quickSymbolCandidates.map((sym) => (
                    <button
                      key={sym}
                      type="button"
                      onClick={() => handleJumpSymbol(sym)}
                      className={`w-full px-2 py-1 rounded text-left font-mono-num text-xs flex items-center justify-between ${
                        sym === currentSymbol
                          ? 'bg-[#26A69A]/18 text-[#4DC4B8] font-bold'
                          : 'text-[#C6CCD5] hover:bg-white/[0.06]'
                      }`}
                    >
                      <span className="inline-flex items-center gap-1.5">
                        <TickerLogo symbol={sym} size={13} />
                        <span>{sym}</span>
                      </span>
                      <span className="text-compact text-[#7A8190]">
                        {snapshot?.underlyingQuotes[sym]
                          ? `$${formatSubCentsPlain(snapshot.underlyingQuotes[sym]!)}`
                          : ''}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="w-px h-4 bg-white/[0.08] shrink-0" />

          {/* Multi-Tab Strip */}
          <div className="flex items-center gap-0.5 shrink-0" role="tablist" aria-label="Chart tabs">
            {tabs.map((tab) => {
              const active = tab.id === activeTab.id;
              return (
                <div
                  key={tab.id}
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTabId(tab.id)}
                  onMouseDown={(e) => {
                    if (e.button === 1 && tabs.length > 1) {
                      e.preventDefault();
                      handleCloseTab(tab.id);
                    }
                  }}
                  className={`group h-6 px-2 rounded text-compact font-mono-num inline-flex items-center gap-1 cursor-pointer transition-colors ${
                    active
                      ? 'bg-white/[0.11] text-[#F4F5F7] font-semibold'
                      : 'text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
                  }`}
                >
                  <span>
                    {tab.symbol} {tab.timeframe}
                  </span>
                  {tabs.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleCloseTab(tab.id);
                      }}
                      aria-label={`Close ${tab.symbol} tab`}
                      className="opacity-60 hover:opacity-100 hover:text-[#EDA199]"
                    >
                      <X className="w-2.5 h-2.5" />
                    </button>
                  )}
                </div>
              );
            })}
            {tabs.length < MAX_CHART_TABS && (
              <button
                type="button"
                data-testid="chart-add-tab-btn"
                onClick={handleAddTab}
                title="Open new chart tab"
                aria-label="Add chart tab"
                className="h-6 w-6 rounded text-[#8F95A0] hover:text-[#F4F5F7] hover:bg-white/[0.06] inline-flex items-center justify-center"
              >
                <Plus className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="w-px h-4 bg-white/[0.08] shrink-0" />

          {/* Laid-Out Inline Timeframe Pills (zero dropdown!) */}
          <div
            role="group"
            aria-label="Chart timeframe"
            className="inline-flex items-center gap-0.5 shrink-0"
          >
            {CHART_TIMEFRAMES.map((tf) => {
              const active = tf.id === activeTab.timeframe;
              return (
                <button
                  key={tf.id}
                  type="button"
                  aria-pressed={active}
                  data-testid={`chart-tf-${tf.id}`}
                  onClick={() => updateActiveTab({ timeframe: tf.id })}
                  className={`h-6 px-1.5 rounded font-mono-num text-compact transition-colors ${
                    active
                      ? 'bg-[#F4F5F7] text-[#141517] font-bold'
                      : 'text-[#8F95A0] hover:text-[#F4F5F7] hover:bg-white/[0.06] font-medium'
                  }`}
                >
                  {tf.label}
                </button>
              );
            })}
          </div>

          <div className="w-px h-4 bg-white/[0.08] shrink-0" />

          {/* Session Bounds (RTH | EXT | 24H) */}
          <div className="inline-flex items-center gap-0.5 shrink-0">
            {(
              [
                { id: 'regular' as const, label: 'RTH' },
                { id: 'extended' as const, label: 'EXT' },
                { id: '24_5' as const, label: '24H' },
              ]
            ).map((b) => (
              <button
                key={b.id}
                type="button"
                onClick={() => updateActiveTab({ bounds: b.id })}
                className={`h-6 px-1.5 rounded font-mono-num text-[10px] font-semibold transition-colors ${
                  activeTab.bounds === b.id
                    ? 'bg-white/[0.12] text-[#F4F5F7]'
                    : 'text-[#7A8190] hover:text-[#E8EAEE]'
                }`}
              >
                {b.label}
              </button>
            ))}
          </div>
        </div>

        {/* Right: Style, Indicators, Options/GEX, Trade Drawer, Panels */}
        <div className="flex items-center gap-1 shrink-0">
          {/* Chart Style Menu */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setOpenMenu((m) => (m === 'style' ? null : 'style'))}
              title="Chart style (Candles, Hollow, Area, Heikin-Ashi)"
              className="h-6 px-1.5 rounded border border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] text-[#C6CCD5] inline-flex items-center gap-1 text-compact font-mono-num"
            >
              <CandlestickChart className="w-3 h-3 text-[#26A69A]" />
              <span className="hidden xl:inline capitalize">
                {activeTab.chartStyle.replace('_', ' ')}
              </span>
            </button>
            {openMenu === 'style' && (
              <div className="absolute right-0 top-[30px] z-50 w-40 rounded-md cockpit-elevated border border-white/[0.1] shadow-2xl p-1 space-y-0.5">
                {(
                  [
                    { id: 'candles' as const, label: 'Candles' },
                    { id: 'hollow' as const, label: 'Hollow Candles' },
                    { id: 'heikin_ashi' as const, label: 'Heikin-Ashi' },
                    { id: 'area' as const, label: 'Area Line' },
                  ]
                ).map((s) => (
                  <button
                    key={s.id}
                    type="button"
                    onClick={() => {
                      updateActiveTab({ chartStyle: s.id });
                      setOpenMenu(null);
                    }}
                    className={`w-full px-2 py-1 rounded text-left font-mono-num text-xs ${
                      activeTab.chartStyle === s.id
                        ? 'bg-[#26A69A]/18 text-[#4DC4B8] font-semibold'
                        : 'text-[#C6CCD5] hover:bg-white/[0.06]'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Indicators Popover */}
          <div className="relative">
            <button
              type="button"
              data-testid="chart-indicators-btn"
              onClick={() => setOpenMenu((m) => (m === 'indicators' ? null : 'indicators'))}
              className={`h-6 px-2 rounded border inline-flex items-center gap-1 text-compact font-mono-num transition-colors ${
                openMenu === 'indicators'
                  ? 'border-[#26A69A]/45 bg-[#26A69A]/14 text-[#4DC4B8]'
                  : 'border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] text-[#C6CCD5]'
              }`}
            >
              <Activity className="w-3 h-3" />
              <span>Indicators</span>
              <span className="text-[10px] text-[#7A8190]">{activeIndicatorCount}</span>
            </button>
            {openMenu === 'indicators' && (
              <div className="absolute right-0 top-[30px] z-50 w-60 rounded-md cockpit-elevated border border-white/[0.1] shadow-2xl p-2.5 space-y-2 text-xs">
                <div className="text-2xs uppercase tracking-wider text-[#7A8190] font-semibold">
                  Price Overlays
                </div>
                <div className="grid grid-cols-2 gap-1">
                  {(
                    [
                      ['vwap', 'VWAP'],
                      ['ema9', 'EMA 9'],
                      ['ema20', 'EMA 20'],
                      ['ema50', 'EMA 50'],
                      ['ema200', 'EMA 200'],
                      ['sma50', 'SMA 50'],
                      ['bollinger', 'Bollinger (20,2)'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        setPrefs((p) => ({
                          ...p,
                          indicators: { ...p.indicators, [key]: !p.indicators[key] },
                        }))
                      }
                      className={`px-2 py-1 rounded border text-left font-mono-num text-compact transition-colors ${
                        prefs.indicators[key]
                          ? 'bg-[#26A69A]/16 border-[#26A69A]/40 text-[#4DC4B8] font-semibold'
                          : 'bg-[#181A1E] border-white/[0.07] text-[#9BA1AE] hover:text-[#F4F5F7]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="pt-1.5 border-t border-white/[0.07] text-2xs uppercase tracking-wider text-[#7A8190] font-semibold">
                  Sub-Panes
                </div>
                <div className="space-y-1">
                  {(
                    [
                      ['cvd', 'Est. CVD (OHLCV Bar Delta)'],
                      ['rsi', 'RSI (14)'],
                      ['macd', 'MACD (12, 26, 9)'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        setPrefs((p) => ({
                          ...p,
                          indicators: { ...p.indicators, [key]: !p.indicators[key] },
                        }))
                      }
                      className={`w-full px-2 py-1 rounded border text-left font-mono-num text-compact flex items-center justify-between transition-colors ${
                        prefs.indicators[key]
                          ? 'bg-[#26A69A]/16 border-[#26A69A]/40 text-[#4DC4B8] font-semibold'
                          : 'bg-[#181A1E] border-white/[0.07] text-[#9BA1AE] hover:text-[#F4F5F7]'
                      }`}
                    >
                      <span>{label}</span>
                      <span>{prefs.indicators[key] ? 'ON' : 'OFF'}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Options / GEX Profile Popover */}
          <div className="relative">
            <button
              type="button"
              data-testid="chart-gex-btn"
              onClick={() => setOpenMenu((m) => (m === 'gex' ? null : 'gex'))}
              className={`h-6 px-2 rounded border inline-flex items-center gap-1 text-compact font-mono-num transition-colors ${
                prefs.gexOptions.enabled
                  ? 'border-[#26A69A]/40 bg-[#26A69A]/14 text-[#4DC4B8] font-semibold'
                  : 'border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] text-[#C6CCD5]'
              }`}
            >
              <BarChart3 className="w-3 h-3" />
              <span>Options</span>
              {gexLoading && <RefreshCw className="w-2.5 h-2.5 animate-spin" />}
            </button>
            {openMenu === 'gex' && (
              <div className="absolute right-0 top-[30px] z-50 w-64 rounded-md cockpit-elevated border border-white/[0.1] shadow-2xl p-2.5 space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-display font-semibold text-[#F4F5F7]">
                    GEX Profile (RH Chain)
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      setPrefs((p) => ({
                        ...p,
                        gexOptions: { ...p.gexOptions, enabled: !p.gexOptions.enabled },
                      }))
                    }
                    className={`px-2 py-0.5 rounded font-mono-num text-2xs font-bold ${
                      prefs.gexOptions.enabled
                        ? 'bg-[#26A69A] text-[#111214]'
                        : 'bg-white/[0.08] text-[#9BA1AE]'
                    }`}
                  >
                    {prefs.gexOptions.enabled ? 'ON' : 'OFF'}
                  </button>
                </div>

                <div className="space-y-1">
                  <div className="text-2xs uppercase tracking-wider text-[#7A8190] font-semibold">
                    Expirations Included
                  </div>
                  <div className="grid grid-cols-4 gap-1">
                    {[1, 2, 3, 4].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setPrefs((p) => ({ ...p, gexExpirations: n }))}
                        className={`h-6 rounded font-mono-num text-compact font-semibold ${
                          prefs.gexExpirations === n
                            ? 'bg-[#F4F5F7] text-[#141517]'
                            : 'bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-[#F4F5F7]'
                        }`}
                      >
                        {n === 1 ? '1 Exp' : `${n} Exp`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-1 pt-1 border-t border-white/[0.07]">
                  {(
                    [
                      ['showBars', 'GEX Bars'],
                      ['showCallWall', 'Call Wall'],
                      ['showPutWall', 'Put Wall'],
                      ['showGammaFlip', 'Gamma Flip'],
                      ['showMaxPain', 'Max Pain'],
                      ['showTopOi', 'Top OI ★'],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() =>
                        setPrefs((p) => ({
                          ...p,
                          gexOptions: { ...p.gexOptions, [key]: !p.gexOptions[key] },
                        }))
                      }
                      className={`px-2 py-1 rounded border text-left font-mono-num text-compact ${
                        prefs.gexOptions[key]
                          ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#4DC4B8]'
                          : 'bg-[#181A1E] border-white/[0.07] text-[#8F95A0]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Refresh Candles & GEX */}
          <button
            type="button"
            onClick={() => setRefreshNonce((n) => n + 1)}
            title="Refresh candles and GEX profile"
            aria-label="Refresh chart data"
            className="h-6 w-6 rounded border border-white/[0.08] bg-[#1B1D21] hover:bg-white/[0.07] text-[#9BA1AE] hover:text-[#F4F5F7] inline-flex items-center justify-center"
          >
            <RefreshCw className={`w-3 h-3 ${isLoadingBars ? 'animate-spin text-[#26A69A]' : ''}`} />
          </button>

          {/* Trade Slide-Over Trigger */}
          {renderTradeDrawer && (
            <button
              type="button"
              data-testid="chart-trade-btn"
              onClick={() => {
                setTradeDrawer((cur) => {
                  if (cur) return null;
                  if (activeChain?.symbol.toUpperCase() !== currentSymbol) {
                    onSelectSymbol(currentSymbol);
                  }
                  tradeDrawerSeqRef.current += 1;
                  return {
                    symbol: currentSymbol,
                    assetClass: 'option',
                    seq: tradeDrawerSeqRef.current,
                  };
                });
              }}
              className={`h-6 px-2.5 rounded font-display text-compact font-bold inline-flex items-center gap-1 transition-colors ${
                tradeDrawer
                  ? 'bg-[#26A69A] text-[#111214]'
                  : 'bg-[#F4F5F7] hover:bg-white text-[#141517]'
              }`}
            >
              <Zap className="w-3 h-3" />
              <span>Trade</span>
            </button>
          )}

          {/* Panel Visibility Toggles */}
          <button
            type="button"
            data-testid="chart-toggle-right-dock"
            aria-pressed={prefs.rightDockOpen}
            onClick={() => setPrefs((p) => ({ ...p, rightDockOpen: !p.rightDockOpen }))}
            title="Toggle Orderbook & Tape right panel"
            className={`h-6 w-6 rounded border inline-flex items-center justify-center transition-colors ${
              prefs.rightDockOpen
                ? 'border-[#26A69A]/40 bg-[#26A69A]/14 text-[#4DC4B8]'
                : 'border-white/[0.08] bg-[#1B1D21] text-[#8F95A0] hover:text-[#F4F5F7]'
            }`}
          >
            <PanelRight className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            data-testid="chart-toggle-bottom-dock"
            aria-pressed={prefs.bottomDockOpen}
            onClick={() => setPrefs((p) => ({ ...p, bottomDockOpen: !p.bottomDockOpen }))}
            title="Toggle Positions & Orders bottom dock"
            className={`h-6 w-6 rounded border inline-flex items-center justify-center transition-colors ${
              prefs.bottomDockOpen
                ? 'border-[#26A69A]/40 bg-[#26A69A]/14 text-[#4DC4B8]'
                : 'border-white/[0.08] bg-[#1B1D21] text-[#8F95A0] hover:text-[#F4F5F7]'
            }`}
          >
            <PanelBottom className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Row 2: Main Body (Drawing Rail | Multi-Pane Canvas | Right Dock) + Bottom Dock */}
      <div className="relative flex-1 min-h-0 flex flex-col overflow-hidden">
        <div className="flex-1 min-h-0 flex overflow-hidden">
          {/* Left 38px Drawing Toolbar */}
          <ChartDrawingRail
            activeTool={activeTool}
            onSelectTool={setActiveTool}
            magnetEnabled={magnetEnabled}
            onToggleMagnet={() => setMagnetEnabled((v) => !v)}
            locked={drawingsLocked}
            onToggleLock={() => setDrawingsLocked((v) => !v)}
            drawingsVisible={drawingsVisible}
            onToggleVisible={() => setDrawingsVisible((v) => !v)}
            canUndo={undoStack.length > 0}
            onUndo={handleUndoDrawing}
            drawingCount={drawings.length}
            onClearAll={handleClearAllDrawings}
            selectedHLinePrice={selectedHLinePrice}
            onArmTriggerAtPrice={
              onArmTriggerAtPrice ? (price) => onArmTriggerAtPrice(currentSymbol, price) : undefined
            }
            isPaper={isPaper}
          />

          {/* Center Multi-Pane Hero Canvas */}
          <ChartCanvas
            symbol={currentSymbol}
            timeframeLabel={activeTfSpec.label}
            interval={activeTfSpec.fetchInterval}
            barDurationSec={activeTfSpec.barDurationSec}
            bounds={activeTab.bounds}
            chartStyle={activeTab.chartStyle}
            bars={bars}
            liveSpotSubCents={liveSpotSubCents}
            changePct={liveChangePct}
            isLoading={isLoadingBars}
            errorMessage={barsError}
            sessionLabel={snapshot?.marketSessionLabel ?? 'LIVE'}
            indicators={prefs.indicators}
            onToggleIndicator={(key) =>
              setPrefs((p) => ({
                ...p,
                indicators: { ...p.indicators, [key]: !p.indicators[key] },
              }))
            }
            gexProfile={scopedGexProfile}
            gexOptions={prefs.gexOptions}
            onToggleGex={() =>
              setPrefs((p) => ({
                ...p,
                gexOptions: { ...p.gexOptions, enabled: !p.gexOptions.enabled },
              }))
            }
            drawings={drawings}
            activeTool={activeTool}
            magnetEnabled={magnetEnabled}
            drawingsLocked={drawingsLocked}
            drawingsVisible={drawingsVisible}
            selectedDrawingId={selectedDrawingId}
            onSelectDrawing={setSelectedDrawingId}
            onAddDrawing={handleAddDrawing}
            onUpdateDrawing={handleUpdateDrawing}
            onDeleteDrawing={handleDeleteDrawing}
            onFinishDrawingTool={() => setActiveTool('cursor')}
            positionsForSymbol={positionsForSymbol}
            equityPositionForSymbol={equityPositionForSymbol}
            workingOrdersForSymbol={workingOrdersForSymbol}
            triggersForSymbol={triggersForSymbol}
            chartTradeContext={chartTradeContext}
            onRefresh={() => setRefreshNonce((n) => n + 1)}
          />

          {/* Resizable Right Dock (Orderbook + Tape/Heatmap/Chain) */}
          {prefs.rightDockOpen && (
            <>
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="Resize Orderbook and Tape panel"
                onPointerDown={handleStartRightDrag}
                className="w-[4px] shrink-0 cursor-col-resize bg-[#141517] hover:bg-[#26A69A]/50 border-l border-white/[0.07] transition-colors touch-none"
              />
              <div
                style={{ width: `${prefs.rightDockWidthPx}px` }}
                className="shrink-0 min-h-0 flex flex-col overflow-hidden"
              >
                <ChartRightDock
                  symbol={currentSymbol}
                  spotSubCents={liveSpotSubCents}
                  changePct={liveChangePct}
                  snapshot={snapshot}
                  activeChain={activeChain}
                  isFrozenQuotes={isFrozenQuotes}
                  flowBuckets={flowBuckets}
                  liveTapePrints={liveTapePrints}
                  onSelectContract={(quote, side) => {
                    onSelectContractFromChart?.(quote, side);
                    tradeDrawerSeqRef.current += 1;
                    setTradeDrawer({
                      symbol: currentSymbol,
                      assetClass: 'option',
                      seq: tradeDrawerSeqRef.current,
                    });
                  }}
                  onOpenTradeDrawer={(assetClass, limitPriceDollars, side) => {
                    onSelectSymbol(currentSymbol);
                    tradeDrawerSeqRef.current += 1;
                    setTradeDrawer({
                      symbol: currentSymbol,
                      assetClass,
                      limitPriceDollars,
                      side,
                      seq: tradeDrawerSeqRef.current,
                    });
                  }}
                  onClose={() => setPrefs((p) => ({ ...p, rightDockOpen: false }))}
                  onLoadChain={(sym) => onSelectSymbol(sym)}
                />
              </div>
            </>
          )}
        </div>

        {/* Bottom Resizable Execution Dock */}
        {prefs.bottomDockOpen ? (
          <>
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize bottom positions and orders dock"
              onPointerDown={handleStartBottomDrag}
              className="h-[4px] shrink-0 cursor-row-resize bg-[#141517] hover:bg-[#26A69A]/50 border-t border-white/[0.07] transition-colors touch-none"
            />
            <div
              style={{ height: `${prefs.bottomDockHeightPx}px` }}
              className="shrink-0 min-w-0 flex flex-col overflow-hidden"
            >
              <ChartBottomDock
                snapshot={snapshot}
                safetyMode={safetyMode}
                isLiveMode={isLiveMode}
                isFrozenQuotes={isFrozenQuotes}
                isFlatteningAll={isFlatteningAll}
                flatteningOptionIds={flatteningOptionIds}
                flattenLockedOptionIds={flattenLockedOptionIds}
                onSelectSymbol={(sym) => handleJumpSymbol(sym)}
                onSelectContract={(optionId, sym) => {
                  const cleanSym = sanitizeTickerSymbol(sym) || currentSymbol;
                  handleJumpSymbol(sym);
                  onSelectContractById?.(optionId, sym);
                  tradeDrawerSeqRef.current += 1;
                  setTradeDrawer({
                    symbol: cleanSym,
                    assetClass: 'option',
                    seq: tradeDrawerSeqRef.current,
                  });
                }}
                onCancelOptionOrder={onCancelOptionOrder}
                onCancelEquityOrder={onCancelEquityOrder}
                onCancelTrigger={onCancelTrigger}
                onFlattenOption={onFlattenOption}
                onCollapse={() => setPrefs((p) => ({ ...p, bottomDockOpen: false }))}
              />
            </div>
          </>
        ) : (
          <div className="h-[24px] shrink-0 px-2.5 bg-[#141517] border-t border-white/[0.07] flex items-center justify-between text-2xs font-mono-num text-[#8F95A0]">
            <button
              type="button"
              onClick={() => setPrefs((p) => ({ ...p, bottomDockOpen: true }))}
              className="inline-flex items-center gap-1 hover:text-[#F4F5F7]"
            >
              <ChevronUp className="w-3 h-3" />
              <SlidersHorizontal className="w-3 h-3" />
              <span>Balances · Positions · Orders · Triggers</span>
            </button>
            <span className="inline-flex items-center gap-1.5 text-[#686F7B]">
              <Layers className="w-3 h-3" />
              <span>{snapshot?.isSimServer ? 'SIM' : 'LIVE'}</span>
            </span>
          </div>
        )}

        {/* Quick Trade Slide-Over Drawer (reuses Desk Options/Shares Ticket!) */}
        {tradeDrawer && renderTradeDrawer && (
          <div
            data-testid="chart-trade-drawer"
            className="absolute top-2 right-2 bottom-2 z-30 w-[340px] max-w-[calc(100vw-16px)] rounded-md shadow-2xl border border-white/[0.12] bg-[#141517] overflow-hidden flex flex-col"
          >
            {renderTradeDrawer({
              ...resolveTradeDrawerProps(tradeDrawer, currentSymbol),
              onClose: () => setTradeDrawer(null),
            })}
          </div>
        )}
      </div>
    </div>
  );
};
ChartWorkspace.displayName = 'ChartWorkspace';
