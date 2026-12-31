import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  BaselineSeries,
  CandlestickSeries,
  ColorType,
  createChart,
  createTextWatermark,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type LineData,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  SUBCENTS_PER_DOLLAR,
  type BrokerOrder,
  type EquityBrokerOrder,
  type EquityPosition,
  type GexProfileResponse,
  type OptionPosition,
  type PriceTrigger,
} from '@better-robinhood/shared';
import { Eye, EyeOff, RefreshCw, X } from 'lucide-react';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import {
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import {
  computeBollingerBands,
  computeEstimatedCvd,
  computeHeikinAshi,
} from '../lib/chartIndicators';
import {
  DrawingsPrimitive,
  hitTestDrawing,
  type DrawingHitHandle,
  type MeasureDraft,
} from '../lib/chartPrimitives/DrawingsPrimitive';
import {
  GexProfilePrimitive,
  type GexOverlayOptions,
} from '../lib/chartPrimitives/GexProfilePrimitive';
import {
  snapPriceToBarOhlc,
  type ChartDrawing,
  type DrawingPoint,
  type DrawingToolId,
} from '../lib/chartPrimitives/drawingsStorage';
import {
  computeEma,
  computeIntradayVwap,
  computeMacd,
  computeRsi,
  computeSma,
  sanitizeCandleBars,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
} from '../lib/chartsAndAnalytics';
import {
  attachChartWheelInteractions,
  canMutateLiveCandle,
  computePreservedLogicalRangeAfterSetData,
  EXCLUDE_FROM_PRICE_AUTOSCALE,
  getEasternChartTimeOptions,
  getEasternTzAbbrev,
  getLiveRolloverBucketSec,
  getOpenMarketChartPalette,
  getYtdStartTimeSec,
  isTickInCandleBucket,
} from '../lib/chartUtils';
import { isHigherTimeframeInterval } from '../lib/chartTimeframes';
import { formatCompactDollars, formatPct, formatSubCentsPlain } from '../utils/format';
import { TickerLogo } from './TickerLogo';
import { ChartOrderOverlay, type ChartTradeContext } from './ChartOrderOverlay';

export type ChartSeriesStyle = 'candles' | 'hollow' | 'area' | 'heikin_ashi';
export type ChartScaleMode = 'normal' | 'log' | 'percent';

export interface ChartIndicatorConfig {
  vwap: boolean;
  ema9: boolean;
  ema20: boolean;
  ema50: boolean;
  ema200: boolean;
  sma50: boolean;
  bollinger: boolean;
  cvd: boolean;
  rsi: boolean;
  macd: boolean;
}

export const DEFAULT_CHART_INDICATORS: ChartIndicatorConfig = {
  vwap: true,
  ema9: false,
  ema20: true,
  ema50: false,
  ema200: false,
  sma50: false,
  bollinger: false,
  cvd: true,
  rsi: false,
  macd: false,
};

export interface ChartCanvasProps {
  symbol: string;
  timeframeLabel: string;
  interval: ChartInterval;
  barDurationSec?: number;
  bounds: ChartBounds;
  chartStyle: ChartSeriesStyle;
  bars: readonly CandleBar[];
  liveSpotSubCents: number | null;
  changePct: number | null;
  isLoading: boolean;
  errorMessage: string | null;
  sessionLabel: string;
  indicators: ChartIndicatorConfig;
  onToggleIndicator: (key: keyof ChartIndicatorConfig) => void;
  gexProfile: GexProfileResponse | null;
  gexOptions: GexOverlayOptions;
  onToggleGex: () => void;
  drawings: readonly ChartDrawing[];
  activeTool: DrawingToolId;
  magnetEnabled: boolean;
  drawingsLocked: boolean;
  drawingsVisible: boolean;
  selectedDrawingId: string | null;
  onSelectDrawing: (id: string | null) => void;
  onAddDrawing: (drawing: ChartDrawing) => void;
  onUpdateDrawing: (drawing: ChartDrawing) => void;
  onDeleteDrawing: (id: string) => void;
  onFinishDrawingTool: () => void;
  positionsForSymbol: readonly OptionPosition[];
  equityPositionForSymbol: EquityPosition | null;
  workingOrdersForSymbol: readonly (BrokerOrder | EquityBrokerOrder)[];
  triggersForSymbol: readonly PriceTrigger[];
  chartTradeContext?: ChartTradeContext | null;
  onRefresh: () => void;
}

interface HoverReadout {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  changePct: number;
}

const INTERVAL_DURATION_SEC: Record<ChartInterval, number> = {
  '15second': 15,
  '30second': 30,
  minute: 60,
  '5minute': 300,
  '10minute': 600,
  '15minute': 900,
  '30minute': 1800,
  hour: 3600,
  '4hour': 14400,
  day: 86400,
  week: 604800,
  month: 2592000,
};

function formatVolumeCompact(vol: number): string {
  if (!Number.isFinite(vol) || vol <= 0) return '0';
  if (vol >= 1_000_000_000) return `${(vol / 1_000_000_000).toFixed(2)}B`;
  if (vol >= 1_000_000) return `${(vol / 1_000_000).toFixed(2)}M`;
  if (vol >= 1_000) return `${(vol / 1_000).toFixed(1)}K`;
  return String(Math.round(vol));
}

function formatGexShort(dollars: number): string {
  const sign = dollars < 0 ? '-' : '+';
  const abs = Math.abs(dollars);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${Math.round(abs)}`;
}

function formatCountdown(remainingSec: number): string {
  const clamped = Math.max(0, Math.floor(remainingSec));
  const hrs = Math.floor(clamped / 3600);
  const mins = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function resolveEffectiveBarStepSec(
  interval: ChartInterval,
  barDurationSec?: number,
): number {
  if (typeof barDurationSec === 'number' && Number.isFinite(barDurationSec) && barDurationSec > 0) {
    return barDurationSec;
  }
  return INTERVAL_DURATION_SEC[interval] ?? 300;
}

export function computeBarCountdownLabel(params: {
  interval: ChartInterval;
  barDurationSec?: number;
  lastBarTimeSec: number | null;
  nowSec: number;
}): string {
  const { interval, barDurationSec, lastBarTimeSec, nowSec } = params;
  if (!barDurationSec && (interval === 'day' || interval === 'week' || interval === 'month')) {
    return '';
  }
  const stepSec = resolveEffectiveBarStepSec(interval, barDurationSec);
  const bucketStart =
    lastBarTimeSec && lastBarTimeSec > 0 && nowSec < lastBarTimeSec + stepSec
      ? lastBarTimeSec
      : Math.floor(nowSec / stepSec) * stepSec;
  const remaining = bucketStart + stepSec - nowSec;
  return formatCountdown(remaining);
}

export interface LiveCandleTickResult {
  bar: CandleBar;
  rolledOver: boolean;
}

export function applyLiveSpotTickToBar(params: {
  prevBar: CandleBar;
  spot: number;
  interval: ChartInterval;
  barDurationSec?: number;
  nowMs: number;
}): LiveCandleTickResult | null {
  const { prevBar, spot, interval, barDurationSec, nowMs } = params;
  if (!Number.isFinite(spot) || spot <= 0) return null;

  if (isTickInCandleBucket(prevBar.timeSec, interval, nowMs, barDurationSec)) {
    return {
      rolledOver: false,
      bar: {
        ...prevBar,
        high: Math.max(prevBar.high, spot),
        low: Math.min(prevBar.low, spot),
        close: spot,
      },
    };
  }

  const rolloverSec = getLiveRolloverBucketSec(
    prevBar.timeSec,
    interval,
    nowMs,
    barDurationSec,
  );
  if (rolloverSec !== null && rolloverSec > prevBar.timeSec) {
    return {
      rolledOver: true,
      bar: {
        timeSec: rolloverSec,
        open: spot,
        high: spot,
        low: spot,
        close: spot,
        volume: 0,
      },
    };
  }

  return null;
}

export function computeActiveHudReadout(params: {
  hoverReadout: HoverReadout | null;
  latestBar: CandleBar | null;
  liveLastBar: CandleBar | null;
  liveSpotSubCents: number | null;
  changePct: number | null;
}): HoverReadout | null {
  if (params.hoverReadout) return params.hoverReadout;
  if (!params.latestBar) return null;
  const bar =
    params.liveLastBar && params.liveLastBar.timeSec >= params.latestBar.timeSec
      ? params.liveLastBar
      : params.latestBar;
  const spot =
    params.liveSpotSubCents && params.liveSpotSubCents > 0
      ? params.liveSpotSubCents / SUBCENTS_PER_DOLLAR
      : null;
  const close = spot !== null && Number.isFinite(spot) ? spot : bar.close;
  const high = Math.max(bar.high, close);
  const low = Math.min(bar.low, close);
  return {
    open: bar.open,
    high,
    low,
    close,
    volume: bar.volume,
    changePct: params.changePct ?? (bar.open > 0 ? ((close - bar.open) / bar.open) * 100 : 0),
  };
}

export interface TriggerPriceLineSpec {
  price: number;
  tag: 'TRL' | 'ENTRY BUY' | 'ENTRY SELL' | 'TP' | 'SL';
  title: string;
  color: string;
}

export function classifyTriggerPriceLine(params: {
  trigger: PriceTrigger;
  matchedPosition: OptionPosition | undefined;
  isPaper: boolean;
  privacyMode?: boolean;
}): TriggerPriceLineSpec | null {
  const { trigger: trig, matchedPosition, isPaper, privacyMode = false } = params;
  if (trig.priceBasis === 'OPTION_MARK' || trig.targetUnderlyingSubCents <= 0) {
    return null;
  }
  const price = trig.targetUnderlyingSubCents / SUBCENTS_PER_DOLLAR;
  if (!Number.isFinite(price) || price <= 0) return null;

  const isTrail = trig.trailOffsetSubCents != null || trig.trailPercentBps != null;
  const isEntryBuy = trig.triggerRole === 'ENTRY_BUY';
  const isEntrySell = trig.triggerRole === 'ENTRY_SELL';
  const isEntry = isEntryBuy || isEntrySell;
  const bullishExposure = matchedPosition
    ? (matchedPosition.positionType === 'long' && matchedPosition.optionType === 'call') ||
      (matchedPosition.positionType === 'short' && matchedPosition.optionType === 'put')
    : true;
  const isTp =
    !isEntry && !isTrail && (bullishExposure ? trig.condition === 'GTE' : trig.condition === 'LTE');
  const op = trig.condition === 'GTE' ? '≥' : '≤';
  const tag: TriggerPriceLineSpec['tag'] = isTrail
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
  const label = privacyMode ? redactSensitiveMessage(trig.contractLabel) : trig.contractLabel;
  return {
    price,
    tag,
    title: `${tag} ${op} ${label}`,
    color,
  };
}

const BarCountdownBadge: React.FC<{
  interval: ChartInterval;
  barDurationSec?: number;
  lastBarTimeSec: number | null;
  isPaper: boolean;
}> = React.memo(({ interval, barDurationSec, lastBarTimeSec, isPaper }) => {
  const [label, setLabel] = useState<string>('');

  useEffect(() => {
    if (!barDurationSec && (interval === 'day' || interval === 'week' || interval === 'month')) {
      setLabel('');
      return;
    }
    const update = () => {
      const nowSec = Math.floor(Date.now() / 1000);
      setLabel(
        computeBarCountdownLabel({
          interval,
          barDurationSec,
          lastBarTimeSec,
          nowSec,
        }),
      );
    };
    update();
    const id = window.setInterval(update, 1_000);
    return () => window.clearInterval(id);
  }, [interval, barDurationSec, lastBarTimeSec]);

  if (!label) return null;
  return (
    <span
      data-testid="chart-bar-countdown"
      title="Time remaining in active candle"
      className={`px-1.5 py-0.5 rounded-[3px] font-mono-num text-[10px] font-semibold tabular-nums border ${
        isPaper
          ? 'bg-[#ECE6D8] border-[#D8D0C0] text-[#3E4552]'
          : 'bg-[#1B1D21]/90 border-white/[0.1] text-[#9BA1AE]'
      }`}
    >
      {label}
    </span>
  );
});
BarCountdownBadge.displayName = 'BarCountdownBadge';

function makeDrawingId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `drw-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const DEFAULT_DRAWING_COLOR = '#26A69A';
const HLINE_DRAWING_COLOR = '#D4A14B';
const FIB_DRAWING_COLOR = '#60A5FA';

type RangePresetId = '1D' | '5D' | '1M' | '3M' | 'YTD' | '1Y' | 'ALL';

const RANGE_PRESETS: readonly { id: RangePresetId; label: string; seconds: number | null }[] = [
  { id: '1D', label: '1D', seconds: 86_400 },
  { id: '5D', label: '5D', seconds: 5 * 86_400 },
  { id: '1M', label: '1M', seconds: 30 * 86_400 },
  { id: '3M', label: '3M', seconds: 90 * 86_400 },
  { id: 'YTD', label: 'YTD', seconds: null },
  { id: '1Y', label: '1Y', seconds: 365 * 86_400 },
  { id: 'ALL', label: 'All', seconds: null },
];

export const ChartCanvas: React.FC<ChartCanvasProps> = React.memo(
  ({
    symbol,
    timeframeLabel,
    interval,
    barDurationSec,
    bounds,
    chartStyle,
    bars,
    liveSpotSubCents,
    changePct,
    isLoading,
    errorMessage,
    sessionLabel,
    indicators,
    onToggleIndicator,
    gexProfile,
    gexOptions,
    onToggleGex,
    drawings,
    activeTool,
    magnetEnabled,
    drawingsLocked,
    drawingsVisible,
    selectedDrawingId,
    onSelectDrawing,
    onAddDrawing,
    onUpdateDrawing,
    onDeleteDrawing,
    onFinishDrawingTool,
    positionsForSymbol,
    equityPositionForSymbol,
    workingOrdersForSymbol,
    triggersForSymbol,
    chartTradeContext,
    onRefresh,
  }) => {
    const isPaper = useIsPaperTheme();
    const privacyMode = usePrivacyMode();
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [chartEpoch, setChartEpoch] = useState(0);
    const [orderPickMode, setOrderPickMode] = useState(false);
    const chartRef = useRef<IChartApi | null>(null);
    const mainSeriesRef = useRef<ISeriesApi<'Candlestick' | 'Area'> | null>(null);
    const getMainPriceSeries = useCallback(
      () => mainSeriesRef.current as ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> | null,
      [],
    );
    const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
    const gexPrimitiveRef = useRef<GexProfilePrimitive | null>(null);
    const drawingsPrimitiveRef = useRef<DrawingsPrimitive | null>(null);
    const overlayLinesRef = useRef<Map<string, ISeriesApi<'Line'>>>(new Map());
    const priceLinesRef = useRef<IPriceLine[]>([]);
    const subPaneSeriesRef = useRef<{
      cvd?: ISeriesApi<'Baseline'>;
      cvdSignal?: ISeriesApi<'Line'>;
      rsi?: ISeriesApi<'Line'>;
      macdLine?: ISeriesApi<'Line'>;
      macdSignal?: ISeriesApi<'Line'>;
      macdHist?: ISeriesApi<'Histogram'>;
    }>({});

    const [scaleMode, setScaleMode] = useState<ChartScaleMode>('normal');
    const [autoScale, setAutoScale] = useState(true);
    const [hoverReadout, setHoverReadout] = useState<HoverReadout | null>(null);
    const [hudIndicatorsCollapsed, setHudIndicatorsCollapsed] = useState(false);
    const [pendingTextPoint, setPendingTextPoint] = useState<{
      point: DrawingPoint;
      x: number;
      y: number;
    } | null>(null);
    const [textDraftValue, setTextDraftValue] = useState('');

    // Refs for interactive drawing state (zero re-renders during pointer move!)
    const activeToolRef = useRef(activeTool);
    activeToolRef.current = activeTool;
    const magnetRef = useRef(magnetEnabled);
    magnetRef.current = magnetEnabled;
    const lockedRef = useRef(drawingsLocked);
    lockedRef.current = drawingsLocked;
    const visibleRef = useRef(drawingsVisible);
    visibleRef.current = drawingsVisible;
    const drawingsRef = useRef(drawings);
    drawingsRef.current = drawings;
    const selectedIdRef = useRef(selectedDrawingId);
    selectedIdRef.current = selectedDrawingId;
    const symbolRef = useRef(symbol);
    symbolRef.current = symbol;
    const isPaperRef = useRef(isPaper);
    isPaperRef.current = isPaper;

    const draftAnchorRef = useRef<DrawingPoint[]>([]);
    const draftDrawingRef = useRef<ChartDrawing | null>(null);
    const measureDraftRef = useRef<MeasureDraft | null>(null);
    const dragEditRef = useRef<{
      drawing: ChartDrawing;
      handle: DrawingHitHandle;
      startPoint: DrawingPoint;
    } | null>(null);

    const sanitizedBars = useMemo(() => sanitizeCandleBars(bars), [bars]);
    const displayBars = useMemo(
      () => (chartStyle === 'heikin_ashi' ? computeHeikinAshi(sanitizedBars) : sanitizedBars),
      [chartStyle, sanitizedBars],
    );
    const barsByTimeRef = useRef<Map<number, CandleBar>>(new Map());
    const displayBarsRef = useRef<readonly CandleBar[]>(displayBars);
    displayBarsRef.current = displayBars;
    const currentScopeKey = `${symbol}:${interval}:${barDurationSec ?? ''}:${bounds}:${chartStyle}`;
    const liveLastBarRef = useRef<{ scopeKey: string; bar: CandleBar } | null>(null);
    const [liveLastBarState, setLiveLastBarState] = useState<{
      scopeKey: string;
      bar: CandleBar;
    } | null>(null);
    const scopedLiveLastBar =
      liveLastBarState && liveLastBarState.scopeKey === currentScopeKey
        ? liveLastBarState.bar
        : null;

    useEffect(() => {
      const m = new Map<number, CandleBar>();
      for (const b of displayBars) m.set(b.timeSec, b);
      barsByTimeRef.current = m;
    }, [displayBars]);

    const cvdData = useMemo(
      () => (indicators.cvd ? computeEstimatedCvd(sanitizedBars, 14) : null),
      [indicators.cvd, sanitizedBars],
    );

    const prevSymbolIntervalKeyRef = useRef<string>('');
    const prevBarsCountRef = useRef<number>(0);
    const prevFirstBarTimeRef = useRef<number | null>(null);

    const syncDrawingsPrimitive = useCallback(() => {
      drawingsPrimitiveRef.current?.setState({
        drawings: drawingsRef.current,
        draftDrawing: draftDrawingRef.current,
        measureDraft: measureDraftRef.current,
        selectedDrawingId: selectedIdRef.current,
        visible: visibleRef.current,
        isPaper: isPaperRef.current,
      });
    }, []);

    // Helper: convert mouse coordinates to chart (timeSec, price), honoring Magnet OHLC snap
    const resolveChartPoint = useCallback((clientX: number, clientY: number): DrawingPoint | null => {
      const el = containerRef.current;
      const chart = chartRef.current;
      const series = mainSeriesRef.current;
      if (!el || !chart || !series) return null;
      const rect = el.getBoundingClientRect();
      const localX = clientX - rect.left;
      const localY = clientY - rect.top;
      const priceVal = series.coordinateToPrice(localY);
      if (priceVal === null || !Number.isFinite(priceVal)) return null;

      let timeSec: number | null = null;
      const rawTime = chart.timeScale().coordinateToTime(localX);
      if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
        timeSec = rawTime;
      } else {
        const logical = chart.timeScale().coordinateToLogical(localX);
        const allBars = displayBarsRef.current;
        if (logical !== null && allBars.length >= 2) {
          const idx = Math.round(logical);
          if (idx >= 0 && idx < allBars.length) {
            timeSec = allBars[idx]!.timeSec;
          } else {
            const last = allBars[allBars.length - 1]!;
            const step =
              allBars[allBars.length - 1]!.timeSec - allBars[allBars.length - 2]!.timeSec ||
              resolveEffectiveBarStepSec(interval, barDurationSec);
            timeSec = last.timeSec + (idx - (allBars.length - 1)) * step;
          }
        }
      }
      if (timeSec === null) {
        if (activeToolRef.current === 'hline') {
          timeSec = Math.floor(Date.now() / 1000);
        } else {
          return null;
        }
      }

      let finalPrice = Number(priceVal);
      if (magnetRef.current) {
        const bar = barsByTimeRef.current.get(timeSec);
        if (bar) {
          finalPrice = snapPriceToBarOhlc(finalPrice, bar);
        }
      }
      return { timeSec, price: finalPrice };
    }, [interval, barDurationSec]);

    // Build / rebuild chart whenever theme, series style, or sub-pane configuration changes
    const subPaneSignature = `${indicators.cvd ? '1' : '0'}:${indicators.rsi ? '1' : '0'}:${indicators.macd ? '1' : '0'}`;

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      const palette = getOpenMarketChartPalette(isPaper);
      const easternTimeOpts = getEasternChartTimeOptions({
        isInterday: isHigherTimeframeInterval(interval),
        secondsVisible: interval === '15second' || interval === '30second',
      });
      const chart = createChart(container, {
        width: Math.max(300, container.clientWidth),
        height: Math.max(240, container.clientHeight),
        localization: easternTimeOpts.localization,
        layout: {
          background: { type: ColorType.Solid, color: palette.canvasBg },
          textColor: palette.axisText,
          fontFamily: "'Azeret Mono', ui-monospace, SFMono-Regular, Menlo, monospace",
          fontSize: 11,
          attributionLogo: false,
        },
        grid: {
          vertLines: { color: palette.gridLine },
          horzLines: { color: palette.gridLine },
        },
        crosshair: {
          mode: CrosshairMode.Normal,
          vertLine: {
            color: palette.crosshairLine,
            labelBackgroundColor: palette.crosshairLabelBg,
            style: LineStyle.Dashed,
          },
          horzLine: {
            color: palette.crosshairLine,
            labelBackgroundColor: palette.crosshairLabelBg,
            style: LineStyle.Dashed,
          },
        },
        rightPriceScale: {
          borderColor: palette.scaleBorder,
          scaleMargins: { top: 0.08, bottom: 0.18 },
        },
        timeScale: {
          borderColor: palette.scaleBorder,
          ...easternTimeOpts.timeScale,
          rightOffset: 10,
        },
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: true,
          horzTouchDrag: true,
          vertTouchDrag: false,
        },
        handleScale: {
          axisPressedMouseMove: true,
          mouseWheel: true,
          pinch: true,
        },
      });
      chartRef.current = chart;

      // Subtle ticker watermark in Pane 0
      const panes = chart.panes();
      if (panes[0]) {
        createTextWatermark(panes[0], {
          horzAlign: 'center',
          vertAlign: 'center',
          lines: [
            {
              text: symbolRef.current,
              color: palette.watermark,
              fontSize: 54,
              fontStyle: 'bold',
              fontFamily: "'Geist', system-ui, sans-serif",
            },
          ],
        });
      }

      // Main price series (Pane 0)
      let mainSeries: ISeriesApi<'Candlestick' | 'Area'>;
      if (chartStyle === 'area') {
        mainSeries = chart.addSeries(AreaSeries, {
          lineColor: '#26A69A',
          topColor: isPaper ? 'rgba(38,166,154,0.22)' : 'rgba(38,166,154,0.28)',
          bottomColor: 'rgba(38,166,154,0.01)',
          lineWidth: 2,
          priceLineVisible: true,
          lastValueVisible: true,
        });
      } else {
        const hollow = chartStyle === 'hollow';
        mainSeries = chart.addSeries(CandlestickSeries, {
          upColor: hollow ? 'transparent' : palette.upCandle,
          downColor: palette.downCandle,
          borderUpColor: palette.upCandle,
          borderDownColor: palette.downCandle,
          wickUpColor: palette.upCandle,
          wickDownColor: palette.downCandle,
          borderVisible: true,
          priceLineVisible: true,
          lastValueVisible: true,
        });
      }
      mainSeriesRef.current = mainSeries;

      // Attach GEX Profile & Interactive Drawings canvas primitives to main series
      const gexPrim = new GexProfilePrimitive();
      const drwPrim = new DrawingsPrimitive();
      mainSeries.attachPrimitive(gexPrim);
      mainSeries.attachPrimitive(drwPrim);
      gexPrimitiveRef.current = gexPrim;
      drawingsPrimitiveRef.current = drwPrim;

      // Volume histogram on Pane 0 bottom overlay
      const volSeries = chart.addSeries(HistogramSeries, {
        priceFormat: { type: 'volume' },
        priceScaleId: 'volume',
        lastValueVisible: false,
        priceLineVisible: false,
      });
      chart.priceScale('volume').applyOptions({
        scaleMargins: { top: 0.84, bottom: 0 },
      });
      volumeSeriesRef.current = volSeries;

      // Indicator overlay lines on Pane 0
      const overlays = new Map<string, ISeriesApi<'Line'>>();
      const addOverlay = (key: string, color: string, lineStyle = LineStyle.Solid, width: 1 | 2 = 1) => {
        const s = chart.addSeries(LineSeries, {
          color,
          lineWidth: width,
          lineStyle,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
        });
        overlays.set(key, s);
      };
      addOverlay('vwap', palette.vwap, LineStyle.Dashed, 1);
      addOverlay('ema9', '#60A5FA', LineStyle.Solid, 1);
      addOverlay('ema20', '#D4A14B', LineStyle.Solid, 1);
      addOverlay('ema50', '#A78BFA', LineStyle.Solid, 1);
      addOverlay('ema200', '#F472B6', LineStyle.Solid, 2);
      addOverlay('sma50', '#38BDF8', LineStyle.Dotted, 1);
      addOverlay('bbUpper', 'rgba(148,163,184,0.55)', LineStyle.Dashed, 1);
      addOverlay('bbMid', 'rgba(148,163,184,0.4)', LineStyle.Dotted, 1);
      addOverlay('bbLower', 'rgba(148,163,184,0.55)', LineStyle.Dashed, 1);
      overlayLinesRef.current = overlays;

      // Native lightweight-charts v5 Multi-Pane sub-panes
      const subs: typeof subPaneSeriesRef.current = {};
      let nextPaneIdx = 1;
      if (indicators.cvd) {
        const cvdPane = chart.addPane();
        cvdPane.setHeight(135);
        subs.cvd = chart.addSeries(
          BaselineSeries,
          {
            baseValue: { type: 'price', price: 0 },
            topLineColor: isPaper ? '#2A7B5F' : '#84CC16',
            topFillColor1: isPaper ? 'rgba(42,123,95,0.34)' : 'rgba(132,204,22,0.34)',
            topFillColor2: isPaper ? 'rgba(42,123,95,0.04)' : 'rgba(132,204,22,0.03)',
            bottomLineColor: '#D1594D',
            bottomFillColor1: 'rgba(209,89,77,0.04)',
            bottomFillColor2: 'rgba(209,89,77,0.34)',
            lineWidth: 1,
            priceFormat: { type: 'volume' },
            priceLineVisible: false,
            lastValueVisible: true,
          },
          nextPaneIdx,
        );
        subs.cvdSignal = chart.addSeries(
          LineSeries,
          {
            color: isPaper ? 'rgba(62,69,82,0.55)' : 'rgba(232,234,238,0.55)',
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: false,
            crosshairMarkerVisible: false,
          },
          nextPaneIdx,
        );
        nextPaneIdx += 1;
      }
      if (indicators.rsi) {
        const rsiPane = chart.addPane();
        rsiPane.setHeight(96);
        subs.rsi = chart.addSeries(
          LineSeries,
          {
            color: '#60A5FA',
            lineWidth: 1,
            priceLineVisible: false,
            lastValueVisible: true,
          },
          nextPaneIdx,
        );
        subs.rsi.createPriceLine({
          price: 70,
          color: 'rgba(209,89,77,0.35)',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
        });
        subs.rsi.createPriceLine({
          price: 30,
          color: 'rgba(38,166,154,0.35)',
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          axisLabelVisible: false,
        });
        nextPaneIdx += 1;
      }
      if (indicators.macd) {
        const macdPane = chart.addPane();
        macdPane.setHeight(104);
        subs.macdHist = chart.addSeries(
          HistogramSeries,
          { priceLineVisible: false, lastValueVisible: false },
          nextPaneIdx,
        );
        subs.macdLine = chart.addSeries(
          LineSeries,
          { color: '#60A5FA', lineWidth: 1, priceLineVisible: false, lastValueVisible: true },
          nextPaneIdx,
        );
        subs.macdSignal = chart.addSeries(
          LineSeries,
          { color: '#D4A14B', lineWidth: 1, priceLineVisible: false, lastValueVisible: false },
          nextPaneIdx,
        );
        nextPaneIdx += 1;
      }
      subPaneSeriesRef.current = subs;

      // Wheel zoom / trackpad pan UX matching Desk & ToS charts
      const detachWheel = attachChartWheelInteractions({
        el: container,
        getChart: () => chartRef.current,
        hasBars: () => displayBarsRef.current.length > 0,
      });

      // Crosshair hover HUD readout
      const onCrosshairMove = (param: MouseEventParams<Time>) => {
        if (!param.time || typeof param.time !== 'number') {
          setHoverReadout(null);
          return;
        }
        const bar = barsByTimeRef.current.get(param.time);
        if (!bar) {
          setHoverReadout(null);
          return;
        }
        const chg = bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
        setHoverReadout({
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: bar.volume,
          changePct: chg,
        });
      };
      chart.subscribeCrosshairMove(onCrosshairMove);

      // ResizeObserver
      const ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (!entry) return;
        const w = Math.floor(entry.contentRect.width);
        const h = Math.floor(entry.contentRect.height);
        if (w > 40 && h > 40) {
          chart.resize(w, h);
        }
      });
      ro.observe(container);

      // Signal downstream sync effects (GEX, Drawings, Scale, Price Lines) to re-hydrate the fresh chart instance
      setChartEpoch((e) => e + 1);

      return () => {
        ro.disconnect();
        detachWheel();
        chart.unsubscribeCrosshairMove(onCrosshairMove);
        try {
          mainSeries.detachPrimitive(gexPrim);
          mainSeries.detachPrimitive(drwPrim);
        } catch {
          // ignore teardown errors
        }
        gexPrimitiveRef.current = null;
        drawingsPrimitiveRef.current = null;
        mainSeriesRef.current = null;
        volumeSeriesRef.current = null;
        overlayLinesRef.current.clear();
        subPaneSeriesRef.current = {};
        priceLinesRef.current = [];
        chart.remove();
        chartRef.current = null;
      };
    }, [isPaper, chartStyle, subPaneSignature, interval, symbol]);

    // Sync scale mode & auto-scale (re-applies after chart rebuilds via chartEpoch)
    useEffect(() => {
      const chart = chartRef.current;
      if (!chart) return;
      const mode =
        scaleMode === 'log'
          ? PriceScaleMode.Logarithmic
          : scaleMode === 'percent'
            ? PriceScaleMode.Percentage
            : PriceScaleMode.Normal;
      chart.priceScale('right').applyOptions({
        mode,
        autoScale,
      });
    }, [scaleMode, autoScale, chartEpoch]);

    // Disable pressedMouseMove chart panning whenever a drawing tool is armed so drawing clicks/drags never pan
    useEffect(() => {
      chartRef.current?.applyOptions({
        handleScroll: {
          mouseWheel: true,
          pressedMouseMove: activeTool === 'cursor',
          horzTouchDrag: true,
          vertTouchDrag: false,
        },
      });
    }, [activeTool, chartEpoch]);

    // Capture-phase mousedown interceptor so Shift+Drag (Measure) or dragging an existing drawing handle
    // never triggers lightweight-charts' native canvas mousedown panning listener underneath
    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;
      const onCaptureMouseDown = (e: MouseEvent) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-chart-hud="true"]')) return;
        const rect = el.getBoundingClientRect();
        const localX = e.clientX - rect.left;
        const localY = e.clientY - rect.top;
        if (localX > rect.width - 68 || localY > rect.height - 28) return;
        if (e.shiftKey || activeToolRef.current !== 'cursor') {
          e.stopPropagation();
          return;
        }
        const resolver = drawingsPrimitiveRef.current?.getCoordResolver();
        if (resolver && visibleRef.current && !lockedRef.current) {
          const hit = hitTestDrawing(drawingsRef.current, localX, localY, resolver);
          if (hit) {
            e.stopPropagation();
          }
        }
      };
      el.addEventListener('mousedown', onCaptureMouseDown, true);
      return () => el.removeEventListener('mousedown', onCaptureMouseDown, true);
    }, [chartEpoch]);

    // Push candle, volume, overlay, and sub-pane series data
    useEffect(() => {
      const chart = chartRef.current;
      const mainSeries = mainSeriesRef.current;
      const volSeries = volumeSeriesRef.current;
      if (!chart || !mainSeries || !volSeries) return;

      const palette = getOpenMarketChartPalette(isPaper);
      const prevLogical = chart.timeScale().getVisibleLogicalRange();
      const scopeKey = currentScopeKey;
      const isSameScope = prevSymbolIntervalKeyRef.current === scopeKey;

      const rawLastBar = displayBars.length > 0 ? displayBars[displayBars.length - 1]! : null;
      const prevLiveEntry =
        liveLastBarRef.current && liveLastBarRef.current.scopeKey === scopeKey
          ? liveLastBarRef.current.bar
          : null;
      const preserveRolledOverBar =
        rawLastBar !== null &&
        isSameScope &&
        chartStyle !== 'heikin_ashi' &&
        prevLiveEntry !== null &&
        prevLiveEntry.timeSec > rawLastBar.timeSec &&
        isTickInCandleBucket(prevLiveEntry.timeSec, interval, Date.now(), barDurationSec);
      const nextLiveBar: CandleBar | null = preserveRolledOverBar
        ? prevLiveEntry
        : rawLastBar &&
            isSameScope &&
            chartStyle !== 'heikin_ashi' &&
            prevLiveEntry &&
            prevLiveEntry.timeSec === rawLastBar.timeSec
          ? {
              ...rawLastBar,
              high: Math.max(rawLastBar.high, prevLiveEntry.high),
              low: Math.min(rawLastBar.low, prevLiveEntry.low),
            }
          : rawLastBar;
      liveLastBarRef.current = nextLiveBar ? { scopeKey, bar: nextLiveBar } : null;
      setLiveLastBarState(nextLiveBar ? { scopeKey, bar: nextLiveBar } : null);
      if (nextLiveBar) {
        barsByTimeRef.current.set(nextLiveBar.timeSec, nextLiveBar);
      }

      if (chartStyle === 'area') {
        const lineData: LineData<Time>[] = displayBars.map((b, idx) => ({
          time: b.timeSec as UTCTimestamp,
          value:
            !preserveRolledOverBar && idx === displayBars.length - 1 && nextLiveBar
              ? nextLiveBar.close
              : b.close,
        }));
        if (preserveRolledOverBar && nextLiveBar) {
          lineData.push({ time: nextLiveBar.timeSec as UTCTimestamp, value: nextLiveBar.close });
        }
        (mainSeries as ISeriesApi<'Area'>).setData(lineData);
      } else {
        const candleData: CandlestickData<Time>[] = displayBars.map((b, idx) => {
          const src =
            !preserveRolledOverBar && idx === displayBars.length - 1 && nextLiveBar
              ? nextLiveBar
              : b;
          return {
            time: src.timeSec as UTCTimestamp,
            open: src.open,
            high: src.high,
            low: src.low,
            close: src.close,
          };
        });
        if (preserveRolledOverBar && nextLiveBar) {
          candleData.push({
            time: nextLiveBar.timeSec as UTCTimestamp,
            open: nextLiveBar.open,
            high: nextLiveBar.high,
            low: nextLiveBar.low,
            close: nextLiveBar.close,
          });
        }
        (mainSeries as ISeriesApi<'Candlestick'>).setData(candleData);
      }

      const volData: HistogramData<Time>[] = displayBars.map((b) => ({
        time: b.timeSec as UTCTimestamp,
        value: b.volume,
        color: b.close >= b.open ? palette.upVolume : palette.downVolume,
      }));
      volSeries.setData(volData);

      // Overlays
      const overlays = overlayLinesRef.current;
      const toLineData = (pts: readonly { timeSec: number; value: number }[]): LineData<Time>[] =>
        pts.map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.value }));

      overlays
        .get('vwap')
        ?.setData(indicators.vwap ? toLineData(computeIntradayVwap(sanitizedBars, interval)) : []);
      overlays
        .get('ema9')
        ?.setData(indicators.ema9 ? toLineData(computeEma(sanitizedBars, 9)) : []);
      overlays
        .get('ema20')
        ?.setData(indicators.ema20 ? toLineData(computeEma(sanitizedBars, 20)) : []);
      overlays
        .get('ema50')
        ?.setData(indicators.ema50 ? toLineData(computeEma(sanitizedBars, 50)) : []);
      overlays
        .get('ema200')
        ?.setData(indicators.ema200 ? toLineData(computeEma(sanitizedBars, 200)) : []);
      overlays
        .get('sma50')
        ?.setData(indicators.sma50 ? toLineData(computeSma(sanitizedBars, 50)) : []);

      if (indicators.bollinger) {
        const bb = computeBollingerBands(sanitizedBars, 20, 2);
        overlays.get('bbUpper')?.setData(toLineData(bb.upper));
        overlays.get('bbMid')?.setData(toLineData(bb.middle));
        overlays.get('bbLower')?.setData(toLineData(bb.lower));
      } else {
        overlays.get('bbUpper')?.setData([]);
        overlays.get('bbMid')?.setData([]);
        overlays.get('bbLower')?.setData([]);
      }

      // Sub-panes
      const subs = subPaneSeriesRef.current;
      if (subs.cvd && cvdData) {
        subs.cvd.setData(toLineData(cvdData.cvd));
        subs.cvdSignal?.setData(toLineData(cvdData.signal));
      }
      if (subs.rsi && indicators.rsi) {
        subs.rsi.setData(toLineData(computeRsi(sanitizedBars, 14)));
      }
      if (subs.macdLine && indicators.macd) {
        const macd = computeMacd(sanitizedBars);
        subs.macdLine.setData(
          macd.map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.macd })),
        );
        subs.macdSignal?.setData(
          macd.map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.signal })),
        );
        subs.macdHist?.setData(
          macd.map((p) => ({
            time: p.timeSec as UTCTimestamp,
            value: p.histogram,
            color: p.histogram >= 0 ? 'rgba(38,166,154,0.65)' : 'rgba(209,89,77,0.65)',
          })),
        );
      }

      // Preserve user zoom/scroll on refresh; fit cleanly on fresh symbol/TF switch
      if (displayBars.length > 0) {
        const nextFirstTime = displayBars[0]!.timeSec;
        if (isSameScope && prevLogical) {
          const preserved = computePreservedLogicalRangeAfterSetData({
            prevBarsLen: prevBarsCountRef.current,
            prevFirstBarTimeSec: prevFirstBarTimeRef.current,
            newBars: displayBars,
            curRange: prevLogical,
          });
          if (preserved) {
            chart.timeScale().setVisibleLogicalRange(preserved);
          }
        } else {
          const visibleBars = Math.min(displayBars.length, 130);
          chart.timeScale().setVisibleLogicalRange({
            from: Math.max(0, displayBars.length - visibleBars),
            to: displayBars.length + 10,
          });
        }
        prevFirstBarTimeRef.current = nextFirstTime;
      }
      prevSymbolIntervalKeyRef.current = scopeKey;
      prevBarsCountRef.current = displayBars.length;
    }, [displayBars, sanitizedBars, indicators, cvdData, chartStyle, isPaper, symbol, interval, barDurationSec, bounds, currentScopeKey]);

    // Live spot tick update onto active rightmost bar (preserves intraday wicks + supports bar rollover)
    useEffect(() => {
      const mainSeries = mainSeriesRef.current;
      if (!mainSeries || !liveSpotSubCents || liveSpotSubCents <= 0) return;
      if (chartStyle === 'heikin_ashi') return;
      const allBars = displayBarsRef.current;
      const scopedBase =
        liveLastBarRef.current && liveLastBarRef.current.scopeKey === currentScopeKey
          ? liveLastBarRef.current.bar
          : null;
      const baseBar = scopedBase ?? allBars[allBars.length - 1];
      if (!baseBar) return;
      const nowMs = Date.now();
      if (!canMutateLiveCandle(symbol, interval, bounds, nowMs)) return;
      const spot = liveSpotSubCents / SUBCENTS_PER_DOLLAR;
      const tickResult = applyLiveSpotTickToBar({
        prevBar: baseBar,
        spot,
        interval,
        barDurationSec,
        nowMs,
      });
      if (!tickResult) return;
      const nextBar = tickResult.bar;
      liveLastBarRef.current = { scopeKey: currentScopeKey, bar: nextBar };
      barsByTimeRef.current.set(nextBar.timeSec, nextBar);
      setLiveLastBarState({ scopeKey: currentScopeKey, bar: nextBar });
      try {
        if (chartStyle === 'area') {
          (mainSeries as ISeriesApi<'Area'>).update({
            time: nextBar.timeSec as UTCTimestamp,
            value: nextBar.close,
          });
        } else {
          (mainSeries as ISeriesApi<'Candlestick'>).update({
            time: nextBar.timeSec as UTCTimestamp,
            open: nextBar.open,
            high: nextBar.high,
            low: nextBar.low,
            close: nextBar.close,
          });
        }
      } catch {
        // ignore transient series update errors during chart teardown/rebuild
      }
    }, [liveSpotSubCents, symbol, bounds, interval, barDurationSec, chartStyle, currentScopeKey]);

    // Sync GEX Profile primitive (re-hydrates on chartEpoch rebuild)
    useEffect(() => {
      gexPrimitiveRef.current?.setData(gexProfile, { ...gexOptions, isPaper });
    }, [gexProfile, gexOptions, isPaper, chartEpoch]);

    // Sync Drawings primitive (re-hydrates on chartEpoch rebuild)
    useEffect(() => {
      syncDrawingsPrimitive();
    }, [drawings, selectedDrawingId, drawingsVisible, isPaper, syncDrawingsPrimitive, chartEpoch]);

    const hasChartTradeContext = Boolean(chartTradeContext);

    // Sync Position Avg, Working Orders, & Armed Price Triggers as PriceLines on Pane 0 (respects Privacy Mode & chartEpoch)
    useEffect(() => {
      const series = mainSeriesRef.current;
      if (!series) return;
      for (const line of priceLinesRef.current) {
        try {
          series.removePriceLine(line);
        } catch {
          // ignore
        }
      }
      priceLinesRef.current = [];

      const created: IPriceLine[] = [];
      if (!hasChartTradeContext && equityPositionForSymbol && equityPositionForSymbol.averageCostSubCents > 0) {
        created.push(
          series.createPriceLine({
            price: equityPositionForSymbol.averageCostSubCents / SUBCENTS_PER_DOLLAR,
            color: '#26A69A',
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title: `AVG ${privacyMode ? PRIVACY_MASK_QTY : equityPositionForSymbol.quantity} sh`,
          }),
        );
      }

      for (const pos of positionsForSymbol.slice(0, 4)) {
        const strike = pos.strikeSubCents / SUBCENTS_PER_DOLLAR;
        created.push(
          series.createPriceLine({
            price: strike,
            color: pos.positionType === 'long' ? 'rgba(38,166,154,0.75)' : 'rgba(209,89,77,0.75)',
            lineWidth: 1,
            lineStyle: LineStyle.Dotted,
            axisLabelVisible: true,
            title: `${pos.positionType === 'long' ? 'LONG' : 'SHORT'} ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}× ${Math.round(strike)}${pos.optionType === 'call' ? 'C' : 'P'}`,
          }),
        );
      }

      if (!hasChartTradeContext) {
        const posByOptionId = new Map<string, OptionPosition>();
        for (const pos of positionsForSymbol) {
          posByOptionId.set(pos.optionId, pos);
        }

        for (const trig of triggersForSymbol.slice(0, 6)) {
          const spec = classifyTriggerPriceLine({
            trigger: trig,
            matchedPosition: posByOptionId.get(trig.optionId),
            isPaper,
            privacyMode,
          });
          if (!spec) continue;
          created.push(
            series.createPriceLine({
              price: spec.price,
              color: spec.color,
              lineWidth: 1,
              lineStyle: LineStyle.Dashed,
              axisLabelVisible: true,
              title: spec.title,
            }),
          );
        }

        for (const ord of workingOrdersForSymbol.slice(0, 4)) {
          if (!('symbol' in ord)) continue;
          const ordType = ord.orderType.trim().toLowerCase();
          const isStop = ordType === 'stop' || ordType === 'stop_limit';
          const priceSubCents = isStop
            ? (ord.stopPriceSubCents ?? ord.limitPriceSubCents ?? 0)
            : (ord.limitPriceSubCents ?? 0);
          if (typeof priceSubCents !== 'number' || priceSubCents <= 0) continue;
          const tag =
            ordType === 'stop_limit'
              ? 'STP LMT'
              : ordType === 'stop'
                ? 'STP'
                : 'LMT';
          created.push(
            series.createPriceLine({
              price: priceSubCents / SUBCENTS_PER_DOLLAR,
              color: isStop
                ? ord.side === 'buy'
                  ? '#D4A14B'
                  : '#D1594D'
                : ord.side === 'buy'
                  ? '#38BDF8'
                  : '#F472B6',
              lineWidth: 1,
              lineStyle: isStop ? LineStyle.Dashed : LineStyle.Solid,
              axisLabelVisible: true,
              title: `${ord.side.toUpperCase()} ${tag} ${privacyMode ? PRIVACY_MASK_QTY : ord.remainingQuantity}`,
            }),
          );
        }
      }

      priceLinesRef.current = created;
    }, [
      hasChartTradeContext,
      equityPositionForSymbol,
      positionsForSymbol,
      triggersForSymbol,
      workingOrdersForSymbol,
      privacyMode,
      isPaper,
      chartEpoch,
    ]);

    // Keyboard Delete / Escape for drawings
    useEffect(() => {
      const onKeyDown = (e: KeyboardEvent) => {
        if (
          e.target instanceof HTMLInputElement ||
          e.target instanceof HTMLTextAreaElement ||
          e.target instanceof HTMLSelectElement
        ) {
          return;
        }
        if ((e.key === 'Delete' || e.key === 'Backspace') && selectedIdRef.current && !lockedRef.current) {
          e.preventDefault();
          onDeleteDrawing(selectedIdRef.current);
          onSelectDrawing(null);
        } else if (e.key === 'Escape') {
          if (draftAnchorRef.current.length > 0 || measureDraftRef.current || pendingTextPoint) {
            draftAnchorRef.current = [];
            draftDrawingRef.current = null;
            measureDraftRef.current = null;
            setPendingTextPoint(null);
            syncDrawingsPrimitive();
          }
        }
      };
      window.addEventListener('keydown', onKeyDown);
      return () => window.removeEventListener('keydown', onKeyDown);
    }, [onDeleteDrawing, onSelectDrawing, pendingTextPoint, syncDrawingsPrimitive]);

    // Interactive pointer handlers for drawing placement, measure ruler, and drag-editing
    const handlePointerDown = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        const target = e.target as HTMLElement | null;
        if (target?.closest('[data-chart-hud="true"]')) return;
        const el = containerRef.current;
        if (!el) return;
        const rect = el.getBoundingClientRect();
        const localX = e.clientX - rect.left;
        const localY = e.clientY - rect.top;

        // Ignore clicks in the right price scale gutter (~65px) or bottom time axis (~26px)
        if (localX > rect.width - 68 || localY > rect.height - 28) return;

        const pt = resolveChartPoint(e.clientX, e.clientY);
        if (!pt) return;

        // Shift+Drag shortcut activates Measure ruler anytime
        if (e.shiftKey || activeToolRef.current === 'measure') {
          e.stopPropagation();
          draftAnchorRef.current = [pt];
          measureDraftRef.current = { p1: pt, p2: pt, barsCount: 0 };
          syncDrawingsPrimitive();
          return;
        }

        const tool = activeToolRef.current;
        if (tool === 'cursor') {
          const resolver = drawingsPrimitiveRef.current?.getCoordResolver();
          if (resolver && visibleRef.current) {
            const hit = hitTestDrawing(drawingsRef.current, localX, localY, resolver);
            if (hit) {
              onSelectDrawing(hit.drawingId);
              if (!lockedRef.current) {
                const target = drawingsRef.current.find((d) => d.id === hit.drawingId);
                if (target) {
                  e.stopPropagation();
                  dragEditRef.current = { drawing: target, handle: hit.handle, startPoint: pt };
                }
              }
              return;
            }
          }
          if (selectedIdRef.current) {
            onSelectDrawing(null);
          }
          return;
        }

        e.stopPropagation();
        const nowMs = Date.now();
        if (tool === 'hline') {
          const created: ChartDrawing = {
            id: makeDrawingId(),
            type: 'hline',
            symbol: symbolRef.current,
            price: pt.price,
            color: HLINE_DRAWING_COLOR,
            createdAtMs: nowMs,
          };
          onAddDrawing(created);
          onSelectDrawing(created.id);
          onFinishDrawingTool();
          return;
        }

        if (tool === 'text') {
          setPendingTextPoint({ point: pt, x: localX, y: localY });
          setTextDraftValue('');
          return;
        }

        const anchors = draftAnchorRef.current;
        if (tool === 'trendline' || tool === 'ray' || tool === 'fib' || tool === 'rect') {
          if (anchors.length === 0) {
            draftAnchorRef.current = [pt];
            const color =
              tool === 'fib' ? FIB_DRAWING_COLOR : DEFAULT_DRAWING_COLOR;
            draftDrawingRef.current =
              tool === 'fib'
                ? { id: 'draft', type: 'fib', symbol: symbolRef.current, p1: pt, p2: pt, color, createdAtMs: nowMs }
                : tool === 'rect'
                  ? { id: 'draft', type: 'rect', symbol: symbolRef.current, p1: pt, p2: pt, color, createdAtMs: nowMs }
                  : {
                      id: 'draft',
                      type: 'trendline',
                      symbol: symbolRef.current,
                      p1: pt,
                      p2: pt,
                      extendRight: tool === 'ray',
                      color,
                      createdAtMs: nowMs,
                    };
            syncDrawingsPrimitive();
          } else {
            const p1 = anchors[0]!;
            const color = tool === 'fib' ? FIB_DRAWING_COLOR : DEFAULT_DRAWING_COLOR;
            const created: ChartDrawing =
              tool === 'fib'
                ? { id: makeDrawingId(), type: 'fib', symbol: symbolRef.current, p1, p2: pt, color, createdAtMs: nowMs }
                : tool === 'rect'
                  ? { id: makeDrawingId(), type: 'rect', symbol: symbolRef.current, p1, p2: pt, color, createdAtMs: nowMs }
                  : {
                      id: makeDrawingId(),
                      type: 'trendline',
                      symbol: symbolRef.current,
                      p1,
                      p2: pt,
                      extendRight: tool === 'ray',
                      color,
                      createdAtMs: nowMs,
                    };
            draftAnchorRef.current = [];
            draftDrawingRef.current = null;
            onAddDrawing(created);
            onSelectDrawing(created.id);
            onFinishDrawingTool();
          }
          return;
        }

        if (tool === 'channel') {
          if (anchors.length < 2) {
            draftAnchorRef.current = [...anchors, pt];
            if (draftAnchorRef.current.length === 1) {
              draftDrawingRef.current = {
                id: 'draft',
                type: 'channel',
                symbol: symbolRef.current,
                p1: pt,
                p2: pt,
                p3: pt,
                color: DEFAULT_DRAWING_COLOR,
                createdAtMs: nowMs,
              };
            } else {
              draftDrawingRef.current = {
                id: 'draft',
                type: 'channel',
                symbol: symbolRef.current,
                p1: draftAnchorRef.current[0]!,
                p2: pt,
                p3: pt,
                color: DEFAULT_DRAWING_COLOR,
                createdAtMs: nowMs,
              };
            }
            syncDrawingsPrimitive();
          } else {
            const created: ChartDrawing = {
              id: makeDrawingId(),
              type: 'channel',
              symbol: symbolRef.current,
              p1: anchors[0]!,
              p2: anchors[1]!,
              p3: pt,
              color: DEFAULT_DRAWING_COLOR,
              createdAtMs: nowMs,
            };
            draftAnchorRef.current = [];
            draftDrawingRef.current = null;
            onAddDrawing(created);
            onSelectDrawing(created.id);
            onFinishDrawingTool();
          }
        }
      },
      [resolveChartPoint, onSelectDrawing, onAddDrawing, onFinishDrawingTool, syncDrawingsPrimitive],
    );

    const handlePointerMove = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        const pt = resolveChartPoint(e.clientX, e.clientY);
        if (!pt) return;

        // Live measure ruler drag
        if (measureDraftRef.current && draftAnchorRef.current.length === 1) {
          const p1 = draftAnchorRef.current[0]!;
          const stepSec = resolveEffectiveBarStepSec(interval, barDurationSec);
          const barsCount = Math.abs(Math.round((pt.timeSec - p1.timeSec) / stepSec));
          measureDraftRef.current = { p1, p2: pt, barsCount };
          syncDrawingsPrimitive();
          return;
        }

        // Live draft preview while placing 2/3-point drawings
        if (draftDrawingRef.current && draftAnchorRef.current.length > 0) {
          const cur = draftDrawingRef.current;
          if (cur.type === 'channel') {
            draftDrawingRef.current =
              draftAnchorRef.current.length === 1
                ? { ...cur, p2: pt, p3: pt }
                : { ...cur, p3: pt };
          } else if (cur.type === 'trendline' || cur.type === 'fib' || cur.type === 'rect') {
            draftDrawingRef.current = { ...cur, p2: pt };
          }
          syncDrawingsPrimitive();
          return;
        }

        // Dragging an existing drawing handle or body
        if (dragEditRef.current) {
          e.stopPropagation();
          const { drawing, handle, startPoint } = dragEditRef.current;
          const dt = pt.timeSec - startPoint.timeSec;
          const dp = pt.price - startPoint.price;
          let updated: ChartDrawing = drawing;
          if (drawing.type === 'hline') {
            updated = { ...drawing, price: pt.price };
          } else if (drawing.type === 'text') {
            updated = { ...drawing, p1: pt };
          } else if (drawing.type === 'trendline' || drawing.type === 'fib' || drawing.type === 'rect') {
            if (handle === 'p1') updated = { ...drawing, p1: pt };
            else if (handle === 'p2') updated = { ...drawing, p2: pt };
            else {
              updated = {
                ...drawing,
                p1: { timeSec: drawing.p1.timeSec + dt, price: drawing.p1.price + dp },
                p2: { timeSec: drawing.p2.timeSec + dt, price: drawing.p2.price + dp },
              };
            }
          } else if (drawing.type === 'channel') {
            if (handle === 'p1') updated = { ...drawing, p1: pt };
            else if (handle === 'p2') updated = { ...drawing, p2: pt };
            else if (handle === 'p3') updated = { ...drawing, p3: pt };
            else {
              updated = {
                ...drawing,
                p1: { timeSec: drawing.p1.timeSec + dt, price: drawing.p1.price + dp },
                p2: { timeSec: drawing.p2.timeSec + dt, price: drawing.p2.price + dp },
                p3: { timeSec: drawing.p3.timeSec + dt, price: drawing.p3.price + dp },
              };
            }
          }
          onUpdateDrawing(updated);
        }
      },
      [resolveChartPoint, interval, barDurationSec, onUpdateDrawing, syncDrawingsPrimitive],
    );

    const handlePointerUp = useCallback(() => {
      if (measureDraftRef.current) {
        draftAnchorRef.current = [];
        measureDraftRef.current = null;
        syncDrawingsPrimitive();
        if (activeToolRef.current === 'measure') {
          onFinishDrawingTool();
        }
      }
      if (dragEditRef.current) {
        dragEditRef.current = null;
      }
    }, [syncDrawingsPrimitive, onFinishDrawingTool]);

    // Global release listener so dragging a drawing or Measure ruler outside containerRef never sticks active
    useEffect(() => {
      const onWinRelease = () => {
        if (measureDraftRef.current || dragEditRef.current) {
          handlePointerUp();
        }
      };
      window.addEventListener('pointerup', onWinRelease);
      window.addEventListener('pointercancel', onWinRelease);
      return () => {
        window.removeEventListener('pointerup', onWinRelease);
        window.removeEventListener('pointercancel', onWinRelease);
      };
    }, [handlePointerUp]);

    const handleCommitTextDrawing = (e: React.FormEvent) => {
      e.preventDefault();
      if (!pendingTextPoint) return;
      const trimmed = textDraftValue.trim();
      if (trimmed) {
        const created: ChartDrawing = {
          id: makeDrawingId(),
          type: 'text',
          symbol,
          p1: pendingTextPoint.point,
          text: trimmed.slice(0, 80),
          color: '#E6C27D',
          createdAtMs: Date.now(),
        };
        onAddDrawing(created);
        onSelectDrawing(created.id);
      }
      setPendingTextPoint(null);
      setTextDraftValue('');
      onFinishDrawingTool();
    };

    const handleJumpRange = useCallback((preset: RangePresetId) => {
      const chart = chartRef.current;
      const allBars = displayBarsRef.current;
      if (!chart || allBars.length === 0) return;
      if (preset === 'ALL') {
        chart.timeScale().fitContent();
        return;
      }
      const lastSec = allBars[allBars.length - 1]!.timeSec;
      let targetFromSec: number;
      if (preset === 'YTD') {
        targetFromSec = getYtdStartTimeSec(lastSec, isHigherTimeframeInterval(interval));
      } else {
        const def = RANGE_PRESETS.find((r) => r.id === preset);
        targetFromSec = lastSec - (def?.seconds ?? 86_400);
      }
      let fromIdx = allBars.findIndex((b) => b.timeSec >= targetFromSec);
      if (fromIdx < 0) fromIdx = 0;
      chart.timeScale().setVisibleLogicalRange({
        from: Math.max(0, fromIdx - 1),
        to: allBars.length + 8,
      });
    }, [interval]);

    // Latest bar fallback when crosshair isn't hovering (uses live-merged bar so H >= C >= L always holds)
    const latestBar = displayBars.length > 0 ? displayBars[displayBars.length - 1]! : null;
    const activeReadout = computeActiveHudReadout({
      hoverReadout,
      latestBar,
      liveLastBar: scopedLiveLastBar,
      liveSpotSubCents,
      changePct,
    });

    const activeIndicatorPills: Array<{ key: keyof ChartIndicatorConfig; label: string; color: string }> = [
      ...(indicators.vwap ? [{ key: 'vwap' as const, label: 'VWAP', color: '#E6C27D' }] : []),
      ...(indicators.ema9 ? [{ key: 'ema9' as const, label: 'EMA 9', color: '#60A5FA' }] : []),
      ...(indicators.ema20 ? [{ key: 'ema20' as const, label: 'EMA 20', color: '#D4A14B' }] : []),
      ...(indicators.ema50 ? [{ key: 'ema50' as const, label: 'EMA 50', color: '#A78BFA' }] : []),
      ...(indicators.ema200 ? [{ key: 'ema200' as const, label: 'EMA 200', color: '#F472B6' }] : []),
      ...(indicators.sma50 ? [{ key: 'sma50' as const, label: 'SMA 50', color: '#38BDF8' }] : []),
      ...(indicators.bollinger ? [{ key: 'bollinger' as const, label: 'BB(20,2)', color: '#94A3B8' }] : []),
      ...(indicators.cvd ? [{ key: 'cvd' as const, label: 'Est. CVD (OHLCV)', color: '#84CC16' }] : []),
      ...(indicators.rsi ? [{ key: 'rsi' as const, label: 'RSI(14)', color: '#60A5FA' }] : []),
      ...(indicators.macd ? [{ key: 'macd' as const, label: 'MACD', color: '#D4A14B' }] : []),
    ];

    return (
      <div className="relative flex-1 min-w-0 min-h-0 flex flex-col bg-[#111214] overflow-hidden">
        {/* Main Multi-Pane Canvas Host */}
        <div
          ref={containerRef}
          data-testid="chart-workspace-canvas"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          className={`relative flex-1 min-h-0 w-full ${
            activeTool === 'cursor' ? 'cursor-crosshair' : 'cursor-cell'
          }`}
        >
          {/* Floating Top-Left HUD Legend (matching OpenMarket aesthetic) */}
          <div className="pointer-events-none absolute top-2 left-2.5 z-30 flex flex-col gap-1 max-w-[calc(100%-150px)]">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
              <span className="inline-flex items-center gap-1.5 font-display font-bold text-[#F4F5F7]">
                <TickerLogo symbol={symbol} size={15} />
                <span>{symbol}</span>
              </span>
              <span className="font-mono-num text-compact text-[#8F95A0]">{timeframeLabel}</span>
              <span className="px-1.5 py-px rounded bg-[#26A69A]/14 border border-[#26A69A]/30 font-mono-num text-[10px] font-semibold text-[#4DC4B8] uppercase">
                {sessionLabel}
              </span>
              <BarCountdownBadge
                interval={interval}
                barDurationSec={barDurationSec}
                lastBarTimeSec={(scopedLiveLastBar ?? latestBar)?.timeSec ?? null}
                isPaper={isPaper}
              />
              {chartTradeContext && (
                <button
                  type="button"
                  data-testid={`chart-canvas-order-pick-btn-${symbol}`}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => setOrderPickMode((p) => !p)}
                  title={`Click any price on ${symbol} chart to place Limit, Stop, or OCO (or Right-Click / Shift+Click anytime)`}
                  className={`pointer-events-auto h-5 px-1.5 rounded-[3px] font-mono-num text-[10px] font-semibold inline-flex items-center whitespace-nowrap transition-colors ${
                    orderPickMode
                      ? 'bg-[#C9A255]/25 text-[#E8CE96] border border-[#C9A255]/50'
                      : 'text-[#C9A255] hover:bg-[#C9A255]/15 border border-[#C9A255]/30'
                  }`}
                >
                  {orderPickMode ? 'Cancel' : '+ Order'}
                </button>
              )}
              {activeReadout && (
                <span className="font-mono-num tabular-nums text-compact text-[#9BA1AE] inline-flex flex-wrap items-center gap-1.5">
                  <span>
                    O <strong className="text-[#E8EAEE]">{activeReadout.open.toFixed(2)}</strong>
                  </span>
                  <span>
                    H <strong className="text-[#E8EAEE]">{activeReadout.high.toFixed(2)}</strong>
                  </span>
                  <span>
                    L <strong className="text-[#E8EAEE]">{activeReadout.low.toFixed(2)}</strong>
                  </span>
                  <span>
                    C <strong className="text-[#E8EAEE]">{activeReadout.close.toFixed(2)}</strong>
                  </span>
                  <span
                    className={
                      activeReadout.changePct >= 0
                        ? 'text-[#33B8AB] font-semibold'
                        : 'text-[#DE6E62] font-semibold'
                    }
                  >
                    {formatPct(activeReadout.changePct, true, 2)}
                  </span>
                  <span>
                    Vol <strong className="text-[#C6CCD5]">{formatVolumeCompact(activeReadout.volume)}</strong>
                  </span>
                </span>
              )}
            </div>

            {/* GEX Profile Live Telemetry Strip */}
            {gexOptions.enabled && gexProfile && (
              <div
                data-testid="chart-gex-hud"
                data-chart-hud="true"
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className={`pointer-events-auto inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono-num text-[11px] backdrop-blur-xs px-1.5 py-0.5 rounded border w-fit ${
                  isPaper
                    ? 'bg-[#F6F3EB]/92 border-[#D8D0C0] text-[#4B5260]'
                    : 'bg-[#141517]/80 border-white/[0.06] text-[#9BA1AE]'
                }`}
              >
                <span className="font-semibold text-[#E8EAEE]">GEX Profile</span>
                <span className="text-[#7A8190]">
                  ({gexProfile.expirationsIncluded.length} exp)
                </span>
                <span
                  className={
                    gexProfile.netGexDollars >= 0
                      ? 'text-[#33B8AB] font-semibold'
                      : 'text-[#DE6E62] font-semibold'
                  }
                >
                  Net GEX {formatGexShort(gexProfile.netGexDollars)}
                </span>
                {gexProfile.maxPainStrikeSubCents && (
                  <span>
                    Max pain{' '}
                    <strong className="text-[#E6C27D]">
                      ${formatSubCentsPlain(gexProfile.maxPainStrikeSubCents)}
                    </strong>
                  </span>
                )}
                {gexProfile.callWallStrikeSubCents && (
                  <span>
                    Call wall{' '}
                    <strong className="text-[#33B8AB]">
                      ${formatSubCentsPlain(gexProfile.callWallStrikeSubCents)}
                    </strong>
                  </span>
                )}
                {gexProfile.putWallStrikeSubCents && (
                  <span>
                    Put wall{' '}
                    <strong className="text-[#DE6E62]">
                      ${formatSubCentsPlain(gexProfile.putWallStrikeSubCents)}
                    </strong>
                  </span>
                )}
                <button
                  type="button"
                  onClick={onToggleGex}
                  title="Hide GEX Profile overlay"
                  className="ml-0.5 text-[#7A8190] hover:text-[#F4F5F7]"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            )}

            {/* Collapsible Active Indicator Pills */}
            {activeIndicatorPills.length > 0 && (
              <div
                data-chart-hud="true"
                onPointerDown={(e) => e.stopPropagation()}
                onMouseDown={(e) => e.stopPropagation()}
                className="pointer-events-auto flex flex-wrap items-center gap-1"
              >
                <button
                  type="button"
                  onClick={() => setHudIndicatorsCollapsed((v) => !v)}
                  className={`px-1.5 py-px rounded border font-mono-num text-[10px] inline-flex items-center gap-1 ${
                    isPaper
                      ? 'bg-[#F6F3EB]/92 border-[#D8D0C0] text-[#4B5260] hover:text-[#1B1D22]'
                      : 'bg-[#141517]/80 border-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]'
                  }`}
                >
                  {hudIndicatorsCollapsed ? (
                    <EyeOff className="w-2.5 h-2.5" />
                  ) : (
                    <Eye className="w-2.5 h-2.5" />
                  )}
                  <span>{activeIndicatorPills.length} indicators</span>
                </button>
                {!hudIndicatorsCollapsed &&
                  activeIndicatorPills.map((ind) => (
                    <span
                      key={ind.key}
                      className={`inline-flex items-center gap-1 px-1.5 py-px rounded border font-mono-num text-[10px] ${
                        isPaper
                          ? 'bg-[#F6F3EB]/92 border-[#D8D0C0] text-[#2C313A]'
                          : 'bg-[#141517]/80 border-white/[0.07] text-[#C6CCD5]'
                      }`}
                    >
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: ind.color }}
                      />
                      <span>{ind.label}</span>
                      {ind.key === 'cvd' && cvdData && (
                        <span
                          className={
                            cvdData.lastValue >= 0
                              ? 'text-[#84CC16] font-semibold'
                              : 'text-[#DE6E62] font-semibold'
                          }
                        >
                          {formatVolumeCompact(Math.abs(cvdData.lastValue))}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => onToggleIndicator(ind.key)}
                        aria-label={`Remove ${ind.label}`}
                        className="text-[#7A8190] hover:text-[#F4F5F7]"
                      >
                        <X className="w-2.5 h-2.5" />
                      </button>
                    </span>
                  ))}
              </div>
            )}
          </div>

          {/* Inline Text Note Input when placing Text drawing */}
          {pendingTextPoint && (
            <form
              onSubmit={handleCommitTextDrawing}
              style={{
                left: Math.min(pendingTextPoint.x, Math.max(20, (containerRef.current?.clientWidth ?? 400) - 210)),
                top: Math.max(12, pendingTextPoint.y - 16),
              }}
              className="arc-popover absolute z-20 flex items-center gap-1 border-[var(--tone-bull-border)] rounded-[6px] p-1"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <input
                type="text"
                autoFocus
                value={textDraftValue}
                onChange={(e) => setTextDraftValue(e.target.value)}
                placeholder="Chart note…"
                className="w-36 h-6 px-1.5 rounded bg-[var(--bg-void)] border border-[var(--border-elevated)] font-mono-num text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
              <button
                type="submit"
                className="arc-pressable h-6 px-2 rounded bg-[var(--cta-bull-bg)] hover:bg-[var(--cta-bull-hover)] text-[var(--accent-foreground)] font-display text-xs font-bold"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => setPendingTextPoint(null)}
                className="arc-pressable h-6 w-6 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)] inline-flex items-center justify-center"
              >
                <X className="w-3 h-3" />
              </button>
            </form>
          )}

          {chartTradeContext && (
            <ChartOrderOverlay
              chartRef={chartRef}
              chartReadyNonce={chartEpoch}
              chartStyle={chartStyle === 'area' ? 'area' : 'candles'}
              disableShiftClick
              getPriceSeries={getMainPriceSeries}
              containerRef={containerRef}
              barsLength={displayBars.length}
              liveSpotSubCents={liveSpotSubCents}
              isPaper={isPaper}
              pickMode={orderPickMode}
              onPickModeChange={setOrderPickMode}
              context={chartTradeContext}
            />
          )}

          {/* Loading / Error State Overlay */}
          {isLoading && displayBars.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--bg-void)]/60">
              <div className="arc-popover inline-flex items-center gap-2 px-3 py-1.5 rounded-md font-mono-num text-xs text-[var(--text-primary)]">
                <RefreshCw className="w-3.5 h-3.5 motion-safe:animate-spin text-[var(--om-bull)]" />
                <span>Loading {symbol} {timeframeLabel} candles…</span>
              </div>
            </div>
          )}

          {errorMessage && displayBars.length === 0 && !isLoading && (
            <div
              data-chart-hud="true"
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              className="absolute inset-0 flex items-center justify-center"
            >
              <div className="arc-popover px-4 py-3 rounded-md border-[var(--tone-bear-border)] text-center space-y-2 max-w-xs">
                <div className="font-mono-num text-xs text-[var(--tone-bear-text)]">{errorMessage}</div>
                <button
                  type="button"
                  onClick={onRefresh}
                  className="arc-pressable h-7 px-3 rounded border border-[var(--border-elevated)] bg-[var(--bg-hover)] hover:brightness-110 text-xs font-medium text-[var(--text-primary)]"
                >
                  Retry
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Chart Footer Strip: Range Jumps + Scale Toggles + Attribution */}
        <div className="h-[26px] shrink-0 px-2.5 bg-[var(--bg-panel)] border-t border-[var(--border-hairline)] flex items-center justify-between gap-2 font-mono-num text-[11px]">
          <div className="flex items-center gap-1">
            {RANGE_PRESETS.map((r) => (
              <button
                key={r.id}
                type="button"
                onClick={() => handleJumpRange(r.id)}
                className="arc-pressable px-1.5 py-0.5 rounded text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-hover)]"
              >
                {r.label}
              </button>
            ))}
            <span className="hidden md:inline text-[var(--text-muted)] ml-2 text-[10px]">
              Source: Robinhood MCP · Local GEX &amp; Est. CVD
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            {gexProfile && gexOptions.enabled && (
              <span className="hidden lg:inline text-[10px] text-[#7A8190] mr-2">
                Net GEX {formatCompactDollars(Math.round(gexProfile.netGexDollars * 100), true)}
              </span>
            )}
            <span
              data-testid="chart-tz-badge"
              title="All chart timestamps are in US Eastern Time (America/New_York)"
              className="px-1.5 py-0.5 rounded bg-white/[0.04] border border-white/[0.08] text-[10px] text-[#9BA1AE] mr-1"
            >
              {getEasternTzAbbrev()}
            </span>
            <button
              type="button"
              onClick={() => setAutoScale((v) => !v)}
              title="Toggle Auto-Scale (A)"
              className={`h-5 px-1.5 rounded text-[10px] font-bold transition-colors ${
                autoScale
                  ? 'bg-[#26A69A]/18 text-[#4DC4B8] border border-[#26A69A]/40'
                  : 'text-[#8F95A0] hover:text-[#F4F5F7] border border-transparent'
              }`}
            >
              A
            </button>
            <button
              type="button"
              onClick={() => setScaleMode((m) => (m === 'log' ? 'normal' : 'log'))}
              title="Toggle Logarithmic Scale (L)"
              className={`h-5 px-1.5 rounded text-[10px] font-bold transition-colors ${
                scaleMode === 'log'
                  ? 'bg-[#26A69A]/18 text-[#4DC4B8] border border-[#26A69A]/40'
                  : 'text-[#8F95A0] hover:text-[#F4F5F7] border border-transparent'
              }`}
            >
              L
            </button>
            <button
              type="button"
              onClick={() => setScaleMode((m) => (m === 'percent' ? 'normal' : 'percent'))}
              title="Toggle Percentage Scale (%)"
              className={`h-5 px-1.5 rounded text-[10px] font-bold transition-colors ${
                scaleMode === 'percent'
                  ? 'bg-[#26A69A]/18 text-[#4DC4B8] border border-[#26A69A]/40'
                  : 'text-[#8F95A0] hover:text-[#F4F5F7] border border-transparent'
              }`}
            >
              %
            </button>
          </div>
        </div>
      </div>
    );
  },
);
ChartCanvas.displayName = 'ChartCanvas';
