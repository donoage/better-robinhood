import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  createChart,
  createTextWatermark,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type AreaData,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type IRange,
  type ISeriesApi,
  type ITextWatermarkPluginApi,
  type LineData,
  type LineWidth,
  type LogicalRange,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { isGthCurbEligibleSymbol, SUBCENTS_PER_DOLLAR } from '@better-robinhood/shared';
import {
  computeEmaWithTailState,
  computeIntradayVwapWithTailState,
  sanitizeCandleBars,
  stepEmaTail,
  stepVwapTail,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
  type EmaTailState,
  type VwapTailState,
} from '../lib/chartsAndAnalytics';
import {
  attachChartWheelInteractions,
  canMutateLiveCandle,
  computePreservedLogicalRangeAfterSetData,
  computeSessionReferenceOpen,
  computeSyncedLogicalRange,
  EXCLUDE_FROM_PRICE_AUTOSCALE,
  getEasternChartTimeOptions,
  getLiveRolloverBucketSec,
  getOpenMarketChartPalette,
  isTickInCandleBucket,
  sanitizeTickerSymbol,
  type OpenMarketChartPalette,
} from '../lib/chartUtils';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import {
  makeEquityInstrumentKey,
  publishChartHover,
  subscribeLadderHover,
} from '../lib/ladderChartSync';
import { Maximize2, Minimize2 } from 'lucide-react';
import { TickerLogo } from './TickerLogo';
import { ChartOrderOverlay, type ChartTradeContext } from './ChartOrderOverlay';
import { shallowEqualChartTradeContext } from '../lib/chartOrderOverlay';

export interface ChartSyncPeer {
  applyTimeRange: (
    timeRange: IRange<Time> | null,
    logicalRange: LogicalRange | null,
    sourceLastIdx: number,
  ) => void;
  applyCrosshair: (timeSec: number | null) => void;
  fitContent: () => void;
}

export interface ChartSyncBus {
  isEnabled: () => boolean;
  getLastSyncedRange?: () => {
    timeRange: IRange<Time> | null;
    logicalRange: LogicalRange | null;
    sourceLastIdx: number;
  } | null;
  register: (slotIndex: number, peer: ChartSyncPeer) => () => void;
  startDragLeader: (slotIndex: number) => void;
  endDragLeader: (slotIndex: number) => void;
  claimWheelLeader: (slotIndex: number) => void;
  isRangeLeader: (slotIndex: number) => boolean;
  clearRangeLeader: () => void;
  broadcastRange: (
    sourceSlot: number,
    timeRange: IRange<Time> | null,
    logicalRange: LogicalRange | null,
    sourceLastIdx: number,
  ) => void;
  broadcastCrosshair: (sourceSlot: number, timeSec: number | null) => void;
  fitAll: () => void;
  clearAllCrosshairs: () => void;
}

const RIGHT_OFFSET_BARS = 10;
const DEFAULT_INITIAL_VISIBLE_BARS = 160;

export {
  canMutateLiveCandle,
  computeSessionReferenceOpen,
  getOpenMarketChartPalette,
  isTickInCandleBucket,
  useIsPaperTheme,
  type OpenMarketChartPalette,
};

export interface TilePriceLineSpec {
  price: number;
  title: string;
  color: string;
  lineStyle: 'dashed' | 'dotted' | 'solid';
  lineWidth?: LineWidth;
}

export interface MultiChartTileProps {
  slotIndex: number;
  symbol: string;
  seriesKey?: string;
  testId?: string;
  displayLabel?: string;
  displayBadge?: string;
  badgeTone?: 'call' | 'put';
  watermarkText?: string;
  referenceCloseSubCents?: number | null;
  readOnlySymbol?: boolean;
  emptyStateText?: string;
  interval: ChartInterval;
  bounds: ChartBounds;
  bars: readonly CandleBar[];
  liveSpotSubCents: number | null;
  isLinkedActive: boolean;
  isMaximized: boolean;
  isLoading: boolean;
  hasTradablePosition: boolean;
  priceLinesSignature: string;
  priceLines: readonly TilePriceLineSpec[];
  syncBus?: ChartSyncBus;
  onChangeSymbol: (slotIndex: number, nextSymbol: string) => void;
  onLinkToChain: (symbol: string, openBlade?: boolean) => void;
  onPickChartTrigger: (symbol: string, targetSubCents: number) => void;
  onToggleMaximize: (slotIndex: number) => void;
  chartTradeContext?: ChartTradeContext | null;
}

function findBarAtOrBefore(bars: readonly CandleBar[], timeSec: number): CandleBar | null {
  const n = bars.length;
  if (n === 0) return null;
  if (timeSec < bars[0]!.timeSec) return null;
  if (timeSec >= bars[n - 1]!.timeSec) return bars[n - 1]!;
  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const t = bars[mid]!.timeSec;
    if (t === timeSec) return bars[mid]!;
    if (t < timeSec) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi >= 0 ? bars[hi]! : null;
}

function formatVolCompact(vol: number): string {
  if (!Number.isFinite(vol) || vol <= 0) return '0';
  if (vol >= 1_000_000) return `${(vol / 1_000_000).toFixed(1)}M`;
  if (vol >= 1_000) return `${(vol / 1_000).toFixed(0)}k`;
  return String(Math.round(vol));
}

function formatOhlcvLine(o: number, h: number, l: number, c: number, v: number): string {
  if (!Number.isFinite(o) || !Number.isFinite(h) || !Number.isFinite(l) || !Number.isFinite(c)) {
    return '';
  }
  return `O ${o.toFixed(2)}  H ${h.toFixed(2)}  L ${l.toFixed(2)}  C ${c.toFixed(2)}  V ${formatVolCompact(v)}`;
}

function toChartLineStyle(style: TilePriceLineSpec['lineStyle']): LineStyle {
  if (style === 'dotted') return LineStyle.Dotted;
  if (style === 'solid') return LineStyle.Solid;
  return LineStyle.Dashed;
}

