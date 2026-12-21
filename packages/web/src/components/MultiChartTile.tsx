import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  computeEma,
  computeIntradayVwap,
  sanitizeCandleBars,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
} from '../lib/chartsAndAnalytics';
import {
  canMutateLiveCandle,
  computeSessionReferenceOpen,
  getOpenMarketChartPalette,
  isTickInCandleBucket,
  type OpenMarketChartPalette,
} from '../lib/chartUtils';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import { TickerLogo } from './TickerLogo';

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
  const lastBarRef = useRef<CandleBar | null>(null);
  const barsRef = useRef<CandleBar[]>([]);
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
  const wheelRafRef = useRef<number | null>(null);
  const pendingWheelDxRef = useRef<number>(0);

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
  const priceLinesPropRef = useRef(priceLines);
  priceLinesPropRef.current = priceLines;
  const liveSpotRef = useRef(liveSpotSubCents);
  liveSpotRef.current = liveSpotSubCents;

  // Turn off pick mode whenever symbol changes or position is no longer tradable
  useEffect(() => {
    setPickMode(false);
  }, [symbol]);

  useEffect(() => {
    if (!hasTradablePosition) setPickMode(false);
  }, [hasTradablePosition]);

  // Allow Esc to cancel chart price-pick mode cleanly
  useEffect(() => {
    if (!pickMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setPickMode(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pickMode]);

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

    const chart = createChart(el, {
      autoSize: true,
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
        timeVisible: true,
        secondsVisible: false,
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
    });

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    areaSeriesRef.current = null;
    volumeSeriesRef.current = volumeSeries;
    vwapSeriesRef.current = vwapSeries;
    ema9SeriesRef.current = null;
    ema20SeriesRef.current = null;

    const handleCrosshairMove = (param: MouseEventParams<Time>) => {
      const targetEl = ohlcvRef.current;
      // Only real user pointer events (`param.sourceEvent !== undefined`) broadcast hover positions;
      // programmatic updates (candleSeries.update, setData, rAF redraws) have sourceEvent === undefined.
      const isRealUserPointer = param.sourceEvent !== undefined;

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

    const handleVisibleLogicalRangeChange = (logicalRange: LogicalRange | null) => {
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
      if (hasHoveredOwnPlotRef.current && syncBusRef.current?.isEnabled()) {
        hasHoveredOwnPlotRef.current = false;
        syncBusRef.current.broadcastCrosshair(slotIndexRef.current, null);
      }
    };

    // Smooth macOS two-finger horizontal trackpad drag + TradingView-style vertical zoom
    // when scrolling over the right price scale (scroll down compacts, scroll up expands).
    const handleTrackpadHorizontalWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) {
        userHasInteractedRef.current = true;
        syncBusRef.current?.claimWheelLeader(slotIndexRef.current);
        return; // Allow trackpad pinch-to-zoom through to lightweight-charts
      }

      // 1. Vertical price-scale scroll zoom when hovering the right price axis
      const activeChart = chartRef.current;
      if (
        activeChart &&
        barsRef.current.length > 0 &&
        e.deltaY !== 0 &&
        Math.abs(e.deltaY) >= Math.abs(e.deltaX)
      ) {
        const panes = typeof activeChart.panes === 'function' ? activeChart.panes() : [];
        let paneIndex = 0;
        let paneRect: DOMRect | null = null;
        if (panes.length > 0) {
          for (let i = 0; i < panes.length; i++) {
            const p = panes[i];
            if (!p) continue;
            const pEl = typeof p.getHTMLElement === 'function' ? p.getHTMLElement() : null;
            const r = pEl?.getBoundingClientRect?.();
            if (r && r.height > 0 && e.clientY >= r.top && e.clientY <= r.bottom) {
              paneIndex = typeof p.paneIndex === 'function' ? p.paneIndex() : i;
              paneRect = r;
              break;
            }
          }
        } else {
          paneRect = el.getBoundingClientRect();
        }
        if (paneRect && paneRect.width > 0) {
          const rps = activeChart.priceScale('right', paneIndex);
          const rw = typeof rps?.width === 'function' ? Number(rps.width()) : 0;
          if (rw > 0 && e.clientX >= paneRect.right - rw && e.clientX <= paneRect.right) {
            const range = rps.getVisibleRange();
            if (
              range &&
              Number.isFinite(range.from) &&
              Number.isFinite(range.to) &&
              range.to > range.from
            ) {
              if (e.cancelable) e.preventDefault();
              e.stopImmediatePropagation();
              const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? 120 : 1;
              const dy = Math.max(-120, Math.min(120, e.deltaY * unit));
              const factor = Math.exp(dy * 0.0022);
              const mid = (range.from + range.to) / 2;
              const half = (range.to - range.from) / 2;
              const minHalf = Math.max(Math.abs(mid) * 1e-6, 1e-6);
              const nextHalf = Math.max(minHalf, half * factor);
              if (Number.isFinite(nextHalf) && nextHalf <= 1e12) {
                rps.setVisibleRange({ from: mid - nextHalf, to: mid + nextHalf });
              }
              return;
            }
          }
        }
      }

      userHasInteractedRef.current = true;
      syncBusRef.current?.claimWheelLeader(slotIndexRef.current);
      const absX = Math.abs(e.deltaX);
      const absY = Math.abs(e.deltaY);
      if (absX === 0 || absX < absY * 0.6) return;

      e.preventDefault();
      e.stopPropagation();

      pendingWheelDxRef.current += e.deltaX;
      if (wheelRafRef.current === null) {
        wheelRafRef.current = window.requestAnimationFrame(() => {
          wheelRafRef.current = null;
          const totalDx = pendingWheelDxRef.current;
          pendingWheelDxRef.current = 0;
          if (!Number.isFinite(totalDx) || totalDx === 0) return;

          const activeChart = chartRef.current;
          const activeEl = containerRef.current;
          if (!activeChart || !activeEl) return;

          const ts = activeChart.timeScale();
          const cur = ts.getVisibleLogicalRange();
          if (!cur || !Number.isFinite(cur.from) || !Number.isFinite(cur.to)) return;
          const visibleBars = Math.max(5, cur.to - cur.from);
          const plotWidthPx = Math.max(100, activeEl.clientWidth - 58);
          const pxPerBar = plotWidthPx / visibleBars;
          const shiftBars = totalDx / pxPerBar;
          if (!Number.isFinite(shiftBars) || shiftBars === 0) return;

          syncBusRef.current?.claimWheelLeader(slotIndexRef.current);
          try {
            ts.setVisibleLogicalRange({
              from: cur.from + shiftBars,
              to: cur.to + shiftBars,
            });
          } catch {
            // ignore transient range errors if chart cleared mid-frame
          }
        });
      }
    };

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
      } catch {
        // ignore transient range errors if chart cleared mid-frame
      } finally {
        suppressRangeEmitRef.current = false;
      }
    };

    const handleDoubleClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.defaultPrevented) return;
      if (pickModeRef.current || e.shiftKey) return;
      if (
        e.target instanceof Element &&
        e.target.closest('button, input, select, textarea, a, [role="button"]')
      ) {
        return;
      }
      resetChartView();
    };

    el.addEventListener('pointerdown', handleStartDrag, { capture: true, passive: true });
    el.addEventListener('touchstart', handleStartDrag, { capture: true, passive: true });
    window.addEventListener('pointerup', handleEndDrag, { passive: true });
    window.addEventListener('pointercancel', handleEndDrag, { passive: true });
    window.addEventListener('touchend', handleEndDrag, { passive: true });
    window.addEventListener('blur', handleEndDrag, { passive: true });
    el.addEventListener('pointerleave', handlePointerLeave, { passive: true });
    el.addEventListener('wheel', handleTrackpadHorizontalWheel, { passive: false, capture: true });
    el.addEventListener('dblclick', handleDoubleClick);

    const handleClick = (param: MouseEventParams<Time>) => {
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
      if (wheelRafRef.current !== null) {
        window.cancelAnimationFrame(wheelRafRef.current);
        wheelRafRef.current = null;
      }
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      if (fitSkipRafRef.current !== null) {
        window.cancelAnimationFrame(fitSkipRafRef.current);
        fitSkipRafRef.current = null;
      }
      pendingWheelDxRef.current = 0;
      el.removeEventListener('pointerdown', handleStartDrag, { capture: true });
      el.removeEventListener('touchstart', handleStartDrag, { capture: true });
      window.removeEventListener('pointerup', handleEndDrag);
      window.removeEventListener('pointercancel', handleEndDrag);
      window.removeEventListener('touchend', handleEndDrag);
      window.removeEventListener('blur', handleEndDrag);
      el.removeEventListener('pointerleave', handlePointerLeave);
      el.removeEventListener('wheel', handleTrackpadHorizontalWheel, { capture: true });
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
      activePriceLinesRef.current = [];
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
        userHasInteractedRef.current = true;
        suppressRangeEmitRef.current = true;
        try {
          // Align relative to each tile's live right edge so right-side breathing room & pan/zoom
          // stay 100% pixel-locked across all synced tiles (even when dragging into future right margin!)
          if (
            logicalRange &&
            Number.isFinite(logicalRange.from) &&
            Number.isFinite(logicalRange.to) &&
            logicalRange.to > logicalRange.from &&
            ownBars.length > 0
          ) {
            const ownLastIdx = ownBars.length - 1;
            const fromRel = logicalRange.from - sourceLastIdx;
            const toRel = logicalRange.to - sourceLastIdx;
            try {
              chart.timeScale().setVisibleLogicalRange({
                from: ownLastIdx + fromRel,
                to: ownLastIdx + toRel,
              });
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
            ownBars.length > 0 &&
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
        } finally {
          suppressRangeEmitRef.current = false;
        }
      },
    });
  }, [slotIndex, syncBus]);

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
    } else if (!isArea && barsRef.current.length > 0) {
      const latest = lastBarRef.current;
      if (latest) {
        try {
          candleSeries.update({
            time: latest.timeSec as UTCTimestamp,
            open: latest.open,
            high: latest.high,
            low: latest.low,
            close: latest.close,
          });
        } catch {
          // ignore if out of order
        }
      }
    }
    candleSeries.applyOptions({ visible: !isArea });
    areaSeries?.applyOptions({ visible: isArea });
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
    chartRef.current?.applyOptions({
      timeScale: {
        timeVisible: interval !== 'day',
        secondsVisible: interval === '15second' || interval === '30second',
      },
    });
  }, [interval]);

  // Hydrate candles, area & volume when backend candle batch arrives
  useEffect(() => {
    const candleSeries = candleSeriesRef.current;
    const areaSeries = areaSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    const chart = chartRef.current;
    if (!candleSeries || !volumeSeries || !chart) return;

    if (sanitizedBars.length === 0) {
      candleSeries.setData([]);
      if (areaSeries && areaHydratedRef.current) {
        areaSeries.setData([]);
        areaHydratedRef.current = false;
      }
      volumeSeries.setData([]);
      lastBarRef.current = null;
      barsRef.current = [];
      if (ohlcvRef.current) ohlcvRef.current.textContent = '';
      return;
    }

    const isAreaMode = chartStyleRef.current === 'area' && Boolean(areaSeries);
    const candleData: CandlestickData<UTCTimestamp>[] = new Array(sanitizedBars.length);
    const areaData: AreaData<UTCTimestamp>[] | null = isAreaMode
      ? new Array(sanitizedBars.length)
      : null;
    const volumeData: HistogramData<UTCTimestamp>[] = new Array(sanitizedBars.length);
    const normalizedForSync: CandleBar[] = new Array(sanitizedBars.length);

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

    suppressRangeEmitRef.current = true;
    try {
      candleSeries.setData(candleData);
      if (areaData && areaSeries) {
        areaSeries.setData(areaData);
        areaHydratedRef.current = true;
      } else {
        areaHydratedRef.current = false;
      }
      volumeSeries.setData(volumeData);
    } finally {
      suppressRangeEmitRef.current = false;
    }

    barsRef.current = normalizedForSync;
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
    const contextKey = `${effectiveSeriesKey}:${interval}:${bounds}`;
    if (fittedContextKeyRef.current !== contextKey) {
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
        if (
          syncedRange?.logicalRange &&
          Number.isFinite(syncedRange.logicalRange.from) &&
          Number.isFinite(syncedRange.logicalRange.to) &&
          syncedRange.logicalRange.to > syncedRange.logicalRange.from &&
          normalizedForSync.length > 0
        ) {
          userHasInteractedRef.current = true;
          const ownLastIdx = normalizedForSync.length - 1;
          const fromRel = syncedRange.logicalRange.from - syncedRange.sourceLastIdx;
          const toRel = syncedRange.logicalRange.to - syncedRange.sourceLastIdx;
          chart.timeScale().setVisibleLogicalRange({
            from: ownLastIdx + fromRel,
            to: ownLastIdx + toRel,
          });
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
        }
      } catch {
        // ignore transient layout errors when container has zero width
      } finally {
        suppressRangeEmitRef.current = false;
      }
    }
  }, [sanitizedBars, symbol, effectiveSeriesKey, interval, bounds]);

  // Compute & apply VWAP only when toggled on
  useEffect(() => {
    const vwapSeries = vwapSeriesRef.current;
    if (!vwapSeries) return;
    if (!showVwap || sanitizedBars.length === 0) {
      vwapSeries.applyOptions({ visible: false });
      vwapSeries.setData([]);
      return;
    }
    const pts = computeIntradayVwap(sanitizedBars, interval);
    const lineData: LineData<UTCTimestamp>[] = [];
    for (const p of pts) {
      if (Number.isFinite(p.value)) {
        lineData.push({ time: p.timeSec as UTCTimestamp, value: p.value });
      }
    }
    vwapSeries.setData(lineData);
    vwapSeries.applyOptions({ visible: lineData.length > 0 });
  }, [showVwap, sanitizedBars, interval]);

  // Lazily create & apply EMA9 + EMA20 ONLY when toggled on
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    if (!showEma || sanitizedBars.length === 0) {
      if (ema9SeriesRef.current) {
        ema9SeriesRef.current.applyOptions({ visible: false });
        ema9SeriesRef.current.setData([]);
      }
      if (ema20SeriesRef.current) {
        ema20SeriesRef.current.applyOptions({ visible: false });
        ema20SeriesRef.current.setData([]);
      }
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
      });
    }
    if (!ema20SeriesRef.current) {
      ema20SeriesRef.current = chart.addSeries(LineSeries, {
        color: palette.ema20,
        lineWidth: 1,
        priceLineVisible: false,
        lastValueVisible: false,
        crosshairMarkerVisible: false,
      });
    }
    const e9 = computeEma(sanitizedBars, 9)
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({
        time: p.timeSec as UTCTimestamp,
        value: p.value,
      }));
    const e20 = computeEma(sanitizedBars, 20)
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({
        time: p.timeSec as UTCTimestamp,
        value: p.value,
      }));
    ema9SeriesRef.current.setData(e9);
    ema20SeriesRef.current.setData(e20);
    ema9SeriesRef.current.applyOptions({ visible: e9.length > 0 });
    ema20SeriesRef.current.applyOptions({ visible: e20.length > 0 });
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
    if (!isTickInCandleBucket(lastBar.timeSec, intervalRef.current, nowMs)) {
      return;
    }

    const spot = liveSpotSubCents / SUBCENTS_PER_DOLLAR;
    if (!Number.isFinite(spot) || spot <= 0) return;

    const prevUp = lastBar.close >= lastBar.open;
    const updated: CandleBar = {
      ...lastBar,
      high: Math.max(lastBar.high, spot),
      low: Math.min(lastBar.low, spot),
      close: spot,
    };
    const nextUp = updated.close >= updated.open;
    lastBarRef.current = updated;
    if (barsRef.current.length > 0) {
      barsRef.current[barsRef.current.length - 1] = updated;
    }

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
      if (prevUp !== nextUp) {
        const livePalette = getOpenMarketChartPalette(isPaperRef.current);
        volumeSeriesRef.current?.update({
          time: updated.timeSec as UTCTimestamp,
          value: updated.volume,
          color: nextUp ? livePalette.upVolume : livePalette.downVolume,
        });
      }
    } catch {
      // ignore out-of-order update race during rapid symbol/interval transitions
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
    const cleaned = symbolDraft.trim().toUpperCase().replace(/[^A-Z0-9.]/g, '');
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
        tilePointerDownRef.current = { x: e.clientX, y: e.clientY };
      }}
      onPointerUp={(e) => {
        const start = tilePointerDownRef.current;
        tilePointerDownRef.current = null;
        if (readOnlySymbol || !start || e.button !== 0 || isLinkedActive || pickMode) return;
        const dx = e.clientX - start.x;
        const dy = e.clientY - start.y;
        if (dx * dx + dy * dy <= 36) {
          onLinkToChain(symbol, false);
        }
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
          isUltraCompactTile ? 'px-1' : isCompactTile ? 'px-1.5' : 'px-2'
        } border-b ${
          isPaper
            ? 'border-[#181A1E]/[0.10] bg-[#EFECE4]'
            : 'border-white/[0.075] bg-[#181A1E]'
        } flex items-center justify-between gap-1 select-none`}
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

          {!readOnlySymbol && !isUltraCompactTile && (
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

          {!readOnlySymbol && !isUltraCompactTile && hasTradablePosition && (
            <button
              type="button"
              onClick={() => setPickMode((p) => !p)}
              title={`Click any price on ${symbol} chart to set automated TP/SL exit order (or Shift+Click anytime)`}
              aria-label={`Pick trigger price on ${symbol} chart`}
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
              {pickMode ? 'Cancel' : 'TP/SL'}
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
            {isMaximized ? 'Grid' : 'Expand'}
          </button>
        </div>
      </div>

      {/* Chart Canvas Surface */}
      <div className={`relative flex-1 min-h-0 w-full overscroll-x-none [contain:layout_style_paint] ${pickMode ? 'cursor-crosshair' : ''}`}>
        <div ref={containerRef} className="absolute inset-0 overscroll-x-none touch-pan-y" />

        {/* Pick-on-chart active banner */}
        {pickMode && (
          <div
            className={`pointer-events-none absolute top-2 left-2 z-20 px-2 py-1 rounded-[4px] border font-mono-num text-compact font-semibold ${
              isPaper
                ? 'bg-[#EFECE4]/95 border-[#A88132]/50 text-[#7A5B1A]'
                : 'bg-[#181A1E]/95 border-[#C9A255]/50 text-[#E8CE96]'
            }`}
          >
            Click any price level on {symbol} to set automated TP/SL exit · Esc to cancel
          </div>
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
    prev.onToggleMaximize === next.onToggleMaximize
  );
});
MultiChartTile.displayName = 'MultiChartTile';