const MultiChartTileInner: React.FC<MultiChartTileProps> = ({
  slotIndex,
  symbol,
  seriesKey,
  testId,
  displayLabel,
  displayBadge,
  badgeTone,
  watermarkText,
  referenceCloseSubCents,
  readOnlySymbol = false,
  emptyStateText,
  interval,
  bounds,
  bars,
  liveSpotSubCents,
  isLinkedActive,
  isMaximized,
  isLoading,
  hasTradablePosition,
  priceLinesSignature,
  priceLines,
  syncBus,
  onChangeSymbol,
  onLinkToChain,
  onPickChartTrigger,
  onToggleMaximize,
  chartTradeContext = null,
}) => {
  const effectiveSeriesKey = seriesKey ?? symbol;
  const effectiveLabel = displayLabel ?? symbol;
  const effectiveWatermark = watermarkText ?? displayLabel ?? symbol;
  const [editingSymbol, setEditingSymbol] = useState(false);
  const [symbolDraft, setSymbolDraft] = useState(symbol);
  const [chartStyle, setChartStyle] = useState<'candles' | 'area'>('candles');
  const [showVwap, setShowVwap] = useState(true);
  const [showEma, setShowEma] = useState(false);
  const [pickMode, setPickMode] = useState(false);
  const [chartReadyNonce, setChartReadyNonce] = useState(0);
  const [isScrolledBackFromLive, setIsScrolledBackFromLive] = useState(false);
  const [tileWidth, setTileWidth] = useState<number>(600);
  const isPaper = useIsPaperTheme();
  const isPaperRef = useRef(isPaper);
  isPaperRef.current = isPaper;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const ohlcvRef = useRef<HTMLSpanElement | null>(null);
  const symbolInputRef = useRef<HTMLInputElement | null>(null);

  // lightweight-charts v5.4 imperative refs (zero React re-renders on hover/ticks)
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const areaSeriesRef = useRef<ISeriesApi<'Area'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ema9SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ema20SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const watermarkRef = useRef<ITextWatermarkPluginApi<Time> | null>(null);
  const activePriceLinesRef = useRef<
    Array<{ series: ISeriesApi<'Candlestick'> | ISeriesApi<'Area'>; line: IPriceLine }>
  >([]);
  const ladderHoverLineRef = useRef<IPriceLine | null>(null);
  const ladderHoverSeriesRef = useRef<ISeriesApi<'Candlestick'> | ISeriesApi<'Area'> | null>(null);
  const externalLadderCrosshairActiveRef = useRef(false);
  const instrumentKey =
    seriesKey && seriesKey.startsWith('opt:')
      ? seriesKey
      : makeEquityInstrumentKey(symbol);
  const instrumentKeyRef = useRef(instrumentKey);
  instrumentKeyRef.current = instrumentKey;
  const lastBarRef = useRef<CandleBar | null>(null);
  const barsRef = useRef<CandleBar[]>([]);
  const prevBarsLenRef = useRef<number>(0);
  const isScrolledBackRef = useRef<boolean>(false);
  const snapToLiveRef = useRef<(() => void) | null>(null);
  const linkClickTimerRef = useRef<number | null>(null);
  const lastTileTapMsRef = useRef<number>(0);
  const areaHydratedRef = useRef<boolean>(false);
  const missedHiddenTickRef = useRef<boolean>(false);
  const [visResumeNonce, setVisResumeNonce] = useState<number>(0);
  const resizeRafRef = useRef<number | null>(null);
  const isCrosshairActiveRef = useRef<boolean>(false);
  const fittedContextKeyRef = useRef<string>('');
  const userHasInteractedRef = useRef<boolean>(false);
  const lastContainerWidthRef = useRef<number>(0);
  const suppressRangeEmitRef = useRef<boolean>(false);
  const suppressCrosshairEmitRef = useRef<boolean>(false);
  const hasHoveredOwnPlotRef = useRef<boolean>(false);
  const fitSkipRafRef = useRef<number | null>(null);
  const showVwapRef = useRef<boolean>(showVwap);
  showVwapRef.current = showVwap;
  const showEmaRef = useRef<boolean>(showEma);
  showEmaRef.current = showEma;
  const vwapTailStateRef = useRef<VwapTailState | null>(null);
  const ema9TailStateRef = useRef<EmaTailState | null>(null);
  const ema20TailStateRef = useRef<EmaTailState | null>(null);
  const lastIncrementalBarsRef = useRef<readonly CandleBar[] | null>(null);
  const vwapHydratedIntervalRef = useRef<ChartInterval | null>(null);

  // Latest prop/state refs for imperative chart event handlers
  const slotIndexRef = useRef(slotIndex);
  slotIndexRef.current = slotIndex;
  const syncBusRef = useRef(syncBus);
  syncBusRef.current = syncBus;
  const symbolRef = useRef(symbol);
  symbolRef.current = symbol;
  const watermarkTextRef = useRef(effectiveWatermark);
  watermarkTextRef.current = effectiveWatermark;
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const chartStyleRef = useRef<'candles' | 'area'>(chartStyle);
  chartStyleRef.current = chartStyle;
  const pickModeRef = useRef(pickMode);
  pickModeRef.current = pickMode;
  const hasTradablePosRef = useRef(hasTradablePosition);
  hasTradablePosRef.current = hasTradablePosition;
  const onPickChartTriggerRef = useRef(onPickChartTrigger);
  onPickChartTriggerRef.current = onPickChartTrigger;
  const hasInteractiveTradeRef = useRef(Boolean(chartTradeContext));
  hasInteractiveTradeRef.current = Boolean(chartTradeContext);
  const getActivePriceSeries = useCallback(
    () =>
      chartStyleRef.current === 'area' && areaSeriesRef.current
        ? areaSeriesRef.current
        : candleSeriesRef.current,
    [],
  );
  const priceLinesPropRef = useRef(priceLines);
  priceLinesPropRef.current = priceLines;
  const liveSpotRef = useRef(liveSpotSubCents);
  liveSpotRef.current = liveSpotSubCents;

  // Turn off pick mode whenever symbol changes or position is no longer tradable
  useEffect(() => {
    setPickMode(false);
  }, [symbol]);

  useEffect(() => {
    if (!hasTradablePosition && !chartTradeContext) setPickMode(false);
  }, [hasTradablePosition, chartTradeContext]);

  // Allow Esc to cancel chart price-pick mode cleanly (capture phase so it fires before global useHotkeys)
  useEffect(() => {
    if (!pickMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setPickMode(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [pickMode]);

  useEffect(() => {
    return () => {
      if (linkClickTimerRef.current !== null) {
        window.clearTimeout(linkClickTimerRef.current);
        linkClickTimerRef.current = null;
      }
    };
  }, [symbol, readOnlySymbol]);

  useEffect(() => {
    if (!editingSymbol) {
      setSymbolDraft(symbol);
    } else {
      symbolInputRef.current?.focus();
      symbolInputRef.current?.select();
    }
  }, [editingSymbol, symbol]);

  const sanitizedBars = useMemo(() => sanitizeCandleBars(bars), [bars]);

  // Compute live spot + session %chg pill from liveSpotSubCents or last bar
  const lastBar = sanitizedBars[sanitizedBars.length - 1] ?? null;
  const displaySpot =
    liveSpotSubCents && Number.isFinite(liveSpotSubCents) && liveSpotSubCents > 0
      ? liveSpotSubCents / SUBCENTS_PER_DOLLAR
      : lastBar && Number.isFinite(lastBar.close)
        ? lastBar.close
        : null;
  const sessionRefOpen = useMemo(
    () => computeSessionReferenceOpen(sanitizedBars, interval),
    [sanitizedBars, interval],
  );
  const refOpen =
    referenceCloseSubCents != null &&
    Number.isFinite(referenceCloseSubCents) &&
    referenceCloseSubCents > 0
      ? referenceCloseSubCents / SUBCENTS_PER_DOLLAR
      : sessionRefOpen;
  const chgPct =
    displaySpot !== null &&
    Number.isFinite(displaySpot) &&
    refOpen !== null &&
    Number.isFinite(refOpen) &&
    refOpen > 0
      ? ((displaySpot - refOpen) / refOpen) * 100
      : null;
  const isPositive = (chgPct ?? 0) >= 0;
  const isPositiveRef = useRef(isPositive);
  isPositiveRef.current = isPositive;

  // Mount lightweight-charts v5.4 ONCE per tile lifecycle
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const palette = getOpenMarketChartPalette(isPaperRef.current);
    const initialEasternTimeOpts = getEasternChartTimeOptions({
      isInterday:
        intervalRef.current === 'day' ||
        intervalRef.current === 'week' ||
        intervalRef.current === 'month',
      secondsVisible:
        intervalRef.current === '15second' || intervalRef.current === '30second',
    });

    const chart = createChart(el, {
      autoSize: true,
      localization: initialEasternTimeOpts.localization,
      layout: {
        background: { type: ColorType.Solid, color: palette.canvasBg },
        textColor: palette.axisText,
        fontFamily:
          "'Azeret Mono', 'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
        fontSize: 10,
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
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: palette.crosshairLabelBg,
        },
        horzLine: {
          color: palette.crosshairLine,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: palette.crosshairLabelBg,
        },
      },
      rightPriceScale: {
        borderColor: palette.scaleBorder,
        scaleMargins: { top: 0.14, bottom: 0.12 },
        entireTextOnly: true,
      },
      timeScale: {
        borderColor: palette.scaleBorder,
        ...initialEasternTimeOpts.timeScale,
        rightOffset: RIGHT_OFFSET_BARS,
        fixLeftEdge: false,
        fixRightEdge: false,
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: false,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
      },
    });

    const firstPane = chart.panes()[0];
    if (firstPane) {
      watermarkRef.current = createTextWatermark(firstPane, {
        horzAlign: 'center',
        vertAlign: 'center',
        lines: [
          {
            text: watermarkTextRef.current,
            color: palette.watermark,
            fontSize: watermarkTextRef.current.length > 6 ? 26 : 42,
            fontStyle: 'bold',
            fontFamily: "'Geist', 'Inter', system-ui, sans-serif",
          },
        ],
      });
    }

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: palette.upCandle,
      downColor: palette.downCandle,
      borderVisible: false,
      borderUpColor: palette.upCandle,
      borderDownColor: palette.downCandle,
      wickUpColor: palette.upCandle,
      wickDownColor: palette.downCandle,
      priceLineColor: palette.priceLine,
      priceLineWidth: 1,
      priceLineStyle: LineStyle.Dotted,
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.86, bottom: 0 },
    });

    const vwapSeries = chart.addSeries(LineSeries, {
      color: palette.vwap,
      lineWidth: 1,
      lineStyle: LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
      autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    areaSeriesRef.current = null;
    volumeSeriesRef.current = volumeSeries;
    vwapSeriesRef.current = vwapSeries;
    ema9SeriesRef.current = null;
    ema20SeriesRef.current = null;
    setChartReadyNonce((n) => n + 1);

    const handleCrosshairMove = (param: MouseEventParams<Time>) => {
      const targetEl = ohlcvRef.current;
      // Only real user pointer events (`param.sourceEvent !== undefined`) broadcast hover positions;
      // programmatic updates (candleSeries.update, setData, rAF redraws) have sourceEvent === undefined.
      const isRealUserPointer = param.sourceEvent !== undefined;

      // Publish live Y-axis price to paired DOM ladder (60fps, zero React re-renders)
      if (isRealUserPointer && !suppressCrosshairEmitRef.current) {
        const hoverSeries =
          chartStyleRef.current === 'area' && areaSeriesRef.current
            ? areaSeriesRef.current
            : candleSeries;
        const hoverPx = param.point ? hoverSeries.coordinateToPrice(param.point.y) : null;
        if (hoverPx !== null && Number.isFinite(hoverPx) && hoverPx > 0) {
          publishChartHover({
            instrumentKey: instrumentKeyRef.current,
            priceSubCents: Math.round(hoverPx * SUBCENTS_PER_DOLLAR),
          });
        } else {
          publishChartHover(null);
        }
      }

      if (param.point && param.time !== undefined) {
        const isArea = chartStyleRef.current === 'area';
        const vData = param.seriesData.get(volumeSeries) as HistogramData<Time> | undefined;

        if (!isArea) {
          const cData = param.seriesData.get(candleSeries) as CandlestickData<Time> | undefined;
          if (cData && typeof cData.open === 'number') {
            isCrosshairActiveRef.current = true;
            const vol = vData && typeof vData.value === 'number' ? vData.value : 0;
            if (targetEl) {
              targetEl.textContent = formatOhlcvLine(
                cData.open,
                cData.high,
                cData.low,
                cData.close,
                vol,
              );
            }
            if (
              isRealUserPointer &&
              !suppressCrosshairEmitRef.current &&
              typeof param.time === 'number' &&
              syncBusRef.current?.isEnabled()
            ) {
              hasHoveredOwnPlotRef.current = true;
              syncBusRef.current.broadcastCrosshair(slotIndexRef.current, param.time);
            }
            return;
          }
        } else {
          const curAreaSeries = areaSeriesRef.current;
          const aData = curAreaSeries
            ? (param.seriesData.get(curAreaSeries) as AreaData<Time> | undefined)
            : undefined;
          if (aData && typeof aData.value === 'number' && typeof param.time === 'number') {
            isCrosshairActiveRef.current = true;
            const bar = findBarAtOrBefore(barsRef.current, param.time);
            const vol = vData && typeof vData.value === 'number' ? vData.value : bar?.volume ?? 0;
            if (targetEl) {
              if (bar && bar.timeSec === param.time) {
                targetEl.textContent = formatOhlcvLine(
                  bar.open,
                  bar.high,
                  bar.low,
                  bar.close,
                  vol,
                );
              } else {
                targetEl.textContent = `C ${aData.value.toFixed(2)}  V ${formatVolCompact(vol)}`;
              }
            }
            if (
              isRealUserPointer &&
              !suppressCrosshairEmitRef.current &&
              syncBusRef.current?.isEnabled()
            ) {
              hasHoveredOwnPlotRef.current = true;
              syncBusRef.current.broadcastCrosshair(slotIndexRef.current, param.time);
            }
            return;
          }
        }
      }

      isCrosshairActiveRef.current = false;
      const latest = lastBarRef.current;
      if (targetEl) {
        targetEl.textContent = latest
          ? formatOhlcvLine(latest.open, latest.high, latest.low, latest.close, latest.volume)
          : '';
      }
      // Clear sibling crosshairs when cursor leaves plot canvas onto price/time axes or out of tile
      // (chart.clearCrosshairPosition uses skipEvent=true and never reaches here)
      if (
        (isRealUserPointer || (!param.point && hasHoveredOwnPlotRef.current)) &&
        !suppressCrosshairEmitRef.current &&
        syncBusRef.current?.isEnabled()
      ) {
        hasHoveredOwnPlotRef.current = false;
        syncBusRef.current.broadcastCrosshair(slotIndexRef.current, null);
      }
    };

    const scheduleFitSkipRaf = () => {
      if (fitSkipRafRef.current !== null) {
        window.cancelAnimationFrame(fitSkipRafRef.current);
      }
      fitSkipRafRef.current = window.requestAnimationFrame(() => {
        fitSkipRafRef.current = window.requestAnimationFrame(() => {
          fitSkipRafRef.current = null;
        });
      });
    };

    const updateScrolledBackState = (range: LogicalRange | null) => {
      const barsLen = barsRef.current.length;
      const next = Boolean(
        range && Number.isFinite(range.to) && barsLen > 0 && range.to < barsLen - 5,
      );
      if (next !== isScrolledBackRef.current) {
        isScrolledBackRef.current = next;
        setIsScrolledBackFromLive(next);
      }
    };

    const handleVisibleLogicalRangeChange = (logicalRange: LogicalRange | null) => {
      if (logicalRange) {
        updateScrolledBackState(logicalRange);
      }
      if (
        suppressRangeEmitRef.current ||
        fitSkipRafRef.current !== null ||
        !logicalRange
      ) {
        return;
      }
      const isLeader = syncBusRef.current?.isRangeLeader(slotIndexRef.current) ?? false;
      if (isLeader) {
        userHasInteractedRef.current = true;
      }
      if (!syncBusRef.current?.isEnabled() || !isLeader) {
        return;
      }
      const timeRange = chart.timeScale().getVisibleRange();
      const sourceLastIdx = Math.max(0, barsRef.current.length - 1);
      syncBusRef.current.broadcastRange(slotIndexRef.current, timeRange, logicalRange, sourceLastIdx);
    };

    // Drag leadership is pinned on pointerdown/touchstart until window pointerup/touchend/blur
    // (never hijacked when dragging across a sibling tile, never expires during slow drags!)
    // Note: do NOT set userHasInteractedRef on bare pointerdown — only on actual range change / wheel / sync!
    const handleStartDrag = () => {
      syncBusRef.current?.startDragLeader(slotIndexRef.current);
    };

    const handleEndDrag = () => {
      syncBusRef.current?.endDragLeader(slotIndexRef.current);
    };

    const handlePointerLeave = () => {
      publishChartHover(null);
      if (hasHoveredOwnPlotRef.current && syncBusRef.current?.isEnabled()) {
        hasHoveredOwnPlotRef.current = false;
        syncBusRef.current.broadcastCrosshair(slotIndexRef.current, null);
      }
    };

    const detachWheelInteractions = attachChartWheelInteractions({
      el,
      getChart: () => chartRef.current,
      hasBars: () => barsRef.current.length > 0,
      onPinchOrScrollStart: () => {
        userHasInteractedRef.current = true;
        syncBusRef.current?.claimWheelLeader(slotIndexRef.current);
      },
      onBeforeHorizontalShift: () => {
        syncBusRef.current?.claimWheelLeader(slotIndexRef.current);
      },
    });

    const resetChartView = () => {
      if (chartRef.current !== chart) return;
      userHasInteractedRef.current = false;
      try {
        const panes = typeof chart.panes === 'function' ? chart.panes() : [];
        const paneCount = Math.max(1, panes.length);
        for (let paneIdx = 0; paneIdx < paneCount; paneIdx += 1) {
          try {
            chart.priceScale('right', paneIdx).applyOptions({ autoScale: true });
          } catch {
            // ignore missing right price scale
          }
          try {
            chart.priceScale('left', paneIdx).applyOptions({ autoScale: true });
          } catch {
            // ignore missing left price scale
          }
        }
      } catch {
        // ignore if chart disposed
      }
      scheduleFitSkipRaf();
      const count = barsRef.current.length;
      suppressRangeEmitRef.current = true;
      try {
        if (count > 0) {
          const fromIdx =
            count > DEFAULT_INITIAL_VISIBLE_BARS ? count - DEFAULT_INITIAL_VISIBLE_BARS : -1;
          chart.timeScale().setVisibleLogicalRange({
            from: fromIdx,
            to: count - 1 + RIGHT_OFFSET_BARS,
          });
        } else {
          chart.timeScale().fitContent();
        }
        isScrolledBackRef.current = false;
        setIsScrolledBackFromLive(false);
      } catch {
        // ignore transient range errors if chart cleared mid-frame
      } finally {
        suppressRangeEmitRef.current = false;
      }
    };

    const snapToLiveEdge = () => {
      if (chartRef.current !== chart) return;
      const count = barsRef.current.length;
      if (count <= 0) return;
      const ts = chart.timeScale();
      const cur = ts.getVisibleLogicalRange();
      const span =
        cur && Number.isFinite(cur.from) && Number.isFinite(cur.to) && cur.to > cur.from
          ? Math.max(10, cur.to - cur.from)
          : Math.min(DEFAULT_INITIAL_VISIBLE_BARS, count) + RIGHT_OFFSET_BARS;
      const nextTo = count - 1 + RIGHT_OFFSET_BARS;
      const nextRange = { from: nextTo - span, to: nextTo };
      suppressRangeEmitRef.current = true;
      try {
        ts.setVisibleLogicalRange(nextRange);
        isScrolledBackRef.current = false;
        setIsScrolledBackFromLive(false);
      } catch {
        // ignore transient range errors
      } finally {
        suppressRangeEmitRef.current = false;
      }
      if (syncBusRef.current?.isEnabled()) {
        syncBusRef.current.broadcastRange(
          slotIndexRef.current,
          ts.getVisibleRange(),
          nextRange as LogicalRange,
          count - 1,
        );
      }
    };
    snapToLiveRef.current = snapToLiveEdge;

    const handleDoubleClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.defaultPrevented) return;
      if (pickModeRef.current || e.shiftKey) return;
      if (
        e.target instanceof Element &&
        e.target.closest('button, input, select, textarea, a, [role="button"]')
      ) {
        return;
      }
      if (syncBusRef.current?.isEnabled()) {
        syncBusRef.current.fitAll();
      } else {
        resetChartView();
      }
    };

    el.addEventListener('pointerdown', handleStartDrag, { capture: true, passive: true });
    el.addEventListener('touchstart', handleStartDrag, { capture: true, passive: true });
    window.addEventListener('pointerup', handleEndDrag, { passive: true });
    window.addEventListener('pointercancel', handleEndDrag, { passive: true });
    window.addEventListener('touchend', handleEndDrag, { passive: true });
    window.addEventListener('blur', handleEndDrag, { passive: true });
    el.addEventListener('pointerleave', handlePointerLeave, { passive: true });
    el.addEventListener('dblclick', handleDoubleClick);

    const handleClick = (param: MouseEventParams<Time>) => {
      if (hasInteractiveTradeRef.current) return;
      const wantPick = pickModeRef.current || Boolean(param.sourceEvent?.shiftKey);
      if (!wantPick || !hasTradablePosRef.current || !param.point) return;
      const activePriceSeries =
        chartStyleRef.current === 'area' && areaSeriesRef.current
          ? areaSeriesRef.current
          : candleSeries;
      const price = activePriceSeries.coordinateToPrice(param.point.y);
      if (price === null || !Number.isFinite(price) || price <= 0) return;
      setPickMode(false);
      onPickChartTriggerRef.current(symbolRef.current, Math.round(price * SUBCENTS_PER_DOLLAR));
    };

    const initialW = el.clientWidth;
    if (initialW > 0) {
      setTileWidth(Math.round(initialW));
      lastContainerWidthRef.current = initialW;
    }

    const resizeObs =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            if (chartRef.current !== chart) return;
            const w = entries[0]?.contentRect?.width ?? 0;
            if (!Number.isFinite(w) || w <= 0) return;
            if (resizeRafRef.current !== null) {
              window.cancelAnimationFrame(resizeRafRef.current);
            }
            resizeRafRef.current = window.requestAnimationFrame(() => {
              resizeRafRef.current = null;
              if (chartRef.current !== chart) return;
              const roundedW = Math.round(w);
              setTileWidth((prev) => (Math.abs(prev - roundedW) >= 8 ? roundedW : prev));
              const prevW = lastContainerWidthRef.current;
              if (Math.abs(w - prevW) > 32) {
                lastContainerWidthRef.current = w;
                const count = barsRef.current.length;
                if (!userHasInteractedRef.current && count > 0) {
                  scheduleFitSkipRaf();
                  suppressRangeEmitRef.current = true;
                  try {
                    const fromIdx =
                      count > DEFAULT_INITIAL_VISIBLE_BARS ? count - DEFAULT_INITIAL_VISIBLE_BARS : -1;
                    chart.timeScale().setVisibleLogicalRange({
                      from: fromIdx,
                      to: count - 1 + RIGHT_OFFSET_BARS,
                    });
                  } catch {
                    // ignore if chart is tearing down or empty
                  } finally {
                    suppressRangeEmitRef.current = false;
                  }
                }
              }
            });
          })
        : null;
    if (resizeObs) resizeObs.observe(el);

    chart.subscribeCrosshairMove(handleCrosshairMove);
    chart.timeScale().subscribeVisibleLogicalRangeChange(handleVisibleLogicalRangeChange);
    chart.subscribeClick(handleClick);

    return () => {
      resizeObs?.disconnect();
      detachWheelInteractions();
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      if (fitSkipRafRef.current !== null) {
        window.cancelAnimationFrame(fitSkipRafRef.current);
        fitSkipRafRef.current = null;
      }
      el.removeEventListener('pointerdown', handleStartDrag, { capture: true });
      el.removeEventListener('touchstart', handleStartDrag, { capture: true });
      window.removeEventListener('pointerup', handleEndDrag);
      window.removeEventListener('pointercancel', handleEndDrag);
      window.removeEventListener('touchend', handleEndDrag);
      window.removeEventListener('blur', handleEndDrag);
      el.removeEventListener('pointerleave', handlePointerLeave);
      el.removeEventListener('dblclick', handleDoubleClick);
      chart.unsubscribeCrosshairMove(handleCrosshairMove);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleVisibleLogicalRangeChange);
      chart.unsubscribeClick(handleClick);
      try {
        watermarkRef.current?.detach();
      } catch {
        // ignore if already detached
      }
      watermarkRef.current = null;
      snapToLiveRef.current = null;
      activePriceLinesRef.current = [];
      ladderHoverLineRef.current = null;
      ladderHoverSeriesRef.current = null;
      externalLadderCrosshairActiveRef.current = false;
      publishChartHover(null);
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      areaSeriesRef.current = null;
      volumeSeriesRef.current = null;
      vwapSeriesRef.current = null;
      ema9SeriesRef.current = null;
      ema20SeriesRef.current = null;
      lastBarRef.current = null;
      barsRef.current = [];
      prevBarsLenRef.current = 0;
      vwapTailStateRef.current = null;
      ema9TailStateRef.current = null;
      ema20TailStateRef.current = null;
      fittedContextKeyRef.current = '';
    };
  }, []);

  // Register imperative sync peer with MultiChartGrid sync bus (zero React re-renders!)
  useEffect(() => {
    if (!syncBus) return;
    return syncBus.register(slotIndex, {
      applyTimeRange: (timeRange, logicalRange, sourceLastIdx) => {
        const chart = chartRef.current;
        if (!chart) return;
        const ownBars = barsRef.current;
        if (ownBars.length === 0) return;
        userHasInteractedRef.current = true;
        suppressRangeEmitRef.current = true;
        try {
          const mapped = computeSyncedLogicalRange(ownBars, timeRange, logicalRange, sourceLastIdx);
          if (mapped) {
            try {
              chart.timeScale().setVisibleLogicalRange(mapped);
              return;
            } catch {
              // fall through to timeRange
            }
          }
          if (
            timeRange &&
            typeof timeRange.from === 'number' &&
            typeof timeRange.to === 'number' &&
            timeRange.from < timeRange.to &&
            ownBars[0]!.timeSec <= timeRange.to &&
            ownBars[ownBars.length - 1]!.timeSec >= timeRange.from
          ) {
            try {
              chart.timeScale().setVisibleRange(timeRange);
            } catch {
              // ignore when tile has no bars yet
            }
          }
        } finally {
          suppressRangeEmitRef.current = false;
        }
      },
      applyCrosshair: (timeSec) => {
        const chart = chartRef.current;
        const activePriceSeries =
          chartStyleRef.current === 'area' ? areaSeriesRef.current : candleSeriesRef.current;
        if (!chart || !activePriceSeries) return;
        suppressCrosshairEmitRef.current = true;
        try {
          if (timeSec === null) {
            chart.clearCrosshairPosition();
            isCrosshairActiveRef.current = false;
            const latest = lastBarRef.current;
            if (ohlcvRef.current) {
              ohlcvRef.current.textContent = latest
                ? formatOhlcvLine(latest.open, latest.high, latest.low, latest.close, latest.volume)
                : '';
            }
            return;
          }
          const bar = findBarAtOrBefore(barsRef.current, timeSec);
          if (!bar) {
            chart.clearCrosshairPosition();
            isCrosshairActiveRef.current = false;
            const latest = lastBarRef.current;
            if (ohlcvRef.current) {
              ohlcvRef.current.textContent = latest
                ? formatOhlcvLine(latest.open, latest.high, latest.low, latest.close, latest.volume)
                : '';
            }
            return;
          }
          chart.setCrosshairPosition(bar.close, bar.timeSec as UTCTimestamp, activePriceSeries);
          isCrosshairActiveRef.current = true;
          if (ohlcvRef.current) {
            ohlcvRef.current.textContent = formatOhlcvLine(
              bar.open,
              bar.high,
              bar.low,
              bar.close,
              bar.volume,
            );
          }
        } catch {
          // ignore if series empty
        } finally {
          suppressCrosshairEmitRef.current = false;
        }
      },
      fitContent: () => {
        const chart = chartRef.current;
        if (!chart) return;
        userHasInteractedRef.current = false;
        try {
          chart.priceScale('right').applyOptions({ autoScale: true });
        } catch {
          // ignore if chart disposed
        }
        if (fitSkipRafRef.current !== null) {
          window.cancelAnimationFrame(fitSkipRafRef.current);
        }
        fitSkipRafRef.current = window.requestAnimationFrame(() => {
          fitSkipRafRef.current = window.requestAnimationFrame(() => {
            fitSkipRafRef.current = null;
          });
        });
        const count = barsRef.current.length;
        suppressRangeEmitRef.current = true;
        try {
          if (count > 0) {
            const fromIdx =
              count > DEFAULT_INITIAL_VISIBLE_BARS ? count - DEFAULT_INITIAL_VISIBLE_BARS : -1;
            chart.timeScale().setVisibleLogicalRange({
              from: fromIdx,
              to: count - 1 + RIGHT_OFFSET_BARS,
            });
          } else {
            chart.timeScale().fitContent();
          }
          isScrolledBackRef.current = false;
          setIsScrolledBackFromLive(false);
        } finally {
          suppressRangeEmitRef.current = false;
        }
      },
    });
  }, [slotIndex, syncBus]);

  // Subscribe to DOM Price Ladder hover -> move horizontal crosshair & dashed price line in real time (60fps, 0 re-renders)
  useEffect(() => {
    const clearLadderHoverOverlay = () => {
      if (ladderHoverLineRef.current && ladderHoverSeriesRef.current) {
        try {
          ladderHoverSeriesRef.current.removePriceLine(ladderHoverLineRef.current);
        } catch {
          // ignore if series disposed
        }
      }
      ladderHoverLineRef.current = null;
      ladderHoverSeriesRef.current = null;
      if (externalLadderCrosshairActiveRef.current) {
        externalLadderCrosshairActiveRef.current = false;
        const chart = chartRef.current;
        if (chart) {
          suppressCrosshairEmitRef.current = true;
          try {
            chart.clearCrosshairPosition();
          } catch {
            // ignore if disposed
          } finally {
            suppressCrosshairEmitRef.current = false;
          }
        }
      }
    };

    const unsub = subscribeLadderHover((ev) => {
      const chart = chartRef.current;
      const activeSeries =
        chartStyleRef.current === 'area' && areaSeriesRef.current
          ? areaSeriesRef.current
          : candleSeriesRef.current;
      if (
        !ev ||
        ev.instrumentKey !== instrumentKey ||
        ev.priceSubCents <= 0 ||
        !chart ||
        !activeSeries
      ) {
        clearLadderHoverOverlay();
        return;
      }

      const priceDollars = ev.priceSubCents / SUBCENTS_PER_DOLLAR;
      const lineColor =
        ev.side === 'buy' ? '#33B8AB' : ev.side === 'sell' ? '#DE6E62' : '#E8C684';
      const title = ev.side === 'buy' ? 'BUY' : ev.side === 'sell' ? 'SELL' : 'DOM';

      if (
        ladderHoverSeriesRef.current !== activeSeries &&
        ladderHoverLineRef.current &&
        ladderHoverSeriesRef.current
      ) {
        try {
          ladderHoverSeriesRef.current.removePriceLine(ladderHoverLineRef.current);
        } catch {
          // ignore
        }
        ladderHoverLineRef.current = null;
        ladderHoverSeriesRef.current = null;
      }

      try {
        if (!ladderHoverLineRef.current) {
          ladderHoverLineRef.current = activeSeries.createPriceLine({
            price: priceDollars,
            color: lineColor,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title,
          });
          ladderHoverSeriesRef.current = activeSeries;
        } else {
          ladderHoverLineRef.current.applyOptions({
            price: priceDollars,
            color: lineColor,
            title,
          });
        }

        const latest = lastBarRef.current;
        if (latest) {
          suppressCrosshairEmitRef.current = true;
          try {
            chart.setCrosshairPosition(priceDollars, latest.timeSec as UTCTimestamp, activeSeries);
            externalLadderCrosshairActiveRef.current = true;
          } finally {
            suppressCrosshairEmitRef.current = false;
          }
        }
      } catch {
        // ignore transient series/chart errors
      }
    });

    return () => {
      unsub();
      clearLadderHoverOverlay();
    };
  }, [instrumentKey]);

  // Live Dark <-> Warm Paper theme updates via applyOptions (zero chart remount!)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: palette.canvasBg },
        textColor: palette.axisText,
      },
      grid: {
        vertLines: { color: palette.gridLine },
        horzLines: { color: palette.gridLine },
      },
      crosshair: {
        vertLine: {
          color: palette.crosshairLine,
          labelBackgroundColor: palette.crosshairLabelBg,
        },
        horzLine: {
          color: palette.crosshairLine,
          labelBackgroundColor: palette.crosshairLabelBg,
        },
      },
      rightPriceScale: {
        borderColor: palette.scaleBorder,
      },
      timeScale: {
        borderColor: palette.scaleBorder,
      },
    });
    candleSeriesRef.current?.applyOptions({
      upColor: palette.upCandle,
      downColor: palette.downCandle,
      borderUpColor: palette.upCandle,
      borderDownColor: palette.downCandle,
      wickUpColor: palette.upCandle,
      wickDownColor: palette.downCandle,
      priceLineColor: palette.priceLine,
    });
    areaSeriesRef.current?.applyOptions({
      priceLineColor: palette.priceLine,
    });
    vwapSeriesRef.current?.applyOptions({ color: palette.vwap });
    ema9SeriesRef.current?.applyOptions({ color: palette.ema9 });
    ema20SeriesRef.current?.applyOptions({ color: palette.ema20 });
    const volumeSeries = volumeSeriesRef.current;
    const curBars = barsRef.current;
    if (volumeSeries && curBars.length > 0) {
      const volData: HistogramData<UTCTimestamp>[] = new Array(curBars.length);
      for (let i = 0; i < curBars.length; i++) {
        const b = curBars[i]!;
        volData[i] = {
          time: b.timeSec as UTCTimestamp,
          value: b.volume,
          color: b.close >= b.open ? palette.upVolume : palette.downVolume,
        };
      }
      suppressRangeEmitRef.current = true;
      try {
        volumeSeries.setData(volData);
      } finally {
        suppressRangeEmitRef.current = false;
      }
    }
    watermarkRef.current?.applyOptions({
      lines: [
        {
          text: watermarkTextRef.current,
          color: palette.watermark,
          fontSize: watermarkTextRef.current.length > 6 ? 26 : 42,
          fontStyle: 'bold',
          fontFamily: "'Geist', 'Inter', system-ui, sans-serif",
        },
      ],
    });
  }, [isPaper]);

  // Update watermark symbol and restore price autoScale without rebuilding the chart
  useEffect(() => {
    try {
      chartRef.current?.priceScale('right').applyOptions({ autoScale: true });
    } catch {
      // ignore if chart not mounted
    }
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    watermarkRef.current?.applyOptions({
      lines: [
        {
          text: effectiveWatermark,
          color: palette.watermark,
          fontSize: effectiveWatermark.length > 6 ? 26 : 42,
          fontStyle: 'bold',
          fontFamily: "'Geist', 'Inter', system-ui, sans-serif",
        },
      ],
    });
  }, [symbol, effectiveSeriesKey, effectiveWatermark]);

  // Toggle Candles | Area series visibility with lazy Area creation & hydration
  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    if (!chart || !candleSeries) return;
    if (ladderHoverLineRef.current && ladderHoverSeriesRef.current) {
      try {
        ladderHoverSeriesRef.current.removePriceLine(ladderHoverLineRef.current);
      } catch {
        // ignore if already removed
      }
      ladderHoverLineRef.current = null;
      ladderHoverSeriesRef.current = null;
    }
    const isArea = chartStyle === 'area';
    let areaSeries = areaSeriesRef.current;
    if (isArea && !areaSeries) {
      const palette = getOpenMarketChartPalette(isPaperRef.current);
      const initPos = isPositiveRef.current;
      areaSeries = chart.addSeries(AreaSeries, {
        visible: true,
        lineColor: initPos ? palette.upCandle : palette.downCandle,
        topColor: initPos ? palette.areaTopUp : palette.areaTopDown,
        bottomColor: initPos ? palette.areaBottomUp : palette.areaBottomDown,
        lineWidth: 2,
        priceLineColor: palette.priceLine,
        priceLineWidth: 1,
        priceLineStyle: LineStyle.Dotted,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 3.5,
      });
      areaSeriesRef.current = areaSeries;
      areaHydratedRef.current = false;
    }
    if (isArea && areaSeries && !areaHydratedRef.current && barsRef.current.length > 0) {
      const src = barsRef.current;
      const areaData: AreaData<UTCTimestamp>[] = new Array(src.length);
      for (let i = 0; i < src.length; i++) {
        const b = src[i]!;
        areaData[i] = { time: b.timeSec as UTCTimestamp, value: b.close };
      }
      suppressRangeEmitRef.current = true;
      try {
        areaSeries.setData(areaData);
      } finally {
        suppressRangeEmitRef.current = false;
      }
      areaHydratedRef.current = true;
    } else if (isArea && areaSeries && areaHydratedRef.current && barsRef.current.length > 0) {
      const latest = lastBarRef.current;
      if (latest) {
        try {
          areaSeries.update({
            time: latest.timeSec as UTCTimestamp,
            value: latest.close,
          });
        } catch {
          // ignore if out of order
        }
      }
    } else if (!isArea) {
      if (areaSeries && areaHydratedRef.current) {
        suppressRangeEmitRef.current = true;
        try {
          areaSeries.setData([]);
        } finally {
          suppressRangeEmitRef.current = false;
        }
        areaHydratedRef.current = false;
      }
      if (barsRef.current.length > 0) {
        const src = barsRef.current;
        const candleData: CandlestickData<UTCTimestamp>[] = new Array(src.length);
        for (let i = 0; i < src.length; i++) {
          const b = src[i]!;
          candleData[i] = {
            time: b.timeSec as UTCTimestamp,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
          };
        }
        suppressRangeEmitRef.current = true;
        try {
          candleSeries.setData(candleData);
        } finally {
          suppressRangeEmitRef.current = false;
        }
      }
    }
    // Scale price chart only: exclude inactive price series from right price-scale autoscale
    candleSeries.applyOptions({
      visible: !isArea,
      autoscaleInfoProvider: isArea ? EXCLUDE_FROM_PRICE_AUTOSCALE : null,
    });
    areaSeries?.applyOptions({
      visible: isArea,
      autoscaleInfoProvider: isArea ? null : EXCLUDE_FROM_PRICE_AUTOSCALE,
    });
    setChartReadyNonce((n) => n + 1);
  }, [chartStyle]);

  // Dynamically tint AreaSeries teal-jade (>=0%) vs terracotta-coral (<0%) for active theme
  useEffect(() => {
    const areaSeries = areaSeriesRef.current;
    if (!areaSeries) return;
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    areaSeries.applyOptions(
      isPositive
        ? {
            lineColor: palette.upCandle,
            topColor: palette.areaTopUp,
            bottomColor: palette.areaBottomUp,
          }
        : {
            lineColor: palette.downCandle,
            topColor: palette.areaTopDown,
            bottomColor: palette.areaBottomDown,
          },
    );
  }, [isPositive, isPaper]);

  // Update timeScale formatting and restore price autoScale when interval changes
  useEffect(() => {
    try {
      chartRef.current?.priceScale('right').applyOptions({ autoScale: true });
    } catch {
      // ignore if chart not mounted
    }
    chartRef.current?.applyOptions(
      getEasternChartTimeOptions({
        isInterday: interval === 'day' || interval === 'week' || interval === 'month',
        secondsVisible: interval === '15second' || interval === '30second',
      }),
    );
  }, [interval]);

  // Hydrate candles, area & volume when backend candle batch arrives
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const areaSeries = areaSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const chart = chartRef.current;
    if (!candleSeries || !volumeSeries || !chart) return;

    if (sanitizedBars.length === 0) {
      lastIncrementalBarsRef.current = null;
      suppressRangeEmitRef.current = true;
      try {
        candleSeries.setData([]);
        if (areaSeries) {
          areaSeries.setData([]);
          areaHydratedRef.current = false;
        }
        volumeSeries.setData([]);
      } finally {
        suppressRangeEmitRef.current = false;
      }
      lastBarRef.current = null;
      barsRef.current = [];
      prevBarsLenRef.current = 0;
      vwapTailStateRef.current = null;
      ema9TailStateRef.current = null;
      ema20TailStateRef.current = null;
      fittedContextKeyRef.current = '';
      userHasInteractedRef.current = false;
      if (isScrolledBackRef.current) {
        isScrolledBackRef.current = false;
        setIsScrolledBackFromLive(false);
      }
      if (ohlcvRef.current) ohlcvRef.current.textContent = '';
      return;
    }

    const isAreaMode = chartStyleRef.current === 'area' && Boolean(areaSeries);
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    const isContractSeries = Boolean(seriesKey?.startsWith('opt:'));
    const liveMutationBounds: ChartBounds =
      isContractSeries && !isGthCurbEligibleSymbol(symbol) ? 'regular' : bounds;
    const renderNowMs = Date.now();
    const allowLiveMutation = canMutateLiveCandle(
      symbol,
      interval,
      liveMutationBounds,
      renderNowMs,
      isContractSeries,
    );

    const contextKey = `${effectiveSeriesKey}:${interval}:${bounds}`;
    const isSameContext = fittedContextKeyRef.current === contextKey;
    const prevBars = isSameContext ? barsRef.current : [];
    const prevBarsLen = isSameContext ? prevBarsLenRef.current : 0;
    const newBarsLen = sanitizedBars.length;

    const canIncrementalTail =
      isSameContext &&
      (!isAreaMode || areaHydratedRef.current) &&
      prevBars.length >= 2 &&
      prevBarsLen === prevBars.length &&
      newBarsLen >= prevBarsLen &&
      newBarsLen - prevBarsLen <= 3 &&
      sanitizedBars[0]!.timeSec === prevBars[0]!.timeSec &&
      sanitizedBars[prevBarsLen - 1]!.timeSec === prevBars[prevBarsLen - 1]!.timeSec &&
      sanitizedBars[prevBarsLen - 2]!.timeSec === prevBars[prevBarsLen - 2]!.timeSec &&
      sanitizedBars[prevBarsLen - 2]!.open === prevBars[prevBarsLen - 2]!.open &&
      sanitizedBars[prevBarsLen - 2]!.high === prevBars[prevBarsLen - 2]!.high &&
      sanitizedBars[prevBarsLen - 2]!.low === prevBars[prevBarsLen - 2]!.low &&
      sanitizedBars[prevBarsLen - 2]!.close === prevBars[prevBarsLen - 2]!.close &&
      sanitizedBars[prevBarsLen - 2]!.volume === prevBars[prevBarsLen - 2]!.volume;

    if (canIncrementalTail) {
      const startIdx = prevBarsLen - 1;
      const tailBars: CandleBar[] = [];
      for (let i = startIdx; i < newBarsLen; i++) {
        const b = sanitizedBars[i]!;
        const isLast = i === newBarsLen - 1;
        const livePx =
          isLast &&
          allowLiveMutation &&
          isTickInCandleBucket(b.timeSec, interval, renderNowMs) &&
          liveSpotRef.current &&
          Number.isFinite(liveSpotRef.current) &&
          liveSpotRef.current > 0
            ? liveSpotRef.current / SUBCENTS_PER_DOLLAR
            : null;
        const close = livePx ?? b.close;
        const high = livePx !== null ? Math.max(b.high, livePx) : b.high;
        const low = livePx !== null ? Math.min(b.low, livePx) : b.low;
        tailBars.push({
          timeSec: b.timeSec,
          open: b.open,
          high,
          low,
          close,
          volume: b.volume,
        });
      }

      const curRangeBeforeUpdate =
        newBarsLen > prevBarsLen ? chart.timeScale().getVisibleLogicalRange() : null;
      const preservedTailRange =
        newBarsLen > prevBarsLen && curRangeBeforeUpdate
          ? computePreservedLogicalRangeAfterSetData({
              prevBarsLen,
              prevFirstBarTimeSec: prevBars[0]!.timeSec,
              newBars: sanitizedBars,
              curRange: curRangeBeforeUpdate,
            })
          : null;

      let tailSucceeded = false;
      let nextVwapState = vwapTailStateRef.current;
      let nextEma9State = ema9TailStateRef.current;
      let nextEma20State = ema20TailStateRef.current;
      suppressRangeEmitRef.current = true;
      try {
        for (let k = 0; k < tailBars.length; k++) {
          const bar = tailBars[k]!;
          const t = bar.timeSec as UTCTimestamp;
          candleSeries.update({
            time: t,
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
          });
          if (isAreaMode && areaSeries) {
            areaSeries.update({
              time: t,
              value: bar.close,
            });
          }
          volumeSeries.update({
            time: t,
            value: bar.volume,
            color: bar.close >= bar.open ? palette.upVolume : palette.downVolume,
          });
        }
        if (
          showVwapRef.current &&
          vwapSeriesRef.current &&
          nextVwapState &&
          vwapHydratedIntervalRef.current === interval
        ) {
          for (let k = 0; k < tailBars.length; k++) {
            const bar = tailBars[k]!;
            const stepped = stepVwapTail(nextVwapState, bar);
            if (Number.isFinite(stepped.value)) {
              vwapSeriesRef.current.update({
                time: bar.timeSec as UTCTimestamp,
                value: stepped.value,
              });
            }
            if (k < tailBars.length - 1) {
              nextVwapState = stepped.nextState;
            }
          }
        }
        if (
          showEmaRef.current &&
          ema9SeriesRef.current &&
          nextEma9State &&
          ema20SeriesRef.current &&
          nextEma20State
        ) {
          for (let k = 0; k < tailBars.length; k++) {
            const bar = tailBars[k]!;
            const t = bar.timeSec as UTCTimestamp;
            const s9 = stepEmaTail(nextEma9State, bar.close);
            if (Number.isFinite(s9.value)) {
              ema9SeriesRef.current.update({ time: t, value: s9.value });
            }
            if (k < tailBars.length - 1) {
              nextEma9State = s9.nextState;
            }
            const s20 = stepEmaTail(nextEma20State, bar.close);
            if (Number.isFinite(s20.value)) {
              ema20SeriesRef.current.update({ time: t, value: s20.value });
            }
            if (k < tailBars.length - 1) {
              nextEma20State = s20.nextState;
            }
          }
        }
        if (preservedTailRange) {
          try {
            chart.timeScale().setVisibleLogicalRange(preservedTailRange);
          } catch {
            // ignore transient range errors
          }
        }
        tailSucceeded = true;
      } catch {
        tailSucceeded = false;
      } finally {
        suppressRangeEmitRef.current = false;
      }

      if (tailSucceeded) {
        vwapTailStateRef.current = nextVwapState;
        ema9TailStateRef.current = nextEma9State;
        ema20TailStateRef.current = nextEma20State;
        prevBars[prevBarsLen - 1] = tailBars[0]!;
        for (let k = 1; k < tailBars.length; k++) {
          prevBars.push(tailBars[k]!);
        }
        barsRef.current = prevBars;
        prevBarsLenRef.current = newBarsLen;
        const latest = tailBars[tailBars.length - 1]!;
        lastBarRef.current = latest;
        lastIncrementalBarsRef.current = sanitizedBars;
        if (!isCrosshairActiveRef.current && ohlcvRef.current) {
          ohlcvRef.current.textContent = formatOhlcvLine(
            latest.open,
            latest.high,
            latest.low,
            latest.close,
            latest.volume,
          );
        }
        return;
      }
    }

    lastIncrementalBarsRef.current = null;
    const candleData: CandlestickData<UTCTimestamp>[] = new Array(sanitizedBars.length);
    const areaData: AreaData<UTCTimestamp>[] | null = isAreaMode
      ? new Array(sanitizedBars.length)
      : null;
    const volumeData: HistogramData<UTCTimestamp>[] = new Array(sanitizedBars.length);
    const normalizedForSync: CandleBar[] = new Array(sanitizedBars.length);

    for (let i = 0; i < sanitizedBars.length; i++) {
      const b = sanitizedBars[i]!;
      const t = b.timeSec as UTCTimestamp;
      const isLast = i === sanitizedBars.length - 1;
      const livePx =
        isLast &&
        allowLiveMutation &&
        isTickInCandleBucket(b.timeSec, interval, renderNowMs) &&
        liveSpotRef.current &&
        Number.isFinite(liveSpotRef.current) &&
        liveSpotRef.current > 0
          ? liveSpotRef.current / SUBCENTS_PER_DOLLAR
          : null;
      const close = livePx ?? b.close;
      const high = livePx !== null ? Math.max(b.high, livePx) : b.high;
      const low = livePx !== null ? Math.min(b.low, livePx) : b.low;

      candleData[i] = {
        time: t,
        open: b.open,
        high,
        low,
        close,
      };
      if (areaData) {
        areaData[i] = {
          time: t,
          value: close,
        };
      }
      volumeData[i] = {
        time: t,
        value: b.volume,
        color: close >= b.open ? palette.upVolume : palette.downVolume,
      };
      normalizedForSync[i] = {
        timeSec: b.timeSec,
        open: b.open,
        high,
        low,
        close,
        volume: b.volume,
      };
    }

    const prevFirstBarTimeSec = prevBars.length > 0 ? prevBars[0]!.timeSec : null;
    const curRangeBeforeSetData =
      isSameContext && prevBarsLen > 0 ? chart.timeScale().getVisibleLogicalRange() : null;
    const preservedRange = isSameContext
      ? computePreservedLogicalRangeAfterSetData({
          prevBarsLen,
          prevFirstBarTimeSec,
          newBars: normalizedForSync,
          curRange: curRangeBeforeSetData,
        })
      : null;

    suppressRangeEmitRef.current = true;
    try {
      candleSeries.setData(candleData);
      if (areaData && areaSeries) {
        areaSeries.setData(areaData);
        areaHydratedRef.current = true;
      } else {
        if (areaSeries) {
          areaSeries.setData([]);
        }
        areaHydratedRef.current = false;
      }
      volumeSeries.setData(volumeData);
      // Preserve viewport both when pinned near live AND when scrolled back during background backfill
      if (preservedRange) {
        try {
          chart.timeScale().setVisibleLogicalRange(preservedRange);
        } catch {
          // ignore transient range errors
        }
      }
    } finally {
      suppressRangeEmitRef.current = false;
    }

    barsRef.current = normalizedForSync;
    prevBarsLenRef.current = newBarsLen;
    const latest = normalizedForSync[normalizedForSync.length - 1]!;
    lastBarRef.current = latest;

    if (!isCrosshairActiveRef.current && ohlcvRef.current) {
      ohlcvRef.current.textContent = formatOhlcvLine(
        latest.open,
        latest.high,
        latest.low,
        latest.close,
        latest.volume,
      );
    }

    // Only auto-fit time scale on first hydration for a given symbol/interval/bounds
    // Leave RIGHT_OFFSET_BARS breathing room on the right so live candle is never glued to the price scale!
    // Guard across the next rAF so initial hydration never hijacks sibling tiles' zoom/pan.
    if (!isSameContext) {
      fittedContextKeyRef.current = contextKey;
      try {
        chart.priceScale('right').applyOptions({ autoScale: true });
      } catch {
        // ignore if chart disposed
      }
      lastContainerWidthRef.current = containerRef.current?.clientWidth ?? 0;
      if (fitSkipRafRef.current !== null) {
        window.cancelAnimationFrame(fitSkipRafRef.current);
      }
      fitSkipRafRef.current = window.requestAnimationFrame(() => {
        fitSkipRafRef.current = window.requestAnimationFrame(() => {
          fitSkipRafRef.current = null;
        });
      });

      const syncedRange = syncBusRef.current?.isEnabled()
        ? syncBusRef.current.getLastSyncedRange?.() ?? null
        : null;

      suppressRangeEmitRef.current = true;
      try {
        const mappedSynced = syncedRange
          ? computeSyncedLogicalRange(
              normalizedForSync,
              syncedRange.timeRange,
              syncedRange.logicalRange,
              syncedRange.sourceLastIdx,
            )
          : null;
        if (mappedSynced) {
          userHasInteractedRef.current = true;
          chart.timeScale().setVisibleLogicalRange(mappedSynced);
          const scrolledBack = mappedSynced.to < normalizedForSync.length - 5;
          isScrolledBackRef.current = scrolledBack;
          setIsScrolledBackFromLive(scrolledBack);
        } else {
          userHasInteractedRef.current = false;
          const fromIdx =
            normalizedForSync.length > DEFAULT_INITIAL_VISIBLE_BARS
              ? normalizedForSync.length - DEFAULT_INITIAL_VISIBLE_BARS
              : -1;
          chart.timeScale().setVisibleLogicalRange({
            from: fromIdx,
            to: normalizedForSync.length - 1 + RIGHT_OFFSET_BARS,
          });
          isScrolledBackRef.current = false;
          setIsScrolledBackFromLive(false);
        }
      } catch {
        // ignore transient layout errors when container has zero width
      } finally {
        suppressRangeEmitRef.current = false;
      }
    }
  }, [sanitizedBars, symbol, effectiveSeriesKey, interval, bounds]);

  // Compute & apply VWAP only when toggled on (uses live-merged barsRef when populated)
  useEffect(() => {
    const vwapSeries = vwapSeriesRef.current;
    if (!vwapSeries) return;
    if (!showVwap || sanitizedBars.length === 0) {
      vwapTailStateRef.current = null;
      vwapHydratedIntervalRef.current = null;
      suppressRangeEmitRef.current = true;
      try {
        vwapSeries.applyOptions({ visible: false });
        vwapSeries.setData([]);
      } finally {
        suppressRangeEmitRef.current = false;
      }
      return;
    }
    if (
      lastIncrementalBarsRef.current === sanitizedBars &&
      vwapTailStateRef.current !== null &&
      vwapHydratedIntervalRef.current === interval
    ) {
      return;
    }
    const sourceBars = barsRef.current.length > 0 ? barsRef.current : sanitizedBars;
    const { points: pts, penultimateState } = computeIntradayVwapWithTailState(sourceBars, interval);
    vwapTailStateRef.current = penultimateState;
    vwapHydratedIntervalRef.current = interval;
    const lineData: LineData<UTCTimestamp>[] = [];
    for (const p of pts) {
      if (Number.isFinite(p.value)) {
        lineData.push({ time: p.timeSec as UTCTimestamp, value: p.value });
      }
    }
    suppressRangeEmitRef.current = true;
    try {
      vwapSeries.setData(lineData);
      vwapSeries.applyOptions({ visible: lineData.length > 0 });
    } finally {
      suppressRangeEmitRef.current = false;
    }
  }, [showVwap, sanitizedBars, interval]);

  // Lazily create & apply EMA9 + EMA20 ONLY when toggled on (uses live-merged barsRef when populated)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (!showEma || sanitizedBars.length === 0) {
      ema9TailStateRef.current = null;
      ema20TailStateRef.current = null;
      suppressRangeEmitRef.current = true;
      try {
        if (ema9SeriesRef.current) {
          ema9SeriesRef.current.applyOptions({ visible: false });
          ema9SeriesRef.current.setData([]);
        }
        if (ema20SeriesRef.current) {
          ema20SeriesRef.current.applyOptions({ visible: false });
          ema20SeriesRef.current.setData([]);
        }
      } finally {
        suppressRangeEmitRef.current = false;
      }
      return;
    }
    if (
      lastIncrementalBarsRef.current === sanitizedBars &&
      ema9SeriesRef.current !== null &&
      ema20SeriesRef.current !== null &&
      ema9TailStateRef.current !== null &&
      ema20TailStateRef.current !== null
    ) {
      return;
    }
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    if (!ema9SeriesRef.current) {
      ema9SeriesRef.current = chart.addSeries(LineSeries, {
        color: palette.ema9,
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
      });
    }
    if (!ema20SeriesRef.current) {
      ema20SeriesRef.current = chart.addSeries(LineSeries, {
        color: palette.ema20,
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
        autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
      });
    }
    const sourceBars = barsRef.current.length > 0 ? barsRef.current : sanitizedBars;
    const e9Res = computeEmaWithTailState(sourceBars, 9);
    const e20Res = computeEmaWithTailState(sourceBars, 20);
    ema9TailStateRef.current = e9Res.penultimateState;
    ema20TailStateRef.current = e20Res.penultimateState;
    const e9 = e9Res.points
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({
        time: p.timeSec as UTCTimestamp,
        value: p.value,
      }));
    const e20 = e20Res.points
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({
        time: p.timeSec as UTCTimestamp,
        value: p.value,
      }));
    suppressRangeEmitRef.current = true;
    try {
      ema9SeriesRef.current.setData(e9);
      ema20SeriesRef.current.setData(e20);
      ema9SeriesRef.current.applyOptions({ visible: e9.length > 0 });
      ema20SeriesRef.current.applyOptions({ visible: e20.length > 0 });
    } finally {
      suppressRangeEmitRef.current = false;
    }
  }, [showEma, sanitizedBars]);

  // Catch up latest live tick immediately when returning from a hidden browser tab
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => {
      if (document.visibilityState === 'visible' && missedHiddenTickRef.current) {
        missedHiddenTickRef.current = false;
        setVisResumeNonce((n) => n + 1);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, []);

  // Realtime quote ticks: update ONLY the latest active-session bar via candleSeries.update() (120fps, preserves zoom/pan!)
  useEffect(() => {
    if (!liveSpotSubCents || liveSpotSubCents <= 0) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      missedHiddenTickRef.current = true;
      return;
    }
    missedHiddenTickRef.current = false;
    const nowMs = Date.now();
    const isContractSeries = Boolean(seriesKey?.startsWith('opt:'));
    const liveMutationBounds: ChartBounds =
      isContractSeries && !isGthCurbEligibleSymbol(symbolRef.current)
        ? 'regular'
        : boundsRef.current;
    if (
      !canMutateLiveCandle(
        symbolRef.current,
        intervalRef.current,
        liveMutationBounds,
        nowMs,
        isContractSeries,
      )
    ) {
      return;
    }
    const candleSeries = candleSeriesRef.current;
    const lastBar = lastBarRef.current;
    if (!candleSeries || !lastBar) return;

    const spot = liveSpotSubCents / SUBCENTS_PER_DOLLAR;
    if (!Number.isFinite(spot) || spot <= 0) return;

    const curInterval = intervalRef.current;
    const inBucket = isTickInCandleBucket(lastBar.timeSec, curInterval, nowMs);
    let updated: CandleBar;
    let isRollover = false;
    let prevUp = lastBar.close >= lastBar.open;

    if (inBucket) {
      updated = {
        ...lastBar,
        high: Math.max(lastBar.high, spot),
        low: Math.min(lastBar.low, spot),
        close: spot,
      };
      lastBarRef.current = updated;
      if (barsRef.current.length > 0) {
        barsRef.current[barsRef.current.length - 1] = updated;
      }
    } else {
      const bucketSec = getLiveRolloverBucketSec(lastBar.timeSec, curInterval, nowMs);
      if (bucketSec === null) {
        return;
      }
      isRollover = true;
      prevUp = false;
      updated = {
        timeSec: bucketSec,
        open: spot,
        high: spot,
        low: spot,
        close: spot,
        volume: 0,
      };
      lastBarRef.current = updated;
      barsRef.current = [...barsRef.current, updated];
    }

    const nextUp = updated.close >= updated.open;
    const rolloverPrevLen = isRollover ? barsRef.current.length - 1 : barsRef.current.length;
    const rolloverRangeBefore =
      isRollover && chartRef.current ? chartRef.current.timeScale().getVisibleLogicalRange() : null;
    const rolloverPinned = Boolean(
      isRollover &&
        rolloverRangeBefore &&
        Number.isFinite(rolloverRangeBefore.to) &&
        rolloverPrevLen > 0 &&
        rolloverRangeBefore.to >= rolloverPrevLen - 2,
    );

    suppressRangeEmitRef.current = true;
    try {
      if (chartStyleRef.current === 'area') {
        areaSeriesRef.current?.update({
          time: updated.timeSec as UTCTimestamp,
          value: updated.close,
        });
      } else {
        candleSeries.update({
          time: updated.timeSec as UTCTimestamp,
          open: updated.open,
          high: updated.high,
          low: updated.low,
          close: updated.close,
        });
      }
      if (isRollover) {
        prevBarsLenRef.current = barsRef.current.length;
        if (rolloverPinned && rolloverRangeBefore && chartRef.current) {
          chartRef.current.timeScale().setVisibleLogicalRange({
            from: rolloverRangeBefore.from + 1,
            to: rolloverRangeBefore.to + 1,
          });
        }
      }
      if (isRollover || prevUp !== nextUp) {
        const livePalette = getOpenMarketChartPalette(isPaperRef.current);
        volumeSeriesRef.current?.update({
          time: updated.timeSec as UTCTimestamp,
          value: updated.volume,
          color: nextUp ? livePalette.upVolume : livePalette.downVolume,
        });
      }
      // Keep active overlay indicator tails synced in O(1) from penultimate-bar state
      const curBars = barsRef.current;
      if (curBars.length > 0) {
        const t = updated.timeSec as UTCTimestamp;
        if (showVwapRef.current && vwapSeriesRef.current) {
          if (isRollover && vwapTailStateRef.current) {
            vwapTailStateRef.current = stepVwapTail(vwapTailStateRef.current, lastBar).nextState;
          } else if (!vwapTailStateRef.current) {
            vwapTailStateRef.current = computeIntradayVwapWithTailState(
              curBars,
              curInterval,
            ).penultimateState;
          }
          const vwapVal = stepVwapTail(vwapTailStateRef.current, updated).value;
          if (Number.isFinite(vwapVal)) {
            vwapSeriesRef.current.update({ time: t, value: vwapVal });
          }
        }
        if (showEmaRef.current) {
          if (ema9SeriesRef.current) {
            if (isRollover && ema9TailStateRef.current) {
              ema9TailStateRef.current = stepEmaTail(ema9TailStateRef.current, lastBar.close).nextState;
            } else if (!ema9TailStateRef.current) {
              ema9TailStateRef.current = computeEmaWithTailState(curBars, 9).penultimateState;
            }
            const e9Val = stepEmaTail(ema9TailStateRef.current, updated.close).value;
            if (Number.isFinite(e9Val)) {
              ema9SeriesRef.current.update({ time: t, value: e9Val });
            }
          }
          if (ema20SeriesRef.current) {
            if (isRollover && ema20TailStateRef.current) {
              ema20TailStateRef.current = stepEmaTail(ema20TailStateRef.current, lastBar.close).nextState;
            } else if (!ema20TailStateRef.current) {
              ema20TailStateRef.current = computeEmaWithTailState(curBars, 20).penultimateState;
            }
            const e20Val = stepEmaTail(ema20TailStateRef.current, updated.close).value;
            if (Number.isFinite(e20Val)) {
              ema20SeriesRef.current.update({ time: t, value: e20Val });
            }
          }
        }
      }
    } catch {
      // ignore out-of-order update race during rapid symbol/interval transitions
    } finally {
      suppressRangeEmitRef.current = false;
    }

    if (!isCrosshairActiveRef.current && ohlcvRef.current) {
      ohlcvRef.current.textContent = formatOhlcvLine(
        updated.open,
        updated.high,
        updated.low,
        updated.close,
        updated.volume,
      );
    }
  }, [liveSpotSubCents, visResumeNonce]);

  // Sync horizontal price lines (armed triggers & position breakevens) onto the active visible series!
  useEffect(() => {
    const targetSeries =
      chartStyle === 'area' ? areaSeriesRef.current : candleSeriesRef.current;
    if (!targetSeries) return;

    for (const entry of activePriceLinesRef.current) {
      try {
        entry.series.removePriceLine(entry.line);
      } catch {
        // ignore already removed
      }
    }
    activePriceLinesRef.current = [];

    const specs = priceLinesPropRef.current;
    for (const spec of specs) {
      if (!Number.isFinite(spec.price) || spec.price <= 0) continue;
      try {
        const created = targetSeries.createPriceLine({
          price: spec.price,
          color: spec.color,
          lineWidth: spec.lineWidth ?? 1,
          lineStyle: toChartLineStyle(spec.lineStyle),
          axisLabelVisible: true,
          title: spec.title,
        });
        activePriceLinesRef.current.push({ series: targetSeries, line: created });
      } catch {
        // ignore invalid price line if series is disposing
      }
    }
  }, [priceLinesSignature, chartStyle]);

  const commitSymbolEdit = () => {
    const cleaned = sanitizeTickerSymbol(symbolDraft);
    setEditingSymbol(false);
    if (cleaned && cleaned !== symbol.toUpperCase()) {
      onChangeSymbol(slotIndex, cleaned);
    } else {
      setSymbolDraft(symbol);
    }
  };

  const isUltraCompactTile = tileWidth > 0 && tileWidth < 305;
  const isCompactTile = tileWidth < 410;
  const isTightTile = tileWidth < 620;

  const tilePointerDownRef = useRef<{ x: number; y: number } | null>(null);

  return (
    <div
      data-testid={testId ?? `chart-tile-${symbol}`}
      onPointerDown={(e) => {
        if (readOnlySymbol || e.button !== 0 || isLinkedActive || pickMode) {
          tilePointerDownRef.current = null;
          return;
        }
        const target = e.target as HTMLElement | null;
        if (target?.closest('button, input, form')) {
          tilePointerDownRef.current = null;
          return;
        }
        const nowMs = performance.now();
        // Second tap of a double-click (dblclick Fit): cancel pending chain link so Fit never switches Option Chain
        if (linkClickTimerRef.current !== null || nowMs - lastTileTapMsRef.current < 320) {
          if (linkClickTimerRef.current !== null) {
            window.clearTimeout(linkClickTimerRef.current);
            linkClickTimerRef.current = null;
          }
          lastTileTapMsRef.current = 0;
          tilePointerDownRef.current = null;
          return;
        }
        tilePointerDownRef.current = { x: e.clientX, y: e.clientY };
      }}
      onPointerUp={(e) => {
        const start = tilePointerDownRef.current;
        tilePointerDownRef.current = null;
        if (readOnlySymbol || !start || e.button !== 0 || isLinkedActive || pickMode) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (dx * dx + dy * dy <= 36) {
          lastTileTapMsRef.current = performance.now();
          const targetSym = symbol;
          linkClickTimerRef.current = window.setTimeout(() => {
            linkClickTimerRef.current = null;
            onLinkToChain(targetSym, false);
          }, 220);
        }
      }}
      onDoubleClick={() => {
        if (linkClickTimerRef.current !== null) {
          window.clearTimeout(linkClickTimerRef.current);
          linkClickTimerRef.current = null;
        }
        lastTileTapMsRef.current = 0;
        tilePointerDownRef.current = null;
      }}
      onPointerCancel={() => {
        tilePointerDownRef.current = null;
      }}
      className={`relative h-full w-full min-h-0 min-w-0 flex flex-col rounded-[4px] overflow-hidden [contain:style] transition-colors ${
        isPaper ? 'bg-[#F6F3EB]' : 'bg-[#141517]'
      } ${
        pickMode
          ? isPaper
            ? 'border border-[#A88132]/80 ring-1 ring-[#A88132]/30'
            : 'border border-[#C9A255]/80 ring-1 ring-[#C9A255]/30'
          : isLinkedActive
            ? isPaper
              ? 'border-x border-b border-[#181A1E]/[0.18] border-t-2 border-t-[#181A1E]'
              : 'border-x border-b border-white/[0.14] border-t-2 border-t-[#E8EAEE]'
            : isPaper
              ? 'border border-[#181A1E]/[0.10] hover:border-[#181A1E]/[0.18]'
              : 'border border-white/[0.075] hover:border-white/[0.14]'
      }`}
    >
      {/* OpenMarket Editorial Flat 32px Header Bar */}
      <div
        className={`shrink-0 h-[32px] ${
          isUltraCompactTile ? 'px-1.5' : isCompactTile ? 'px-2' : 'px-2.5'
        } border-b ${
          isPaper
            ? 'border-[#181A1E]/[0.10] bg-[#EFECE4]'
            : 'border-white/[0.075] bg-[#181A1E]'
        } flex items-center justify-between gap-1.5 overflow-hidden select-none`}
      >
        {/* Left: Editable Ticker + Live Spot & %Chg + Imperative OHLCV Readout */}
        <div className="flex items-center gap-1 min-w-0 flex-1 overflow-hidden">
          {readOnlySymbol ? (
            <div
              title={displayBadge ? `${effectiveLabel} (${displayBadge})` : effectiveLabel}
              className={`h-5 ${
                isUltraCompactTile ? 'px-1 text-data' : 'px-1.5 text-xs'
              } rounded-[3px] font-display font-bold tracking-tight shrink-0 inline-flex items-center gap-1 whitespace-nowrap ${
                badgeTone === 'call'
                  ? isPaper
                    ? 'bg-[#1E8A7E]/[0.12] text-[#14655C] border border-[#1E8A7E]/30'
                    : 'bg-[#26A69A]/[0.14] text-[#64CFC4] border border-[#26A69A]/30'
                  : badgeTone === 'put'
                    ? isPaper
                      ? 'bg-[#C44E43]/[0.12] text-[#9E3930] border border-[#C44E43]/30'
                      : 'bg-[#D1594D]/[0.14] text-[#EDA199] border border-[#D1594D]/30'
                    : isPaper
                      ? 'bg-[#181A1E]/[0.09] text-[#181A1E]'
                      : 'bg-white/[0.09] text-[#E8EAEE]'
              }`}
            >
              <TickerLogo symbol={symbol} size={14} />
              <span>{effectiveLabel}</span>
              {displayBadge && !isCompactTile && (
                <span
                  className={`font-mono-num text-2xs font-medium ${
                    isPaper ? 'text-[#5C626E]' : 'text-[#9BA1AE]'
                  }`}
                >
                  {displayBadge}
                </span>
              )}
            </div>
          ) : editingSymbol ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                commitSymbolEdit();
              }}
              className="shrink-0"
            >
              <input
                ref={symbolInputRef}
                type="text"
                value={symbolDraft}
                onChange={(e) => setSymbolDraft(e.target.value.toUpperCase())}
                onBlur={commitSymbolEdit}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    setSymbolDraft(symbol);
                    setEditingSymbol(false);
                  }
                }}
                aria-label="Edit chart ticker"
                className={`w-[64px] h-5 px-1.5 rounded-[3px] border font-mono-num text-xs font-bold uppercase focus:outline-none ${
                  isPaper
                    ? 'bg-[#F6F3EB] border-[#181A1E]/30 text-[#181A1E] focus:border-[#181A1E]'
                    : 'bg-[#141517] border-white/25 text-[#E8EAEE] focus:border-[#E8EAEE]'
                }`}
              />
            </form>
          ) : (
            <button
              type="button"
              onClick={() => setEditingSymbol(true)}
              title="Click to change chart ticker symbol"
              className={`h-5 ${
                isUltraCompactTile
                  ? 'px-1 text-data'
                  : isCompactTile
                    ? 'px-1 text-xs'
                    : 'px-1.5 text-xs'
              } rounded-[3px] font-display font-bold tracking-tight transition-colors shrink-0 inline-flex items-center gap-1 ${
                isLinkedActive
                  ? isPaper
                    ? 'bg-[#181A1E]/[0.09] text-[#181A1E]'
                    : 'bg-white/[0.09] text-[#E8EAEE]'
                  : isPaper
                    ? 'text-[#181A1E] hover:bg-[#181A1E]/[0.06]'
                    : 'text-[#E8EAEE] hover:bg-white/[0.06]'
              }`}
            >
              <TickerLogo symbol={symbol} size={15} />
              <span>{symbol}</span>
            </button>
          )}

          {displaySpot !== null && (
            <span
              className={`font-mono-num ${
                isUltraCompactTile
                  ? 'text-data min-w-0 truncate'
                  : isCompactTile
                    ? 'text-data shrink-0 whitespace-nowrap'
                    : 'text-xs shrink-0 whitespace-nowrap'
              } font-semibold ${
                chgPct === null
                  ? isPaper
                    ? 'text-[#181A1E]'
                    : 'text-[#E8EAEE]'
                  : isPositive
                    ? isPaper
                      ? 'text-[#1E8A7E]'
                      : 'text-[#26A69A]'
                    : isPaper
                      ? 'text-[#C44E43]'
                      : 'text-[#D1594D]'
              }`}
            >
              ${displaySpot.toFixed(2)}
            </span>
          )}

          {chgPct !== null && !isUltraCompactTile && (
            <span
              className={`px-1 py-px rounded-[3px] font-mono-num ${
                isCompactTile ? 'text-compact' : 'text-compact'
              } font-semibold shrink-0 whitespace-nowrap ${
                isPositive
                  ? isPaper
                    ? 'bg-[#1E8A7E]/[0.12] text-[#1E8A7E]'
                    : 'bg-[#26A69A]/[0.13] text-[#26A69A]'
                  : isPaper
                    ? 'bg-[#C44E43]/[0.12] text-[#C44E43]'
                    : 'bg-[#D1594D]/[0.13] text-[#D1594D]'
              }`}
            >
              {isPositive ? '+' : ''}
              {chgPct.toFixed(2)}%
            </span>
          )}

          {/* Zero-rerender imperative OHLCV crosshair readout (hidden on compact tiles so Ticker+Price+% never clip) */}
          <span
            ref={ohlcvRef}
            className={`${
              isTightTile ? 'hidden' : 'hidden sm:inline'
            } font-mono-num text-compact ${
              isPaper ? 'text-[#646A75]' : 'text-[#7E8591]'
            } truncate min-w-0 ml-1`}
          />
        </div>

        {/* Right: Clearly Labeled Chart Controls + Chain + Alert Pick + Max/Grid */}
        <div className="flex items-center gap-0.5 shrink-0">
          {!isCompactTile && (
            <>
              <div
                role="group"
                aria-label={`Chart style for ${effectiveLabel}`}
                className={`flex items-center rounded-[3px] p-[1px] mr-0.5 ${
                  isPaper
                    ? 'bg-[#181A1E]/[0.06] border border-[#181A1E]/[0.08]'
                    : 'bg-white/[0.04] border border-white/[0.06]'
                }`}
              >
                <button
                  type="button"
                  onClick={() => setChartStyle('candles')}
                  aria-label={`Candles chart for ${effectiveLabel}`}
                  aria-pressed={chartStyle === 'candles'}
                  title="Candlestick chart"
                  className={`h-[18px] px-1.5 rounded-[2px] font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors ${
                    chartStyle === 'candles'
                      ? isPaper
                        ? 'bg-[#181A1E] text-[#F6F3EB]'
                        : 'bg-[#E8EAEE] text-[#141517]'
                      : isPaper
                        ? 'text-[#646A75] hover:text-[#181A1E]'
                        : 'text-[#7E8591] hover:text-[#E8EAEE]'
                  }`}
                >
                  Candles
                </button>
                <button
                  type="button"
                  onClick={() => setChartStyle('area')}
                  aria-label={`Area chart for ${effectiveLabel}`}
                  aria-pressed={chartStyle === 'area'}
                  title="Area line chart"
                  className={`h-[18px] px-1.5 rounded-[2px] font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors ${
                    chartStyle === 'area'
                      ? isPaper
                        ? 'bg-[#181A1E] text-[#F6F3EB]'
                        : 'bg-[#E8EAEE] text-[#141517]'
                      : isPaper
                        ? 'text-[#646A75] hover:text-[#181A1E]'
                        : 'text-[#7E8591] hover:text-[#E8EAEE]'
                  }`}
                >
                  Area
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowVwap((v) => !v)}
                title="Toggle intraday VWAP line (dashed)"
                className={`h-5 px-1.5 rounded-[3px] font-mono-num text-compact font-semibold transition-colors ${
                  showVwap
                    ? isPaper
                      ? 'bg-[#181A1E] text-[#F6F3EB]'
                      : 'bg-[#E8EAEE] text-[#141517]'
                    : isPaper
                      ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.06]'
                      : 'text-[#7E8591] hover:text-[#E8EAEE] hover:bg-white/[0.06]'
                }`}
              >
                VWAP
              </button>

              <button
                type="button"
                onClick={() => setShowEma((v) => !v)}
                title="Toggle EMA 9 & EMA 20"
                className={`h-5 px-1.5 rounded-[3px] font-mono-num text-compact font-semibold transition-colors ${
                  showEma
                    ? isPaper
                      ? 'bg-[#181A1E] text-[#F6F3EB]'
                      : 'bg-[#E8EAEE] text-[#141517]'
                    : isPaper
                      ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.06]'
                      : 'text-[#7E8591] hover:text-[#E8EAEE] hover:bg-white/[0.06]'
                }`}
              >
                EMA
              </button>
            </>
          )}

          {!readOnlySymbol && !isCompactTile && (
            <button
              type="button"
              onClick={() => onLinkToChain(symbol, true)}
              title={`Load ${symbol} into Option Chain & Order Ticket`}
              aria-label={`Link ${symbol} to option chain`}
              className={`h-5 px-1.5 rounded-[3px] font-mono-num text-compact font-semibold inline-flex items-center whitespace-nowrap transition-colors ${
                isLinkedActive
                  ? isPaper
                    ? 'bg-[#181A1E]/[0.11] text-[#181A1E]'
                    : 'bg-white/[0.11] text-[#E8EAEE]'
                  : isPaper
                    ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.06]'
                    : 'text-[#7E8591] hover:text-[#E8EAEE] hover:bg-white/[0.06]'
              }`}
            >
              → Chain
            </button>
          )}

          {(Boolean(chartTradeContext) || (!readOnlySymbol && !isUltraCompactTile && hasTradablePosition)) && (
            <button
              type="button"
              data-testid={readOnlySymbol ? 'contract-chart-order-pick-btn' : `chart-order-pick-btn-${symbol}`}
              onClick={() => setPickMode((p) => !p)}
              title={
                chartTradeContext
                  ? `Click any price on ${effectiveLabel} chart to place Limit, Stop, or OCO (or Right-Click / Shift+Click anytime)`
                  : `Click any price on ${symbol} chart to set automated TP/SL exit order (or Shift+Click anytime)`
              }
              aria-label={`Place stop or limit on ${effectiveLabel} chart`}
              className={`h-5 px-1.5 rounded-[3px] font-mono-num text-compact font-semibold inline-flex items-center whitespace-nowrap transition-colors ${
                pickMode
                  ? isPaper
                    ? 'bg-[#A88132]/20 text-[#7A5B1A] border border-[#A88132]/40'
                    : 'bg-[#C9A255]/22 text-[#E8CE96] border border-[#C9A255]/40'
                  : isPaper
                    ? 'text-[#9A7428] hover:text-[#7A5B1A] hover:bg-[#A88132]/[0.12]'
                    : 'text-[#C9A255]/85 hover:text-[#C9A255] hover:bg-[#C9A255]/[0.12]'
              }`}
            >
              {pickMode ? 'Cancel' : chartTradeContext ? (isUltraCompactTile ? '+ Ord' : '+ Order') : 'TP/SL'}
            </button>
          )}

          <button
            type="button"
            onClick={() => onToggleMaximize(slotIndex)}
            title={isMaximized ? 'Restore multi-chart grid' : `Expand ${effectiveLabel} chart to full view`}
            aria-label={isMaximized ? `Restore grid from ${effectiveLabel}` : `Expand ${effectiveLabel} chart`}
            className={`h-5 px-1.5 rounded-[3px] font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors ${
              isPaper
                ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.08]'
                : 'text-[#7E8591] hover:text-[#E8EAEE] hover:bg-white/[0.08]'
            }`}
          >
            {isUltraCompactTile ? (
              isMaximized ? (
                <Minimize2 className="w-3 h-3" aria-hidden="true" />
              ) : (
                <Maximize2 className="w-3 h-3" aria-hidden="true" />
              )
            ) : isMaximized ? (
              'Grid'
            ) : (
              'Expand'
            )}
          </button>
        </div>
      </div>

      {/* Chart Canvas Surface */}
      <div className={`relative flex-1 min-h-0 w-full overscroll-x-none [contain:layout_style_paint] ${pickMode ? 'cursor-crosshair' : ''}`}>
        <div ref={containerRef} className="absolute inset-0 overscroll-x-none touch-pan-y" />

        {chartTradeContext && (
          <ChartOrderOverlay
            chartRef={chartRef}
            chartReadyNonce={chartReadyNonce}
            chartStyle={chartStyle}
            getPriceSeries={getActivePriceSeries}
            containerRef={containerRef}
            barsLength={sanitizedBars.length}
            liveSpotSubCents={liveSpotSubCents}
            isPaper={isPaper}
            pickMode={pickMode}
            onPickModeChange={setPickMode}
            context={chartTradeContext}
          />
        )}

        {/* Pick-on-chart active banner */}
        {pickMode && (
          <div
            className={`pointer-events-none absolute top-2 left-2 z-20 px-2 py-1 rounded-[4px] border font-mono-num text-compact font-semibold ${
              isPaper
                ? 'bg-[#EFECE4]/95 border-[#A88132]/50 text-[#7A5B1A]'
                : 'bg-[#181A1E]/95 border-[#C9A255]/50 text-[#E8CE96]'
            }`}
          >
            {chartTradeContext
              ? `Click any price level on ${effectiveLabel} to set Stop, Limit, or OCO · Esc to cancel`
              : `Click any price level on ${symbol} to set automated TP/SL exit · Esc to cancel`}
          </div>
        )}

        {/* Snap back to live edge button when scrolled back in history */}
        {isScrolledBackFromLive && sanitizedBars.length > 0 && (
          <button
            type="button"
            data-testid="chart-live-btn"
            onPointerDown={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              snapToLiveRef.current?.();
            }}
            title="Jump back to live candle edge"
            className={`absolute bottom-7 right-16 z-20 h-6 px-2 rounded-[4px] border font-mono-num text-compact font-semibold shadow-sm transition-colors ${
              isPaper
                ? 'bg-[#EFECE4]/95 border-[#181A1E]/25 text-[#181A1E] hover:bg-[#181A1E] hover:text-[#F6F3EB]'
                : 'bg-[#181A1E]/95 border-white/[0.18] text-[#E8EAEE] hover:bg-[#E8EAEE] hover:text-[#141517]'
            }`}
          >
            Live →
          </button>
        )}

        {/* Loading Shimmer when no bars hydrated yet */}
        {sanitizedBars.length === 0 && (
          <div
            className={`pointer-events-none absolute inset-0 z-10 flex items-center justify-center ${
              isPaper ? 'bg-[#F6F3EB]/90' : 'bg-[#141517]/90'
            }`}
          >
            <div
              className={`flex flex-col items-center gap-1.5 text-data font-mono-num ${
                isPaper ? 'text-[#646A75]' : 'text-[#7E8591]'
              }`}
            >
              <div
                className={`h-1 w-24 rounded-full overflow-hidden ${
                  isPaper ? 'bg-[#181A1E]/[0.10]' : 'bg-white/[0.08]'
                } ${isLoading ? 'opacity-100' : 'opacity-40'}`}
              >
                {isLoading && (
                  <div
                    className={`h-full w-full bg-gradient-to-r ${
                      isPaper
                        ? 'from-[#181A1E]/5 via-[#181A1E]/35 to-[#181A1E]/5'
                        : 'from-white/5 via-white/35 to-white/5'
                    } animate-pulse`}
                  />
                )}
              </div>
              <span>
                {isLoading
                  ? `Loading ${effectiveLabel} candles…`
                  : emptyStateText ?? `No bars for ${effectiveLabel}`}
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const MultiChartTile = React.memo(MultiChartTileInner, (prev, next) => {
  return (
    prev.slotIndex === next.slotIndex &&
    prev.symbol === next.symbol &&
    prev.seriesKey === next.seriesKey &&
    prev.testId === next.testId &&
    prev.displayLabel === next.displayLabel &&
    prev.displayBadge === next.displayBadge &&
    prev.badgeTone === next.badgeTone &&
    prev.watermarkText === next.watermarkText &&
    prev.referenceCloseSubCents === next.referenceCloseSubCents &&
    prev.readOnlySymbol === next.readOnlySymbol &&
    prev.emptyStateText === next.emptyStateText &&
    prev.interval === next.interval &&
    prev.bounds === next.bounds &&
    prev.bars === next.bars &&
    prev.liveSpotSubCents === next.liveSpotSubCents &&
    prev.isLinkedActive === next.isLinkedActive &&
    prev.isMaximized === next.isMaximized &&
    prev.isLoading === next.isLoading &&
    prev.hasTradablePosition === next.hasTradablePosition &&
    prev.priceLinesSignature === next.priceLinesSignature &&
    prev.syncBus === next.syncBus &&
    prev.onChangeSymbol === next.onChangeSymbol &&
    prev.onLinkToChain === next.onLinkToChain &&
    prev.onPickChartTrigger === next.onPickChartTrigger &&
    prev.onToggleMaximize === next.onToggleMaximize &&
    shallowEqualChartTradeContext(prev.chartTradeContext, next.chartTradeContext)
  );
});
MultiChartTile.displayName = 'MultiChartTile';
