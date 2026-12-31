import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createTextWatermark,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type AutoscaleInfo,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ITextWatermarkPluginApi,
  type LineData,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import { SUBCENTS_PER_DOLLAR } from '@better-robinhood/shared';
import { Maximize2, Minimize2 } from 'lucide-react';
import {
  computeEmaWithTailState,
  computeIntradayVwapWithTailState,
  computeMacdWithTailState,
  computeRsiWithTailState,
  computeSmaWithTailState,
  sanitizeCandleBars,
  stepEmaTail,
  stepMacdTail,
  stepRsiTail,
  stepSmaTail,
  stepVwapTail,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
  type EmaTailState,
  type MacdPoint,
  type MacdTailState,
  type RsiTailState,
  type SmaTailState,
  type VwapTailState,
} from '../lib/chartsAndAnalytics';
import {
  isHigherTimeframeInterval,
  NORMALIZED_CHART_TIMEFRAMES,
  TIMEFRAME_SPEC_BY_ID,
  type NormalizedTimeframeId,
} from '../lib/chartTimeframes';
import {
  attachChartWheelInteractions,
  canMutateLiveCandle,
  computePreservedLogicalRangeAfterSetData,
  computeSessionReferenceOpen,
  EXCLUDE_FROM_PRICE_AUTOSCALE,
  getEasternChartTimeOptions,
  getLiveRolloverBucketSec,
  getOpenMarketChartPalette,
  isTickInCandleBucket,
  sanitizeTickerSymbol,
} from '../lib/chartUtils';
import { useIsPaperTheme } from '../hooks/useIsPaperTheme';
import {
  makeEquityInstrumentKey,
  publishChartHover,
  subscribeLadderHover,
} from '../lib/ladderChartSync';
import { TickerLogo } from './TickerLogo';
import { ChartOrderOverlay, type ChartTradeContext } from './ChartOrderOverlay';
import { shallowEqualChartTradeContext } from '../lib/chartOrderOverlay';

export type TosTimeframeId = NormalizedTimeframeId;

const ALL_TOS_TIMEFRAMES: readonly TosTimeframeId[] = NORMALIZED_CHART_TIMEFRAMES.map((t) => t.id);

export interface TosChartTileProps {
  timeframeId: TosTimeframeId;
  timeframeLabel: string;
  interval: ChartInterval;
  bounds: ChartBounds;
  symbol: string;
  bars: readonly CandleBar[];
  liveSpotSubCents: number | null;
  bidSubCents?: number | null;
  askSubCents?: number | null;
  changePct?: number | null;
  isLoading: boolean;
  errorMessage?: string | null;
  showStudies: boolean;
  showMovingAverages?: boolean;
  isMaximized: boolean;
  linkGroup?: number;
  isFocused?: boolean;
  onToggleMaximize: (tf: TosTimeframeId) => void;
  onChangeSymbol?: (nextSymbol: string) => void;
  onChangeTimeframe?: (nextTf: TosTimeframeId) => void;
  onCycleLinkGroup?: () => void;
  onRefresh?: () => void;
  testId?: string;
  chartTradeContext?: ChartTradeContext | null;
}

const RIGHT_OFFSET_BARS = 6;
const DEFAULT_MAX_VISIBLE_BARS = 110;

const LINK_GROUP_STYLES: Record<number, { label: string; title: string; cls: string }> = {
  0: {
    label: '—',
    title: 'Unlinked (independent symbol) — click to assign Link Group 1',
    cls: 'bg-white/[0.04] text-[#7E8591] border-white/[0.1] hover:text-[#E8EAEE]',
  },
  1: {
    label: '1',
    title: 'Link Group 1 (synced with Group 1 panes) — click to cycle group',
    cls: 'bg-[#6E2B2B]/75 text-[#F2BCB6] border-[#D1594D]/45',
  },
  2: {
    label: '2',
    title: 'Link Group 2 (synced with Group 2 panes) — click to cycle group',
    cls: 'bg-[#163834] text-[#7FE0D6] border-[#26A69A]/50',
  },
  3: {
    label: '3',
    title: 'Link Group 3 (synced with Group 3 panes) — click to cycle group',
    cls: 'bg-[#3A2E14] text-[#F0CE86] border-[#D4A14B]/50',
  },
  4: {
    label: '4',
    title: 'Link Group 4 (synced with Group 4 panes) — click to cycle group',
    cls: 'bg-[#1A2B45] text-[#93C5FD] border-[#4A90E2]/50',
  },
};

function isHigherTimeframe(timeframeId: TosTimeframeId, interval: ChartInterval): boolean {
  return TIMEFRAME_SPEC_BY_ID[timeframeId].isHigherTimeframe || isHigherTimeframeInterval(interval);
}

function formatVolCompact(vol: number): string {
  if (!Number.isFinite(vol) || vol <= 0) return '0';
  if (vol >= 1_000_000_000) return `${(vol / 1_000_000_000).toFixed(1)}B`;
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

function formatRsiValue(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return val.toFixed(1);
}

function formatMacdValues(
  macd: number | null,
  signal: number | null,
  hist: number | null,
): string {
  if (macd === null || !Number.isFinite(macd)) return '—';
  const mStr = macd.toFixed(2);
  const sStr = signal !== null && Number.isFinite(signal) ? signal.toFixed(2) : '—';
  const hStr =
    hist !== null && Number.isFinite(hist) ? `${hist >= 0 ? '+' : ''}${hist.toFixed(2)}` : '—';
  return `${mStr} / ${sStr} (${hStr})`;
}

const TosChartTileInner: React.FC<TosChartTileProps> = ({
  timeframeId,
  timeframeLabel,
  interval,
  bounds,
  symbol,
  bars,
  liveSpotSubCents,
  bidSubCents,
  askSubCents,
  changePct,
  isLoading,
  errorMessage,
  showStudies,
  showMovingAverages = true,
  isMaximized,
  linkGroup = 0,
  isFocused = false,
  onToggleMaximize,
  onChangeSymbol,
  onChangeTimeframe,
  onCycleLinkGroup,
  onRefresh,
  testId,
  chartTradeContext = null,
}) => {
  const [editingSymbol, setEditingSymbol] = useState(false);
  const [symbolDraft, setSymbolDraft] = useState(symbol);
  const [pickMode, setPickMode] = useState(false);
  const [chartReadyNonce, setChartReadyNonce] = useState(0);
  const getCandleSeries = useCallback(() => candleSeriesRef.current, []);
  const isPaper = useIsPaperTheme();
  const isPaperRef = useRef(isPaper);
  isPaperRef.current = isPaper;

  const containerRef = useRef<HTMLDivElement | null>(null);
  const ohlcvRef = useRef<HTMLSpanElement | null>(null);
  const rsiOverlayRef = useRef<HTMLDivElement | null>(null);
  const rsiValueRef = useRef<HTMLSpanElement | null>(null);
  const macdOverlayRef = useRef<HTMLDivElement | null>(null);
  const macdValueRef = useRef<HTMLSpanElement | null>(null);
  const symbolInputRef = useRef<HTMLInputElement | null>(null);

  // lightweight-charts v5.4 imperative refs (zero React re-renders on hover/ticks)
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const ema9SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const ema20SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const sma50SeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const vwapSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const rsiSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const rsiUpperLineRef = useRef<IPriceLine | null>(null);
  const rsiLowerLineRef = useRef<IPriceLine | null>(null);
  const macdHistSeriesRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const macdLineSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const macdSignalSeriesRef = useRef<ISeriesApi<'Line'> | null>(null);
  const watermarkRef = useRef<ITextWatermarkPluginApi<Time> | null>(null);

  const lastBarRef = useRef<CandleBar | null>(null);
  const barsRef = useRef<CandleBar[]>([]);
  const macdPointsRef = useRef<MacdPoint[]>([]);
  const latestRsiRef = useRef<number | null>(null);
  const latestMacdRef = useRef<{ macd: number; signal: number; histogram: number } | null>(null);
  const showStudiesRef = useRef<boolean>(showStudies);
  showStudiesRef.current = showStudies;
  const showMovingAveragesRef = useRef<boolean>(showMovingAverages);
  showMovingAveragesRef.current = showMovingAverages;
  const ema9TailStateRef = useRef<EmaTailState | null>(null);
  const ema20TailStateRef = useRef<EmaTailState | null>(null);
  const sma50TailStateRef = useRef<SmaTailState | null>(null);
  const vwapTailStateRef = useRef<VwapTailState | null>(null);
  const rsiTailStateRef = useRef<RsiTailState | null>(null);
  const macdTailStateRef = useRef<MacdTailState | null>(null);
  const lastIncrementalBarsRef = useRef<readonly CandleBar[] | null>(null);
  const maHydratedKeyRef = useRef<string>('');
  const missedHiddenTickRef = useRef<boolean>(false);
  const [visResumeNonce, setVisResumeNonce] = useState<number>(0);
  const isCrosshairActiveRef = useRef<boolean>(false);
  const suppressLadderCrosshairEmitRef = useRef<boolean>(false);
  const externalLadderCrosshairActiveRef = useRef<boolean>(false);
  const ladderHoverLineRef = useRef<IPriceLine | null>(null);
  const equityInstrumentKey = makeEquityInstrumentKey(symbol);
  const equityInstrumentKeyRef = useRef<string>(equityInstrumentKey);
  equityInstrumentKeyRef.current = equityInstrumentKey;
  const fittedContextKeyRef = useRef<string>('');
  const userHasInteractedRef = useRef<boolean>(false);
  const suppressRangeInteractionRef = useRef<boolean>(false);
  const barsCountRef = useRef<number>(0);
  const lastMeasuredWidthRef = useRef<number>(0);
  const syncStudyOverlayPositionsRef = useRef<(() => void) | null>(null);
  const overlayRafRef = useRef<number | null>(null);
  const resizeRafRef = useRef<number | null>(null);

  // Latest prop refs for imperative handlers
  const symbolRef = useRef(symbol);
  symbolRef.current = symbol;
  const timeframeIdRef = useRef(timeframeId);
  timeframeIdRef.current = timeframeId;
  const intervalRef = useRef(interval);
  intervalRef.current = interval;
  const boundsRef = useRef(bounds);
  boundsRef.current = bounds;
  const liveSpotRef = useRef(liveSpotSubCents);
  liveSpotRef.current = liveSpotSubCents;
  const isMaximizedRef = useRef(isMaximized);
  isMaximizedRef.current = isMaximized;

  useEffect(() => {
    if (!editingSymbol) {
      setSymbolDraft(symbol);
    } else {
      symbolInputRef.current?.focus();
      symbolInputRef.current?.select();
    }
  }, [editingSymbol, symbol]);

  // Cancel inline edit if onChangeSymbol becomes unavailable
  useEffect(() => {
    if (!onChangeSymbol && editingSymbol) {
      setEditingSymbol(false);
    }
  }, [onChangeSymbol, editingSymbol]);

  useEffect(() => {
    setPickMode(false);
  }, [symbol]);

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

  const sanitizedBars = useMemo(() => sanitizeCandleBars(bars), [bars]);

  const lastBar = sanitizedBars[sanitizedBars.length - 1] ?? null;
  const displaySpot =
    liveSpotSubCents && Number.isFinite(liveSpotSubCents) && liveSpotSubCents > 0
      ? liveSpotSubCents / SUBCENTS_PER_DOLLAR
      : lastBar && Number.isFinite(lastBar.close)
        ? lastBar.close
        : null;

  const refOpen = useMemo(
    () =>
      computeSessionReferenceOpen(
        sanitizedBars,
        isHigherTimeframe(timeframeId, interval) ? 'day' : interval,
      ),
    [sanitizedBars, timeframeId, interval],
  );

  const resolvedChangePct = useMemo(() => {
    if (typeof changePct === 'number' && Number.isFinite(changePct)) {
      return changePct;
    }
    if (
      displaySpot !== null &&
      Number.isFinite(displaySpot) &&
      refOpen !== null &&
      Number.isFinite(refOpen) &&
      refOpen > 0
    ) {
      return ((displaySpot - refOpen) / refOpen) * 100;
    }
    return null;
  }, [changePct, displaySpot, refOpen]);

  const isPositive = (resolvedChangePct ?? 0) >= 0;

  const bidDollars =
    bidSubCents && Number.isFinite(bidSubCents) && bidSubCents > 0
      ? bidSubCents / SUBCENTS_PER_DOLLAR
      : null;
  const askDollars =
    askSubCents && Number.isFinite(askSubCents) && askSubCents > 0
      ? askSubCents / SUBCENTS_PER_DOLLAR
      : null;

  // Mount (or cleanly recreate on showStudies toggle) lightweight-charts v5.4 multi-pane instance
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const higherTf = isHigherTimeframe(timeframeIdRef.current, intervalRef.current);
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    const initialEasternTimeOpts = getEasternChartTimeOptions({
      isInterday: higherTf,
      secondsVisible: intervalRef.current === '15second' || intervalRef.current === '30second',
    });

    const chart = createChart(el, {
      autoSize: true,
      localization: initialEasternTimeOpts.localization,
      layout: {
        background: { type: ColorType.Solid, color: palette.canvasBg },
        textColor: palette.axisText,
        fontFamily:
          "'Azeret Mono', 'Geist Mono', 'JetBrains Mono', ui-monospace, SFMono-Regular, monospace",
        fontSize: 9.5,
        attributionLogo: false,
        panes: {
          enableResize: true,
          separatorColor: palette.paneSeparator,
          separatorHoverColor: palette.paneSeparatorHover,
        },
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
        scaleMargins: { top: 0.1, bottom: 0.18 },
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

    // Pane 0: Subtle centered symbol watermark
    const firstPane = chart.panes()[0];
    if (firstPane) {
      watermarkRef.current = createTextWatermark(firstPane, {
        horzAlign: 'center',
        vertAlign: 'center',
        lines: [
          {
            text: symbolRef.current,
            color: palette.watermark,
            fontSize: isMaximizedRef.current ? 44 : 26,
            fontStyle: 'bold',
            fontFamily: "'Geist', 'Inter', system-ui, sans-serif",
          },
        ],
      });
    }

    // Pane 0: Main Candlestick Series
    const candleSeries = chart.addSeries(
      CandlestickSeries,
      {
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
      },
      0,
    );

    // Pane 0: Volume Histogram overlaid at bottom 20%
    const volumeSeries = chart.addSeries(
      HistogramSeries,
      {
        priceFormat: { type: 'volume' },
        priceScaleId: '',
        lastValueVisible: false,
        priceLineVisible: false,
      },
      0,
    );
    volumeSeries.priceScale().applyOptions({
      scaleMargins: { top: 0.8, bottom: 0 },
    });

    // Pane 0: Moving Averages & Intraday VWAP are created lazily when showMovingAverages is enabled
    // Optional Pane 1 (RSI 14) & Pane 2 (MACD 12, 26, 9)
    let rsiSeries: ISeriesApi<'Line'> | null = null;
    let rsiUpperLine: IPriceLine | null = null;
    let rsiLowerLine: IPriceLine | null = null;
    let macdHistSeries: ISeriesApi<'Histogram'> | null = null;
    let macdLineSeries: ISeriesApi<'Line'> | null = null;
    let macdSignalSeries: ISeriesApi<'Line'> | null = null;

    if (showStudies) {
      rsiSeries = chart.addSeries(
        LineSeries,
        {
          color: palette.rsiLine,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: (original: () => AutoscaleInfo | null) => {
            const res = original();
            if (!res || !res.priceRange) {
              return { priceRange: { minValue: 20, maxValue: 80 } };
            }
            return {
              ...res,
              priceRange: {
                minValue: Math.min(20, res.priceRange.minValue),
                maxValue: Math.max(80, res.priceRange.maxValue),
              },
            };
          },
        },
        1,
      );
      rsiUpperLine = rsiSeries.createPriceLine({
        price: 70,
        color: palette.rsiUpper,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: '',
      });
      rsiLowerLine = rsiSeries.createPriceLine({
        price: 30,
        color: palette.rsiLower,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: false,
        title: '',
      });

      macdHistSeries = chart.addSeries(
        HistogramSeries,
        {
          priceLineVisible: false,
          lastValueVisible: false,
          base: 0,
        },
        2,
      );
      macdLineSeries = chart.addSeries(
        LineSeries,
        {
          color: palette.macdLine,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        },
        2,
      );
      macdSignalSeries = chart.addSeries(
        LineSeries,
        {
          color: palette.macdSignal,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
        },
        2,
      );

      // Apply ~60% / ~20% / ~20% vertical proportions via stretch factors
      const panes = chart.panes();
      panes[0]?.setStretchFactor(3);
      panes[1]?.setStretchFactor(1);
      panes[2]?.setStretchFactor(1);

      try {
        chart.priceScale('right', 1).applyOptions({
          scaleMargins: { top: 0.12, bottom: 0.12 },
          borderColor: palette.scaleBorder,
        });
        chart.priceScale('right', 2).applyOptions({
          scaleMargins: { top: 0.14, bottom: 0.14 },
          borderColor: palette.scaleBorder,
        });
      } catch {
        // ignore if price scale not yet initialized
      }
    }

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    ema9SeriesRef.current = null;
    ema20SeriesRef.current = null;
    sma50SeriesRef.current = null;
    vwapSeriesRef.current = null;
    rsiSeriesRef.current = rsiSeries;
    rsiUpperLineRef.current = rsiUpperLine;
    rsiLowerLineRef.current = rsiLowerLine;
    macdHistSeriesRef.current = macdHistSeries;
    macdLineSeriesRef.current = macdLineSeries;
    macdSignalSeriesRef.current = macdSignalSeries;
    setChartReadyNonce((n) => n + 1);

    const syncStudyOverlayPositions = () => {
      if (!showStudies || chartRef.current !== chart) return;
      const rootRect = el.getBoundingClientRect();
      if (rootRect.height <= 0) return;
      const panes = chart.panes();
      const pane1El = panes[1]?.getHTMLElement?.();
      const pane2El = panes[2]?.getHTMLElement?.();

      if (rsiOverlayRef.current && pane1El) {
        const r1 = pane1El.getBoundingClientRect();
        if (r1.height > 0) {
          rsiOverlayRef.current.style.top = `${Math.max(0, Math.round(r1.top - rootRect.top) + 3)}px`;
        }
      }
      if (macdOverlayRef.current && pane2El) {
        const r2 = pane2El.getBoundingClientRect();
        if (r2.height > 0) {
          macdOverlayRef.current.style.top = `${Math.max(0, Math.round(r2.top - rootRect.top) + 3)}px`;
        }
      }
    };

    const scheduleSyncOverlayPositions = () => {
      if (overlayRafRef.current !== null) {
        window.cancelAnimationFrame(overlayRafRef.current);
      }
      overlayRafRef.current = window.requestAnimationFrame(() => {
        overlayRafRef.current = null;
        syncStudyOverlayPositions();
      });
    };

    syncStudyOverlayPositionsRef.current = scheduleSyncOverlayPositions;
    scheduleSyncOverlayPositions();

    const handleCrosshairMove = (param: MouseEventParams<Time>) => {
      const ohlcvEl = ohlcvRef.current;

      // Publish live Y-axis price to paired ToS Stock DOM ladder (60fps, zero React re-renders)
      if (param.sourceEvent !== undefined && !suppressLadderCrosshairEmitRef.current) {
        const hoverPx = param.point ? candleSeries.coordinateToPrice(param.point.y) : null;
        if (hoverPx !== null && Number.isFinite(hoverPx) && hoverPx > 0) {
          publishChartHover({
            instrumentKey: equityInstrumentKeyRef.current,
            priceSubCents: Math.round(hoverPx * SUBCENTS_PER_DOLLAR),
          });
        } else {
          publishChartHover(null);
        }
      }

      if (param.point && param.time !== undefined) {
        const cData = param.seriesData.get(candleSeries) as CandlestickData<Time> | undefined;
        const vData = param.seriesData.get(volumeSeries) as HistogramData<Time> | undefined;

        if (cData && typeof cData.open === 'number') {
          isCrosshairActiveRef.current = true;
          const vol = vData && typeof vData.value === 'number' ? vData.value : 0;
          if (ohlcvEl) {
            ohlcvEl.textContent = formatOhlcvLine(
              cData.open,
              cData.high,
              cData.low,
              cData.close,
              vol,
            );
          }

          if (rsiSeries && rsiValueRef.current) {
            const rData = param.seriesData.get(rsiSeries) as LineData<Time> | undefined;
            rsiValueRef.current.textContent = formatRsiValue(
              rData && typeof rData.value === 'number' ? rData.value : null,
            );
          }

          if (macdLineSeries && macdSignalSeries && macdHistSeries && macdValueRef.current) {
            const mData = param.seriesData.get(macdLineSeries) as LineData<Time> | undefined;
            const sData = param.seriesData.get(macdSignalSeries) as LineData<Time> | undefined;
            const hData = param.seriesData.get(macdHistSeries) as HistogramData<Time> | undefined;
            macdValueRef.current.textContent = formatMacdValues(
              mData && typeof mData.value === 'number' ? mData.value : null,
              sData && typeof sData.value === 'number' ? sData.value : null,
              hData && typeof hData.value === 'number' ? hData.value : null,
            );
          }
          return;
        }
      }

      isCrosshairActiveRef.current = false;
      const latest = lastBarRef.current;
      if (ohlcvEl) {
        ohlcvEl.textContent = latest
          ? formatOhlcvLine(latest.open, latest.high, latest.low, latest.close, latest.volume)
          : '';
      }
      if (rsiValueRef.current) {
        rsiValueRef.current.textContent = formatRsiValue(latestRsiRef.current);
      }
      if (macdValueRef.current) {
        const latestMacd = latestMacdRef.current;
        macdValueRef.current.textContent = latestMacd
          ? formatMacdValues(latestMacd.macd, latestMacd.signal, latestMacd.histogram)
          : '—';
      }
    };

    const handleVisibleLogicalRangeChange = () => {
      if (suppressRangeInteractionRef.current) return;
      userHasInteractedRef.current = true;
    };

    const handlePointerUp = () => {
      // Pane separator drag finishes on pointerup; re-align pane labels
      scheduleSyncOverlayPositions();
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
      const count = barsCountRef.current;
      suppressRangeInteractionRef.current = true;
      try {
        if (count > 0) {
          const maxInitial = isMaximizedRef.current ? 220 : DEFAULT_MAX_VISIBLE_BARS;
          const fromIdx = count <= maxInitial ? -1 : count - maxInitial;
          chart.timeScale().setVisibleLogicalRange({
            from: fromIdx,
            to: count - 1 + RIGHT_OFFSET_BARS,
          });
        } else {
          chart.timeScale().fitContent();
        }
      } catch {
        // ignore transient layout errors
      } finally {
        suppressRangeInteractionRef.current = false;
      }
      scheduleSyncOverlayPositions();
    };

    const handleDoubleClick = (e: MouseEvent) => {
      if (e.button !== 0 || e.defaultPrevented) return;
      if (
        e.target instanceof Element &&
        e.target.closest('button, input, select, textarea, a, [role="button"]')
      ) {
        return;
      }
      resetChartView();
    };

    const detachWheelInteractions = attachChartWheelInteractions({
      el,
      getChart: () => chartRef.current,
      hasBars: () => barsCountRef.current > 0,
      onPinchOrScrollStart: () => {
        userHasInteractedRef.current = true;
      },
    });

    const handlePointerLeave = () => {
      publishChartHover(null);
    };

    let pointerStartedInside = false;
    const handlePointerDownInside = () => {
      pointerStartedInside = true;
    };
    const handleScopedPointerUp = () => {
      if (!pointerStartedInside) return;
      pointerStartedInside = false;
      handlePointerUp();
    };

    el.addEventListener('pointerdown', handlePointerDownInside, { passive: true });
    window.addEventListener('pointerup', handleScopedPointerUp, { passive: true });
    el.addEventListener('pointerleave', handlePointerLeave, { passive: true });
    el.addEventListener('dblclick', handleDoubleClick);

    const initialW = el.clientWidth;
    if (initialW > 0) {
      lastMeasuredWidthRef.current = Math.round(initialW);
    }

    const resizeObs =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            if (chartRef.current !== chart) return;
            const rect = entries[0]?.contentRect;
            if (
              !rect ||
              !Number.isFinite(rect.width) ||
              !Number.isFinite(rect.height) ||
              rect.width <= 0 ||
              rect.height <= 0
            ) {
              return;
            }
            const roundedW = Math.round(rect.width);
            if (resizeRafRef.current !== null) {
              window.cancelAnimationFrame(resizeRafRef.current);
            }
            resizeRafRef.current = window.requestAnimationFrame(() => {
              resizeRafRef.current = null;
              if (chartRef.current !== chart) return;
              scheduleSyncOverlayPositions();

              const widthDelta = Math.abs(roundedW - lastMeasuredWidthRef.current);
              if (widthDelta >= 24) {
                lastMeasuredWidthRef.current = roundedW;
                if (!userHasInteractedRef.current && barsCountRef.current > 0) {
                  const count = barsCountRef.current;
                  const maxInitial = isMaximizedRef.current ? 220 : DEFAULT_MAX_VISIBLE_BARS;
                  const fromIdx = count <= maxInitial ? -1 : count - maxInitial;
                  suppressRangeInteractionRef.current = true;
                  try {
                    chart.timeScale().setVisibleLogicalRange({
                      from: fromIdx,
                      to: count - 1 + RIGHT_OFFSET_BARS,
                    });
                  } catch {
                    // ignore transient layout errors
                  } finally {
                    suppressRangeInteractionRef.current = false;
                  }
                }
              }
            });
          })
        : null;

    if (resizeObs) resizeObs.observe(el);
    chart.subscribeCrosshairMove(handleCrosshairMove);
    chart.timeScale().subscribeVisibleLogicalRangeChange(handleVisibleLogicalRangeChange);

    return () => {
      if (overlayRafRef.current !== null) {
        window.cancelAnimationFrame(overlayRafRef.current);
        overlayRafRef.current = null;
      }
      if (resizeRafRef.current !== null) {
        window.cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
      syncStudyOverlayPositionsRef.current = null;
      resizeObs?.disconnect();
      detachWheelInteractions();
      el.removeEventListener('pointerdown', handlePointerDownInside);
      window.removeEventListener('pointerup', handleScopedPointerUp);
      el.removeEventListener('pointerleave', handlePointerLeave);
      el.removeEventListener('dblclick', handleDoubleClick);
      chart.unsubscribeCrosshairMove(handleCrosshairMove);
      chart.timeScale().unsubscribeVisibleLogicalRangeChange(handleVisibleLogicalRangeChange);
      try {
        watermarkRef.current?.detach();
      } catch {
        // ignore if already detached
      }
      watermarkRef.current = null;
      ladderHoverLineRef.current = null;
      externalLadderCrosshairActiveRef.current = false;
      publishChartHover(null);
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      ema9SeriesRef.current = null;
      ema20SeriesRef.current = null;
      sma50SeriesRef.current = null;
      vwapSeriesRef.current = null;
      rsiSeriesRef.current = null;
      rsiUpperLineRef.current = null;
      rsiLowerLineRef.current = null;
      macdHistSeriesRef.current = null;
      macdLineSeriesRef.current = null;
      macdSignalSeriesRef.current = null;
      lastBarRef.current = null;
      barsRef.current = [];
      macdPointsRef.current = [];
      latestRsiRef.current = null;
      latestMacdRef.current = null;
      ema9TailStateRef.current = null;
      ema20TailStateRef.current = null;
      sma50TailStateRef.current = null;
      vwapTailStateRef.current = null;
      rsiTailStateRef.current = null;
      macdTailStateRef.current = null;
      barsCountRef.current = 0;
      fittedContextKeyRef.current = '';
      userHasInteractedRef.current = false;
    };
  }, [showStudies]);

  // Subscribe to paired ToS DOM Ladder hover -> move horizontal crosshair & dashed price line in real time
  useEffect(() => {
    const clearLadderHoverOverlay = () => {
      const candleSeries = candleSeriesRef.current;
      if (ladderHoverLineRef.current && candleSeries) {
        try {
          candleSeries.removePriceLine(ladderHoverLineRef.current);
        } catch {
          // ignore
        }
      }
      ladderHoverLineRef.current = null;
      if (externalLadderCrosshairActiveRef.current) {
        externalLadderCrosshairActiveRef.current = false;
        const chart = chartRef.current;
        if (chart) {
          suppressLadderCrosshairEmitRef.current = true;
          try {
            chart.clearCrosshairPosition();
          } catch {
            // ignore
          } finally {
            suppressLadderCrosshairEmitRef.current = false;
          }
        }
      }
    };

    const unsub = subscribeLadderHover((ev) => {
      const chart = chartRef.current;
      const candleSeries = candleSeriesRef.current;
      if (
        !ev ||
        ev.instrumentKey !== equityInstrumentKey ||
        ev.priceSubCents <= 0 ||
        !chart ||
        !candleSeries
      ) {
        clearLadderHoverOverlay();
        return;
      }
      const priceDollars = ev.priceSubCents / SUBCENTS_PER_DOLLAR;
      const lineColor =
        ev.side === 'buy' ? '#33B8AB' : ev.side === 'sell' ? '#DE6E62' : '#E8C684';
      const title = ev.side === 'buy' ? 'BUY' : ev.side === 'sell' ? 'SELL' : 'DOM';
      try {
        if (!ladderHoverLineRef.current) {
          ladderHoverLineRef.current = candleSeries.createPriceLine({
            price: priceDollars,
            color: lineColor,
            lineWidth: 1,
            lineStyle: LineStyle.Dashed,
            axisLabelVisible: true,
            title,
          });
        } else {
          ladderHoverLineRef.current.applyOptions({
            price: priceDollars,
            color: lineColor,
            title,
          });
        }
        const latest = lastBarRef.current;
        if (latest) {
          suppressLadderCrosshairEmitRef.current = true;
          try {
            chart.setCrosshairPosition(priceDollars, latest.timeSec as UTCTimestamp, candleSeries);
            externalLadderCrosshairActiveRef.current = true;
          } finally {
            suppressLadderCrosshairEmitRef.current = false;
          }
        }
      } catch {
        // ignore transient chart errors
      }
    });

    return () => {
      unsub();
      clearLadderHoverOverlay();
    };
  }, [equityInstrumentKey, showStudies]);

  // Live Dark <-> Warm Paper theme updates via applyOptions (zero chart remount!)
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: palette.canvasBg },
        textColor: palette.axisText,
        panes: {
          separatorColor: palette.paneSeparator,
          separatorHoverColor: palette.paneSeparatorHover,
        },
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
    if (showStudies) {
      try {
        chart.priceScale('right', 1).applyOptions({ borderColor: palette.scaleBorder });
        chart.priceScale('right', 2).applyOptions({ borderColor: palette.scaleBorder });
      } catch {
        // ignore if panes unavailable
      }
    }
    candleSeriesRef.current?.applyOptions({
      upColor: palette.upCandle,
      downColor: palette.downCandle,
      borderUpColor: palette.upCandle,
      borderDownColor: palette.downCandle,
      wickUpColor: palette.upCandle,
      wickDownColor: palette.downCandle,
      priceLineColor: palette.priceLine,
    });
    ema9SeriesRef.current?.applyOptions({ color: palette.ema9 });
    ema20SeriesRef.current?.applyOptions({ color: palette.ema20 });
    sma50SeriesRef.current?.applyOptions({ color: palette.sma50 });
    vwapSeriesRef.current?.applyOptions({ color: palette.vwap });
    rsiSeriesRef.current?.applyOptions({ color: palette.rsiLine });
    rsiUpperLineRef.current?.applyOptions({ color: palette.rsiUpper });
    rsiLowerLineRef.current?.applyOptions({ color: palette.rsiLower });
    macdLineSeriesRef.current?.applyOptions({ color: palette.macdLine });
    macdSignalSeriesRef.current?.applyOptions({ color: palette.macdSignal });
    const volumeSeries = volumeSeriesRef.current;
    const curBars = barsRef.current;
    const macdHistSeries = macdHistSeriesRef.current;
    const curMacdPoints = macdPointsRef.current;
    if ((volumeSeries && curBars.length > 0) || (showStudies && macdHistSeries && curMacdPoints.length > 0)) {
      suppressRangeInteractionRef.current = true;
      try {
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
          volumeSeries.setData(volData);
        }
        if (showStudies && macdHistSeries && curMacdPoints.length > 0) {
          const histData: HistogramData<UTCTimestamp>[] = [];
          for (const p of curMacdPoints) {
            if (Number.isFinite(p.histogram)) {
              histData.push({
                time: p.timeSec as UTCTimestamp,
                value: p.histogram,
                color: p.histogram >= 0 ? palette.macdHistUp : palette.macdHistDown,
              });
            }
          }
          macdHistSeries.setData(histData);
        }
      } finally {
        suppressRangeInteractionRef.current = false;
      }
    }
    watermarkRef.current?.applyOptions({
      lines: [
        {
          text: symbolRef.current,
          color: palette.watermark,
          fontSize: isMaximizedRef.current ? 44 : 26,
          fontStyle: 'bold',
          fontFamily: "'Geist', 'Inter', system-ui, sans-serif",
        },
      ],
    });
  }, [isPaper, showStudies]);

  // Update centered watermark symbol / size without rebuilding the chart
  useEffect(() => {
    try {
      chartRef.current?.priceScale('right', 0).applyOptions({ autoScale: true });
    } catch {
      // ignore if chart not mounted
    }
    const palette = getOpenMarketChartPalette(isPaperRef.current);
    watermarkRef.current?.applyOptions({
      lines: [
        {
          text: symbol,
          color: palette.watermark,
          fontSize: isMaximized ? 44 : 26,
          fontStyle: 'bold',
          fontFamily: "'Geist', 'Inter', system-ui, sans-serif",
        },
      ],
    });
  }, [symbol, isMaximized, showStudies]);

  // Keep timeScale visibility aligned with timeframeId & interval
  useEffect(() => {
    const higherTf = isHigherTimeframe(timeframeId, interval);
    try {
      chartRef.current?.priceScale('right', 0).applyOptions({ autoScale: true });
    } catch {
      // ignore if chart not mounted
    }
    chartRef.current?.applyOptions(
      getEasternChartTimeOptions({
        isInterday: higherTf,
        secondsVisible: interval === '15second' || interval === '30second',
      }),
    );
  }, [timeframeId, interval, showStudies]);

  // Hydrate candles, volume, RSI 14, and MACD (12, 26, 9) when bars or study visibility change
  useEffect(() => {
    const chart = chartRef.current;
    const candleSeries = candleSeriesRef.current;
    const volumeSeries = volumeSeriesRef.current;
    if (!chart || !candleSeries || !volumeSeries) return;

    const rsiSeries = rsiSeriesRef.current;
    const macdHistSeries = macdHistSeriesRef.current;
    const macdLineSeries = macdLineSeriesRef.current;
    const macdSignalSeries = macdSignalSeriesRef.current;

    if (sanitizedBars.length === 0) {
      lastIncrementalBarsRef.current = null;
      suppressRangeInteractionRef.current = true;
      try {
        candleSeries.setData([]);
        volumeSeries.setData([]);
        rsiSeries?.setData([]);
        macdHistSeries?.setData([]);
        macdLineSeries?.setData([]);
        macdSignalSeries?.setData([]);
      } finally {
        suppressRangeInteractionRef.current = false;
      }
      lastBarRef.current = null;
      barsRef.current = [];
      macdPointsRef.current = [];
      latestRsiRef.current = null;
      latestMacdRef.current = null;
      rsiTailStateRef.current = null;
      macdTailStateRef.current = null;
      barsCountRef.current = 0;
      fittedContextKeyRef.current = '';
      userHasInteractedRef.current = false;
      if (ohlcvRef.current) ohlcvRef.current.textContent = '';
      if (rsiValueRef.current) rsiValueRef.current.textContent = '—';
      if (macdValueRef.current) macdValueRef.current.textContent = '—';
      return;
    }

    const palette = getOpenMarketChartPalette(isPaperRef.current);
    const renderNowMs = Date.now();
    const stepSecOverride = undefined;
    const allowLiveMutation = canMutateLiveCandle(symbol, interval, bounds, renderNowMs);

    const contextKey = `${symbol}:${timeframeId}:${interval}:${bounds}:${showStudies ? '1' : '0'}`;
    const isSameContext = fittedContextKeyRef.current === contextKey;
    const prevBars = isSameContext ? barsRef.current : [];
    const prevBarsLen = prevBars.length;
    const newBarsLen = sanitizedBars.length;

    const canIncrementalTail =
      isSameContext &&
      prevBarsLen >= 2 &&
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
          isTickInCandleBucket(b.timeSec, interval, renderNowMs, stepSecOverride) &&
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
      let maSteppedCleanly = !showMovingAveragesRef.current;
      let nextRsiState = rsiTailStateRef.current;
      let nextLatestRsi = latestRsiRef.current;
      let nextMacdState = macdTailStateRef.current;
      let nextLatestMacd = latestMacdRef.current;
      let nextMacdPointsFull: MacdPoint[] | null = null;
      const appendedMacdPoints: Array<{ replaceLast: boolean; pt: MacdPoint }> = [];
      let nextEma9State = ema9TailStateRef.current;
      let nextEma20State = ema20TailStateRef.current;
      let nextSma50State = sma50TailStateRef.current;
      let nextVwapState = vwapTailStateRef.current;
      const getNextBarAt = (idx: number): CandleBar =>
        idx < startIdx ? prevBars[idx]! : tailBars[idx - startIdx]!;
      const buildTempWorkingBars = (): CandleBar[] => [
        ...prevBars.slice(0, startIdx),
        ...tailBars,
      ];

      suppressRangeInteractionRef.current = true;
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
          volumeSeries.update({
            time: t,
            value: bar.volume,
            color: bar.close >= bar.open ? palette.upVolume : palette.downVolume,
          });
        }

        if (showStudies && rsiSeries && macdHistSeries && macdLineSeries && macdSignalSeries) {
          if (nextRsiState) {
            for (let k = 0; k < tailBars.length; k++) {
              const bar = tailBars[k]!;
              const stepped = stepRsiTail(nextRsiState, bar.close);
              if (Number.isFinite(stepped.value)) {
                rsiSeries.update({ time: bar.timeSec as UTCTimestamp, value: stepped.value });
                nextLatestRsi = stepped.value;
              }
              if (k < tailBars.length - 1) {
                nextRsiState = stepped.nextState;
              }
            }
          } else if (newBarsLen > 14) {
            const rsiRes = computeRsiWithTailState(buildTempWorkingBars(), 14);
            nextRsiState = rsiRes.penultimateState;
            const rsiData: LineData<UTCTimestamp>[] = [];
            for (const p of rsiRes.points) {
              if (Number.isFinite(p.value)) {
                rsiData.push({ time: p.timeSec as UTCTimestamp, value: p.value });
              }
            }
            rsiSeries.setData(rsiData);
            nextLatestRsi = rsiData.length > 0 ? rsiData[rsiData.length - 1]!.value : null;
          }

          if (nextMacdState) {
            for (let k = 0; k < tailBars.length; k++) {
              const bar = tailBars[k]!;
              const stepped = stepMacdTail(nextMacdState, bar);
              const pt = stepped.point;
              if (
                Number.isFinite(pt.macd) &&
                Number.isFinite(pt.signal) &&
                Number.isFinite(pt.histogram)
              ) {
                const t = pt.timeSec as UTCTimestamp;
                macdHistSeries.update({
                  time: t,
                  value: pt.histogram,
                  color: pt.histogram >= 0 ? palette.macdHistUp : palette.macdHistDown,
                });
                macdLineSeries.update({ time: t, value: pt.macd });
                macdSignalSeries.update({ time: t, value: pt.signal });
                appendedMacdPoints.push({
                  replaceLast: k === 0 && macdPointsRef.current.length > 0,
                  pt,
                });
                nextLatestMacd = { macd: pt.macd, signal: pt.signal, histogram: pt.histogram };
              }
              if (k < tailBars.length - 1) {
                nextMacdState = stepped.nextState;
              }
            }
          } else if (newBarsLen >= 34) {
            const macdRes = computeMacdWithTailState(buildTempWorkingBars(), 12, 26, 9);
            nextMacdState = macdRes.penultimateState;
            nextMacdPointsFull = macdRes.points;
            const macdLineData: LineData<UTCTimestamp>[] = [];
            const macdSignalData: LineData<UTCTimestamp>[] = [];
            const macdHistData: HistogramData<UTCTimestamp>[] = [];
            let lastMacdPoint: { macd: number; signal: number; histogram: number } | null = null;
            for (const p of macdRes.points) {
              const t = p.timeSec as UTCTimestamp;
              if (Number.isFinite(p.macd)) macdLineData.push({ time: t, value: p.macd });
              if (Number.isFinite(p.signal)) macdSignalData.push({ time: t, value: p.signal });
              if (Number.isFinite(p.histogram)) {
                macdHistData.push({
                  time: t,
                  value: p.histogram,
                  color: p.histogram >= 0 ? palette.macdHistUp : palette.macdHistDown,
                });
              }
              if (Number.isFinite(p.macd) && Number.isFinite(p.signal) && Number.isFinite(p.histogram)) {
                lastMacdPoint = { macd: p.macd, signal: p.signal, histogram: p.histogram };
              }
            }
            macdHistSeries.setData(macdHistData);
            macdLineSeries.setData(macdLineData);
            macdSignalSeries.setData(macdSignalData);
            nextLatestMacd = lastMacdPoint;
          }
        }

        const maKey = `${timeframeId}:${interval}`;
        const higherTf = isHigherTimeframe(timeframeId, interval);
        if (
          showMovingAveragesRef.current &&
          maHydratedKeyRef.current === maKey &&
          ema9SeriesRef.current &&
          nextEma9State &&
          ema20SeriesRef.current &&
          nextEma20State &&
          sma50SeriesRef.current &&
          (higherTf || (vwapSeriesRef.current && nextVwapState))
        ) {
          for (let k = 0; k < tailBars.length; k++) {
            const bar = tailBars[k]!;
            const barIdx = startIdx + k;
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
            if (barIdx >= 49) {
              let prevSum = 0;
              for (let j = barIdx - 49; j < barIdx; j++) {
                prevSum += getNextBarAt(j).close;
              }
              const s50State: SmaTailState = { period: 50, prevWindowSum: prevSum };
              const s50Val = stepSmaTail(s50State, bar.close);
              if (s50Val !== null && Number.isFinite(s50Val)) {
                sma50SeriesRef.current.update({ time: t, value: s50Val });
                if (barIdx === 49) {
                  sma50SeriesRef.current.applyOptions({ visible: true });
                }
              }
              if (k === tailBars.length - 1) {
                nextSma50State = s50State;
              }
            }
            if (!higherTf && vwapSeriesRef.current && nextVwapState) {
              const sv = stepVwapTail(nextVwapState, bar);
              if (Number.isFinite(sv.value)) {
                vwapSeriesRef.current.update({ time: t, value: sv.value });
              }
              if (k < tailBars.length - 1) {
                nextVwapState = sv.nextState;
              }
            }
          }
          maSteppedCleanly = true;
        }

        if (preservedTailRange) {
          try {
            chart.timeScale().setVisibleLogicalRange(preservedTailRange);
          } catch {
            // ignore transient layout errors
          }
        }
        tailSucceeded = true;
      } catch {
        tailSucceeded = false;
      } finally {
        suppressRangeInteractionRef.current = false;
      }

      if (tailSucceeded) {
        prevBars[prevBarsLen - 1] = tailBars[0]!;
        for (let k = 1; k < tailBars.length; k++) {
          prevBars.push(tailBars[k]!);
        }
        barsRef.current = prevBars;
        barsCountRef.current = prevBars.length;
        const latest = tailBars[tailBars.length - 1]!;
        lastBarRef.current = latest;
        rsiTailStateRef.current = nextRsiState;
        latestRsiRef.current = nextLatestRsi;
        macdTailStateRef.current = nextMacdState;
        latestMacdRef.current = nextLatestMacd;
        if (nextMacdPointsFull !== null) {
          macdPointsRef.current = nextMacdPointsFull;
        } else {
          for (const item of appendedMacdPoints) {
            if (item.replaceLast && macdPointsRef.current.length > 0) {
              macdPointsRef.current[macdPointsRef.current.length - 1] = item.pt;
            } else {
              macdPointsRef.current.push(item.pt);
            }
          }
        }
        ema9TailStateRef.current = nextEma9State;
        ema20TailStateRef.current = nextEma20State;
        sma50TailStateRef.current = nextSma50State;
        vwapTailStateRef.current = nextVwapState;
        lastIncrementalBarsRef.current = maSteppedCleanly ? sanitizedBars : null;
        if (showStudies && !isCrosshairActiveRef.current) {
          if (rsiValueRef.current) {
            rsiValueRef.current.textContent = formatRsiValue(nextLatestRsi);
          }
          if (macdValueRef.current) {
            macdValueRef.current.textContent = nextLatestMacd
              ? formatMacdValues(nextLatestMacd.macd, nextLatestMacd.signal, nextLatestMacd.histogram)
              : '—';
          }
        }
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
    const volumeData: HistogramData<UTCTimestamp>[] = new Array(sanitizedBars.length);
    const workingBars: CandleBar[] = new Array(sanitizedBars.length);

    for (let i = 0; i < sanitizedBars.length; i++) {
      const b = sanitizedBars[i]!;
      const t = b.timeSec as UTCTimestamp;
      const isLast = i === sanitizedBars.length - 1;
      const livePx =
        isLast &&
        allowLiveMutation &&
        isTickInCandleBucket(b.timeSec, interval, renderNowMs, stepSecOverride) &&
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
      volumeData[i] = {
        time: t,
        value: b.volume,
        color: close >= b.open ? palette.upVolume : palette.downVolume,
      };
      workingBars[i] = {
        timeSec: b.timeSec,
        open: b.open,
        high,
        low,
        close,
        volume: b.volume,
      };
    }

    const prevFirstBarTimeSec = prevBarsLen > 0 ? prevBars[0]!.timeSec : null;
    const curRangeBeforeSetData =
      isSameContext && prevBarsLen > 0 ? chart.timeScale().getVisibleLogicalRange() : null;
    const preservedRange = isSameContext
      ? computePreservedLogicalRangeAfterSetData({
          prevBarsLen,
          prevFirstBarTimeSec,
          newBars: workingBars,
          curRange: curRangeBeforeSetData,
        })
      : null;

    suppressRangeInteractionRef.current = true;
    try {
      candleSeries.setData(candleData);
      volumeSeries.setData(volumeData);
    } finally {
      suppressRangeInteractionRef.current = false;
    }

    const latest = workingBars[workingBars.length - 1]!;
    lastBarRef.current = latest;
    barsRef.current = workingBars;
    barsCountRef.current = workingBars.length;

    if (!isCrosshairActiveRef.current && ohlcvRef.current) {
      ohlcvRef.current.textContent = formatOhlcvLine(
        latest.open,
        latest.high,
        latest.low,
        latest.close,
        latest.volume,
      );
    }

    // Hydrate Pane 1 (RSI 14) & Pane 2 (MACD 12, 26, 9) when studies are enabled
    if (showStudies && rsiSeries && macdHistSeries && macdLineSeries && macdSignalSeries) {
      const rsiRes = computeRsiWithTailState(workingBars, 14);
      rsiTailStateRef.current = rsiRes.penultimateState;
      const rsiPoints = rsiRes.points;
      const rsiData: LineData<UTCTimestamp>[] = [];
      for (const p of rsiPoints) {
        if (Number.isFinite(p.value)) {
          rsiData.push({ time: p.timeSec as UTCTimestamp, value: p.value });
        }
      }
      suppressRangeInteractionRef.current = true;
      try {
        rsiSeries.setData(rsiData);
      } finally {
        suppressRangeInteractionRef.current = false;
      }
      const lastRsi = rsiData.length > 0 ? rsiData[rsiData.length - 1]!.value : null;
      latestRsiRef.current = lastRsi;
      if (!isCrosshairActiveRef.current && rsiValueRef.current) {
        rsiValueRef.current.textContent = formatRsiValue(lastRsi);
      }

      const macdRes = computeMacdWithTailState(workingBars, 12, 26, 9);
      macdTailStateRef.current = macdRes.penultimateState;
      const macdPoints = macdRes.points;
      macdPointsRef.current = macdPoints;
      const macdLineData: LineData<UTCTimestamp>[] = [];
      const macdSignalData: LineData<UTCTimestamp>[] = [];
      const macdHistData: HistogramData<UTCTimestamp>[] = [];
      let lastMacdPoint: { macd: number; signal: number; histogram: number } | null = null;

      for (const p of macdPoints) {
        const t = p.timeSec as UTCTimestamp;
        if (Number.isFinite(p.macd)) {
          macdLineData.push({ time: t, value: p.macd });
        }
        if (Number.isFinite(p.signal)) {
          macdSignalData.push({ time: t, value: p.signal });
        }
        if (Number.isFinite(p.histogram)) {
          macdHistData.push({
            time: t,
            value: p.histogram,
            color: p.histogram >= 0 ? palette.macdHistUp : palette.macdHistDown,
          });
        }
        if (Number.isFinite(p.macd) && Number.isFinite(p.signal) && Number.isFinite(p.histogram)) {
          lastMacdPoint = { macd: p.macd, signal: p.signal, histogram: p.histogram };
        }
      }

      suppressRangeInteractionRef.current = true;
      try {
        macdHistSeries.setData(macdHistData);
        macdLineSeries.setData(macdLineData);
        macdSignalSeries.setData(macdSignalData);
      } finally {
        suppressRangeInteractionRef.current = false;
      }
      latestMacdRef.current = lastMacdPoint;
      if (!isCrosshairActiveRef.current && macdValueRef.current) {
        macdValueRef.current.textContent = lastMacdPoint
          ? formatMacdValues(lastMacdPoint.macd, lastMacdPoint.signal, lastMacdPoint.histogram)
          : '—';
      }
      syncStudyOverlayPositionsRef.current?.();
    } else {
      macdPointsRef.current = [];
      latestRsiRef.current = null;
      latestMacdRef.current = null;
      rsiTailStateRef.current = null;
      macdTailStateRef.current = null;
    }

    // Fit visible range on first hydration for a given context; on same-context refreshes/backfills,
    // preserve the user's logical viewport (pinned to live OR scrolled-back history).
    if (!isSameContext) {
      fittedContextKeyRef.current = contextKey;
      userHasInteractedRef.current = false;
      try {
        chart.priceScale('right', 0).applyOptions({ autoScale: true });
      } catch {
        // ignore if chart disposed
      }
      const count = workingBars.length;
      const maxInitial = isMaximizedRef.current ? 220 : DEFAULT_MAX_VISIBLE_BARS;
      const fromIdx = count <= maxInitial ? -1 : count - maxInitial;
      suppressRangeInteractionRef.current = true;
      try {
        chart.timeScale().setVisibleLogicalRange({
          from: fromIdx,
          to: count - 1 + RIGHT_OFFSET_BARS,
        });
      } catch {
        // ignore transient layout errors when container has zero width
      } finally {
        suppressRangeInteractionRef.current = false;
      }
    } else if (preservedRange) {
      suppressRangeInteractionRef.current = true;
      try {
        chart.timeScale().setVisibleLogicalRange(preservedRange);
      } catch {
        // ignore transient layout errors
      } finally {
        suppressRangeInteractionRef.current = false;
      }
    }
  }, [sanitizedBars, symbol, timeframeId, interval, bounds, showStudies]);

  // Lazily create & apply Moving Averages (EMA 9, EMA 20, SMA 50) + intraday VWAP
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;

    if (!showMovingAverages || sanitizedBars.length === 0) {
      ema9TailStateRef.current = null;
      ema20TailStateRef.current = null;
      sma50TailStateRef.current = null;
      vwapTailStateRef.current = null;
      maHydratedKeyRef.current = '';
      suppressRangeInteractionRef.current = true;
      try {
        if (ema9SeriesRef.current) {
          ema9SeriesRef.current.applyOptions({ visible: false });
          ema9SeriesRef.current.setData([]);
        }
        if (ema20SeriesRef.current) {
          ema20SeriesRef.current.applyOptions({ visible: false });
          ema20SeriesRef.current.setData([]);
        }
        if (sma50SeriesRef.current) {
          sma50SeriesRef.current.applyOptions({ visible: false });
          sma50SeriesRef.current.setData([]);
        }
        if (vwapSeriesRef.current) {
          vwapSeriesRef.current.applyOptions({ visible: false });
          vwapSeriesRef.current.setData([]);
        }
      } finally {
        suppressRangeInteractionRef.current = false;
      }
      return;
    }

    const maKey = `${timeframeId}:${interval}`;
    if (
      lastIncrementalBarsRef.current === sanitizedBars &&
      maHydratedKeyRef.current === maKey &&
      ema9SeriesRef.current !== null &&
      ema20SeriesRef.current !== null &&
      ema9TailStateRef.current !== null &&
      ema20TailStateRef.current !== null &&
      (isHigherTimeframe(timeframeId, interval) || vwapTailStateRef.current !== null) &&
      (barsRef.current.length < 50 || sma50TailStateRef.current !== null)
    ) {
      return;
    }

    const palette = getOpenMarketChartPalette(isPaperRef.current);
    if (!ema9SeriesRef.current) {
      ema9SeriesRef.current = chart.addSeries(
        LineSeries,
        {
          color: palette.ema9,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
        },
        0,
      );
    }
    if (!ema20SeriesRef.current) {
      ema20SeriesRef.current = chart.addSeries(
        LineSeries,
        {
          color: palette.ema20,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
        },
        0,
      );
    }
    if (!sma50SeriesRef.current) {
      sma50SeriesRef.current = chart.addSeries(
        LineSeries,
        {
          color: palette.sma50,
          lineWidth: 1,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
        },
        0,
      );
    }
    if (!vwapSeriesRef.current) {
      vwapSeriesRef.current = chart.addSeries(
        LineSeries,
        {
          color: palette.vwap,
          lineWidth: 1,
          lineStyle: LineStyle.Dashed,
          priceLineVisible: false,
          lastValueVisible: false,
          crosshairMarkerVisible: false,
          autoscaleInfoProvider: EXCLUDE_FROM_PRICE_AUTOSCALE,
        },
        0,
      );
    }

    const ema9Series = ema9SeriesRef.current;
    const ema20Series = ema20SeriesRef.current;
    const sma50Series = sma50SeriesRef.current;
    const vwapSeries = vwapSeriesRef.current;
    const sourceBars = barsRef.current.length > 0 ? barsRef.current : sanitizedBars;

    const e9Res = computeEmaWithTailState(sourceBars, 9);
    const e20Res = computeEmaWithTailState(sourceBars, 20);
    const s50Res = computeSmaWithTailState(sourceBars, 50);
    ema9TailStateRef.current = e9Res.penultimateState;
    ema20TailStateRef.current = e20Res.penultimateState;
    sma50TailStateRef.current = s50Res.penultimateState;

    const e9: LineData<UTCTimestamp>[] = e9Res.points
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.value }));

    const e20: LineData<UTCTimestamp>[] = e20Res.points
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.value }));

    const s50: LineData<UTCTimestamp>[] = s50Res.points
      .filter((p) => Number.isFinite(p.value))
      .map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.value }));

    suppressRangeInteractionRef.current = true;
    try {
      ema9Series.setData(e9);
      ema20Series.setData(e20);
      sma50Series.setData(s50);
      ema9Series.applyOptions({ visible: e9.length > 0 });
      ema20Series.applyOptions({ visible: e20.length > 0 });
      sma50Series.applyOptions({ visible: s50.length > 0 });

      if (!isHigherTimeframe(timeframeId, interval)) {
        const vwapRes = computeIntradayVwapWithTailState(sourceBars, interval);
        vwapTailStateRef.current = vwapRes.penultimateState;
        const vwapData: LineData<UTCTimestamp>[] = vwapRes.points
          .filter((p) => Number.isFinite(p.value))
          .map((p) => ({ time: p.timeSec as UTCTimestamp, value: p.value }));
        vwapSeries.setData(vwapData);
        vwapSeries.applyOptions({ visible: vwapData.length > 0 });
      } else {
        vwapTailStateRef.current = null;
        vwapSeries.setData([]);
        vwapSeries.applyOptions({ visible: false });
      }
      maHydratedKeyRef.current = maKey;
    } finally {
      suppressRangeInteractionRef.current = false;
    }
  }, [showMovingAverages, sanitizedBars, timeframeId, interval, showStudies]);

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

  // Realtime quote ticks: update active intraday or developing RTH D/Wk/Mo bar cleanly without touching closed candles
  useEffect(() => {
    if (!liveSpotSubCents || liveSpotSubCents <= 0) return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      missedHiddenTickRef.current = true;
      return;
    }
    missedHiddenTickRef.current = false;
    const nowMs = Date.now();
    if (
      !canMutateLiveCandle(
        symbolRef.current,
        intervalRef.current,
        boundsRef.current,
        nowMs,
      )
    ) {
      return;
    }

    const candleSeries = candleSeriesRef.current;
    const lastBarCur = lastBarRef.current;
    if (!candleSeries || !lastBarCur) return;

    const spot = liveSpotSubCents / SUBCENTS_PER_DOLLAR;
    if (!Number.isFinite(spot) || spot <= 0) return;

    const curTf = timeframeIdRef.current;
    const curInterval = intervalRef.current;
    const stepSecOverride = undefined;
    const inBucket = isTickInCandleBucket(lastBarCur.timeSec, curInterval, nowMs, stepSecOverride);
    let updated: CandleBar;
    let isRollover = false;
    let prevUp = lastBarCur.close >= lastBarCur.open;

    if (inBucket) {
      updated = {
        ...lastBarCur,
        high: Math.max(lastBarCur.high, spot),
        low: Math.min(lastBarCur.low, spot),
        close: spot,
      };
      lastBarRef.current = updated;
      if (barsRef.current.length > 0) {
        barsRef.current[barsRef.current.length - 1] = updated;
      }
    } else {
      const bucketSec = getLiveRolloverBucketSec(
        lastBarCur.timeSec,
        curInterval,
        nowMs,
        stepSecOverride,
      );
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
      barsCountRef.current = barsRef.current.length;
    }

    const nextUp = updated.close >= updated.open;
    const livePalette = getOpenMarketChartPalette(isPaperRef.current);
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

    suppressRangeInteractionRef.current = true;
    try {
      candleSeries.update({
        time: updated.timeSec as UTCTimestamp,
        open: updated.open,
        high: updated.high,
        low: updated.low,
        close: updated.close,
      });
      if (isRollover && rolloverPinned && rolloverRangeBefore && chartRef.current) {
        try {
          chartRef.current.timeScale().setVisibleLogicalRange({
            from: rolloverRangeBefore.from + 1,
            to: rolloverRangeBefore.to + 1,
          });
        } catch {
          // ignore transient range errors
        }
      }
      if (isRollover || prevUp !== nextUp) {
        volumeSeriesRef.current?.update({
          time: updated.timeSec as UTCTimestamp,
          value: updated.volume,
          color: nextUp ? livePalette.upVolume : livePalette.downVolume,
        });
      }

      // Keep overlay indicators & lower studies synced in O(1) from penultimate-bar state
      const curBars = barsRef.current;
      if (curBars.length > 0) {
        const t = updated.timeSec as UTCTimestamp;
        if (showMovingAveragesRef.current) {
          if (ema9SeriesRef.current) {
            if (isRollover && ema9TailStateRef.current) {
              ema9TailStateRef.current = stepEmaTail(ema9TailStateRef.current, lastBarCur.close).nextState;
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
              ema20TailStateRef.current = stepEmaTail(ema20TailStateRef.current, lastBarCur.close).nextState;
            } else if (!ema20TailStateRef.current) {
              ema20TailStateRef.current = computeEmaWithTailState(curBars, 20).penultimateState;
            }
            const e20Val = stepEmaTail(ema20TailStateRef.current, updated.close).value;
            if (Number.isFinite(e20Val)) {
              ema20SeriesRef.current.update({ time: t, value: e20Val });
            }
          }
          if (sma50SeriesRef.current && curBars.length >= 50) {
            if (isRollover || !sma50TailStateRef.current || sma50TailStateRef.current.prevWindowSum === null) {
              let prevSum = 0;
              for (let i = curBars.length - 50; i < curBars.length - 1; i++) {
                prevSum += curBars[i]!.close;
              }
              sma50TailStateRef.current = { period: 50, prevWindowSum: prevSum };
            }
            const s50Val = stepSmaTail(sma50TailStateRef.current, updated.close);
            if (s50Val !== null && Number.isFinite(s50Val)) {
              sma50SeriesRef.current.update({ time: t, value: s50Val });
              if (curBars.length === 50) {
                sma50SeriesRef.current.applyOptions({ visible: true });
              }
            }
          }
          if (vwapSeriesRef.current && !isHigherTimeframe(curTf, curInterval)) {
            if (isRollover && vwapTailStateRef.current) {
              vwapTailStateRef.current = stepVwapTail(vwapTailStateRef.current, lastBarCur).nextState;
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
        }
        if (showStudiesRef.current) {
          if (rsiSeriesRef.current && curBars.length > 14) {
            if (isRollover && rsiTailStateRef.current) {
              rsiTailStateRef.current = stepRsiTail(rsiTailStateRef.current, lastBarCur.close).nextState;
            } else if (!rsiTailStateRef.current) {
              rsiTailStateRef.current = computeRsiWithTailState(curBars, 14).penultimateState;
            }
            if (rsiTailStateRef.current) {
              const rsiVal = stepRsiTail(rsiTailStateRef.current, updated.close).value;
              if (Number.isFinite(rsiVal)) {
                rsiSeriesRef.current.update({ time: t, value: rsiVal });
                latestRsiRef.current = rsiVal;
                if (!isCrosshairActiveRef.current && rsiValueRef.current) {
                  rsiValueRef.current.textContent = formatRsiValue(rsiVal);
                }
              }
            }
          }
          if (
            macdHistSeriesRef.current &&
            macdLineSeriesRef.current &&
            macdSignalSeriesRef.current &&
            curBars.length >= 34
          ) {
            let tail: MacdPoint | undefined;
            let recomputedMacd = false;
            if (isRollover && macdTailStateRef.current) {
              macdTailStateRef.current = stepMacdTail(macdTailStateRef.current, lastBarCur).nextState;
              tail = stepMacdTail(macdTailStateRef.current, updated).point;
            } else if (macdTailStateRef.current) {
              tail = stepMacdTail(macdTailStateRef.current, updated).point;
            } else {
              const macdRes = computeMacdWithTailState(curBars, 12, 26, 9);
              macdTailStateRef.current = macdRes.penultimateState;
              macdPointsRef.current = macdRes.points;
              tail = macdRes.points[macdRes.points.length - 1];
              recomputedMacd = true;
            }
            if (
              tail &&
              Number.isFinite(tail.macd) &&
              Number.isFinite(tail.signal) &&
              Number.isFinite(tail.histogram)
            ) {
              if (!recomputedMacd) {
                if (isRollover) {
                  macdPointsRef.current = [...macdPointsRef.current, tail];
                } else if (macdPointsRef.current.length > 0) {
                  macdPointsRef.current[macdPointsRef.current.length - 1] = tail;
                }
              }
              macdHistSeriesRef.current.update({
                time: t,
                value: tail.histogram,
                color: tail.histogram >= 0 ? livePalette.macdHistUp : livePalette.macdHistDown,
              });
              macdLineSeriesRef.current.update({ time: t, value: tail.macd });
              macdSignalSeriesRef.current.update({ time: t, value: tail.signal });
              latestMacdRef.current = {
                macd: tail.macd,
                signal: tail.signal,
                histogram: tail.histogram,
              };
              if (!isCrosshairActiveRef.current && macdValueRef.current) {
                macdValueRef.current.textContent = formatMacdValues(
                  tail.macd,
                  tail.signal,
                  tail.histogram,
                );
              }
            }
          }
        }
      }
    } catch {
      // ignore out-of-order update race during rapid symbol/timeframe transitions
    } finally {
      suppressRangeInteractionRef.current = false;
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

  const commitSymbolEdit = () => {
    const cleaned = sanitizeTickerSymbol(symbolDraft);
    setEditingSymbol(false);
    if (cleaned && cleaned !== symbol.toUpperCase() && onChangeSymbol) {
      onChangeSymbol(cleaned);
    } else {
      setSymbolDraft(symbol);
    }
  };

  const isIntraday = !isHigherTimeframe(timeframeId, interval);
  const liveBarActive = canMutateLiveCandle(symbol, interval, bounds, Date.now());
  const showExtSpotBadge =
    !liveBarActive &&
    displaySpot !== null &&
    lastBar !== null &&
    Number.isFinite(lastBar.close) &&
    Math.abs(displaySpot - lastBar.close) >= 0.01;
  const linkMeta = LINK_GROUP_STYLES[linkGroup] ?? LINK_GROUP_STYLES[0]!;

  return (
    <div
      data-testid={testId ?? `tos-chart-tile-${timeframeId}`}
      className={`@container relative h-full w-full min-h-0 min-w-0 flex flex-col rounded-[4px] border overflow-hidden [contain:style] transition-colors ${
        isPaper
          ? isFocused
            ? 'border-[#1E8A7E]/55 bg-[#F6F3EB]'
            : 'border-[#181A1E]/[0.10] hover:border-[#181A1E]/[0.18] bg-[#F6F3EB]'
          : isFocused
            ? 'border-[#26A69A]/45 bg-[#141517]'
            : 'border-white/[0.075] hover:border-white/[0.14] bg-[#141517]'
      }`}
    >
      {/* Exact 28px OpenMarket Editorial Chart Header Bar (aligned with Active Trader header) */}
      <div
        className={`shrink-0 h-[28px] px-2 border-b flex items-center justify-between gap-1.5 select-none ${
          isPaper
            ? 'border-[#181A1E]/[0.10] bg-[#EFECE4]'
            : 'border-white/[0.075] bg-[#181A1E]'
        }`}
      >
        {/* Left: Link Group Badge + Symbol + Live Price / %Chg + Bid/Ask */}
        <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-hidden">
          {onCycleLinkGroup && (
            <button
              type="button"
              onClick={onCycleLinkGroup}
              title={linkMeta.title}
              aria-label={linkMeta.title}
              className={`h-[18px] w-[18px] shrink-0 rounded-[3px] border font-mono-num text-2xs font-bold inline-flex items-center justify-center leading-none transition-colors ${linkMeta.cls}`}
            >
              {linkMeta.label}
            </button>
          )}
          {editingSymbol && onChangeSymbol ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                commitSymbolEdit();
              }}
              className="inline-flex items-center gap-1 shrink-0"
            >
              <TickerLogo symbol={symbol} size={14} />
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
                aria-label="Edit linked chart symbol"
                className={`w-[58px] h-[20px] px-1.5 rounded-[3px] border font-mono-num text-data font-bold uppercase focus:outline-none ${
                  isPaper
                    ? 'bg-[#F6F3EB] border-[#181A1E]/30 text-[#181A1E] focus:border-[#181A1E]'
                    : 'bg-[#141517] border-white/25 text-[#E8EAEE] focus:border-[#E8EAEE]'
                }`}
              />
            </form>
          ) : onChangeSymbol ? (
            <button
              type="button"
              onClick={() => setEditingSymbol(true)}
              title="Click to change linked symbol"
              className={`h-[20px] px-1 rounded-[3px] font-mono-num text-data font-bold tracking-tight whitespace-nowrap transition-colors shrink-0 inline-flex items-center gap-1.5 ${
                isPaper
                  ? 'text-[#181A1E] hover:bg-[#181A1E]/[0.07]'
                  : 'text-[#E8EAEE] hover:bg-white/[0.08]'
              }`}
            >
              <TickerLogo symbol={symbol} size={14} />
              <span>{symbol}</span>
            </button>
          ) : (
            <span
              className={`h-[20px] px-1 font-mono-num text-data font-bold tracking-tight whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 ${
                isPaper ? 'text-[#181A1E]' : 'text-[#E8EAEE]'
              }`}
            >
              <TickerLogo symbol={symbol} size={14} />
              <span>{symbol}</span>
            </span>
          )}

          {/* Live Price (OpenMarket Teal-Jade / Terracotta-Coral) */}
          {displaySpot !== null && (
            <span
              className={`font-mono-num text-data font-semibold shrink-0 whitespace-nowrap inline-flex items-center gap-1 ${
                resolvedChangePct === null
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
              <span>{displaySpot.toFixed(2)}</span>
              {showExtSpotBadge && (
                <span
                  title={`Extended/24H live quote (${displaySpot.toFixed(2)}) — ${timeframeLabel} candle shows last RTH close (${lastBar?.close.toFixed(2)})`}
                  className="px-1 py-px rounded-[3px] bg-[#D4A14B]/15 border border-[#D4A14B]/35 text-[#E6C27D] text-[9px] font-bold leading-none"
                >
                  EXT
                </span>
              )}
            </span>
          )}

          {/* % Change */}
          {resolvedChangePct !== null && (
            <span
              className={`px-1.5 h-[18px] inline-flex items-center rounded-[3px] font-mono-num text-compact font-semibold shrink-0 whitespace-nowrap leading-none ${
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
              {resolvedChangePct.toFixed(2)}%
            </span>
          )}

          {/* Clear Bid / Ask (container-queried so it never clips on narrow splits) */}
          {(bidDollars !== null || askDollars !== null) && (
            <span
              className={`hidden @[520px]:inline-flex font-mono-num text-compact shrink-0 whitespace-nowrap items-center gap-1.5 ml-0.5 ${
                isPaper ? 'text-[#646A75]' : 'text-[#7E8591]'
              }`}
            >
              {bidDollars !== null && (
                <span>
                  Bid{' '}
                  <span className={isPaper ? 'text-[#2E323A]' : 'text-[#C5CBD6]'}>
                    {bidDollars.toFixed(2)}
                  </span>
                </span>
              )}
              {askDollars !== null && (
                <span>
                  Ask{' '}
                  <span className={isPaper ? 'text-[#2E323A]' : 'text-[#C5CBD6]'}>
                    {askDollars.toFixed(2)}
                  </span>
                </span>
              )}
            </span>
          )}
        </div>

        {/* Right: Laid-out Inline Timeframe Pills (zero dropdown) + Maximize/Restore */}
        <div className="flex items-center gap-1 shrink-0 min-w-0">
          {onChangeTimeframe ? (
            <div
              role="group"
              aria-label="Chart timeframe"
              className={`inline-flex items-center gap-0.5 p-0.5 rounded-[4px] border overflow-x-auto no-scrollbar max-w-[232px] @[520px]:max-w-none ${
                isPaper
                  ? 'bg-[#E7E3D9] border-[#181A1E]/[0.10]'
                  : 'bg-[#141517] border-white/[0.08]'
              }`}
            >
              {ALL_TOS_TIMEFRAMES.map((tf) => {
                const active = tf === timeframeId;
                const spec = TIMEFRAME_SPEC_BY_ID[tf];
                return (
                  <button
                    key={tf}
                    type="button"
                    aria-pressed={active}
                    onClick={() => onChangeTimeframe(tf)}
                    title={`Switch chart to ${tf} (${spec.hotkey})`}
                    className={`h-[16px] px-1 rounded-[2px] font-mono-num text-[10px] font-semibold leading-none whitespace-nowrap shrink-0 transition-colors ${
                      active
                        ? isPaper
                          ? 'bg-[#181A1E] text-[#F6F3EB]'
                          : 'bg-[#E8EAEE] text-[#141517]'
                        : isPaper
                          ? 'text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.07]'
                          : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.08]'
                    }`}
                  >
                    {tf}
                  </button>
                );
              })}
            </div>
          ) : (
            <span
              className={`px-1.5 h-[20px] inline-flex items-center rounded-[3px] border font-mono-num text-compact font-bold leading-none whitespace-nowrap shrink-0 ${
                isPaper
                  ? 'bg-[#181A1E]/[0.06] text-[#2E323A] border-[#181A1E]/[0.10]'
                  : 'bg-white/[0.06] text-[#C5CBD6] border-white/[0.08]'
              }`}
            >
              {timeframeLabel}
            </span>
          )}

          {chartTradeContext && (
            <button
              type="button"
              data-testid={`${testId ?? `tos-chart-tile-${timeframeId}`}-order-pick-btn`}
              onClick={() => setPickMode((p) => !p)}
              title={`Click any price on ${symbol} chart to set Stop, Limit, or OCO (or Right-Click / Shift+Click anytime)`}
              aria-label={`Place stop or limit on ${symbol} chart`}
              className={`h-[20px] px-1.5 rounded-[3px] border font-mono-num text-compact font-semibold leading-none inline-flex items-center justify-center whitespace-nowrap shrink-0 transition-colors ${
                pickMode
                  ? isPaper
                    ? 'bg-[#A88132]/20 text-[#7A5B1A] border-[#A88132]/45'
                    : 'bg-[#C9A255]/22 text-[#E8CE96] border-[#C9A255]/45'
                  : isPaper
                    ? 'border-[#A88132]/30 bg-[#A88132]/[0.08] text-[#8C6820] hover:bg-[#A88132]/[0.16]'
                    : 'border-[#C9A255]/30 bg-[#C9A255]/[0.08] text-[#E6C27D] hover:bg-[#C9A255]/[0.16]'
              }`}
            >
              {pickMode ? 'Cancel' : '+ Order'}
            </button>
          )}

          <button
            type="button"
            onClick={() => onToggleMaximize(timeframeId)}
            title={isMaximized ? 'Restore grid' : `Expand / Maximize ${timeframeLabel} chart`}
            aria-label={
              isMaximized
                ? `Restore grid from ${timeframeLabel}`
                : `Expand ${timeframeLabel} chart`
            }
            className={`h-[20px] px-1.5 rounded-[3px] border font-mono-num text-compact font-semibold leading-none inline-flex items-center justify-center gap-1 whitespace-nowrap shrink-0 transition-colors ${
              isMaximized
                ? isPaper
                  ? 'bg-[#181A1E] text-[#F6F3EB] border-[#181A1E]'
                  : 'bg-[#E8EAEE] text-[#141517] border-[#E8EAEE]'
                : isPaper
                  ? 'border-[#181A1E]/[0.12] bg-[#181A1E]/[0.04] text-[#646A75] hover:text-[#181A1E] hover:bg-[#181A1E]/[0.09]'
                  : 'border-white/[0.08] bg-white/[0.04] text-[#9BA1AE] hover:text-[#E8EAEE] hover:bg-white/[0.1] hover:border-white/[0.15]'
            }`}
          >
            {isMaximized ? (
              <Minimize2 className="w-3 h-3 shrink-0" strokeWidth={1.6} aria-hidden="true" />
            ) : (
              <Maximize2 className="w-3 h-3 shrink-0" strokeWidth={1.6} aria-hidden="true" />
            )}
            <span className="hidden @[360px]:inline">{isMaximized ? 'Restore' : 'Expand'}</span>
          </button>
        </div>
      </div>

      {/* Exact 20px Imperative OHLCV Readout Strip (zero React re-renders, zero mid-value clipping) */}
      <div
        className={`shrink-0 h-[20px] px-2 border-b flex items-center justify-between gap-2 select-none overflow-hidden ${
          isPaper
            ? 'border-[#181A1E]/[0.07] bg-[#F6F3EB]'
            : 'border-white/[0.05] bg-[#141517]'
        }`}
      >
        <span
          ref={ohlcvRef}
          className={`flex-1 font-mono-num text-2xs whitespace-nowrap min-w-0 truncate ${
            isPaper ? 'text-[#646A75]' : 'text-[#7E8591]'
          }`}
        />

        {showMovingAverages && (
          <div className="hidden @[520px]:flex items-center gap-2 shrink-0 font-mono-num text-2xs leading-none whitespace-nowrap">
            <span className={isPaper ? 'text-[#A88132]/90' : 'text-[#C9A255]/85'}>EMA9</span>
            <span className={isPaper ? 'text-[#4B78A3]/90' : 'text-[#6A96BF]/85'}>EMA20</span>
            <span className={isPaper ? 'text-[#7A639E]/90' : 'text-[#957FB8]/85'}>SMA50</span>
            {isIntraday && (
              <span className={isPaper ? 'text-[#181A1E]/50' : 'text-[#E8EAEE]/45'}>VWAP</span>
            )}
          </div>
        )}
      </div>

      {/* Multi-Pane Chart Canvas Surface */}
      <div className={`relative flex-1 min-h-0 w-full overscroll-x-none [contain:layout_style_paint] ${pickMode ? 'cursor-crosshair' : ''}`}>
        <div ref={containerRef} className="absolute inset-0 overscroll-x-none touch-pan-y" />

        {chartTradeContext && (
          <ChartOrderOverlay
            chartRef={chartRef}
            chartReadyNonce={chartReadyNonce}
            getPriceSeries={getCandleSeries}
            containerRef={containerRef}
            barsLength={sanitizedBars.length}
            liveSpotSubCents={liveSpotSubCents}
            isPaper={isPaper}
            pickMode={pickMode}
            onPickModeChange={setPickMode}
            context={chartTradeContext}
          />
        )}

        {pickMode && (
          <div
            className={`pointer-events-none absolute top-2 left-2 z-20 px-2 py-1 rounded-[4px] border font-mono-num text-compact font-semibold ${
              isPaper
                ? 'bg-[#EFECE4]/95 border-[#A88132]/50 text-[#7A5B1A]'
                : 'bg-[#181A1E]/95 border-[#C9A255]/50 text-[#E8CE96]'
            }`}
          >
            Click any price on {symbol} to set Stop, Limit, or OCO · Esc to cancel
          </div>
        )}

        {/* Study Pane Overlay Labels (imperatively positioned & updated — zero hover re-renders) */}
        {showStudies && sanitizedBars.length > 0 && (
          <>
            <div
              ref={rsiOverlayRef}
              style={{ top: '60%' }}
              className={`pointer-events-none absolute left-1.5 z-10 px-1 py-px rounded-[3px] font-mono-num text-2xs leading-tight inline-flex items-center gap-1 ${
                isPaper ? 'bg-[#F6F3EB]/85 text-[#4B78A3]' : 'bg-[#141517]/80 text-[#6E95BC]'
              }`}
            >
              <span className="font-semibold">RSI(14)</span>
              <span ref={rsiValueRef} className={isPaper ? 'text-[#525864]' : 'text-[#A3AAB7]'}>
                —
              </span>
            </div>

            <div
              ref={macdOverlayRef}
              style={{ top: '80%' }}
              className={`pointer-events-none absolute left-1.5 z-10 px-1 py-px rounded-[3px] font-mono-num text-2xs leading-tight inline-flex items-center gap-1 ${
                isPaper ? 'bg-[#F6F3EB]/85 text-[#4B78A3]' : 'bg-[#141517]/80 text-[#6E95BC]'
              }`}
            >
              <span className="font-semibold">MACD(12,26,9)</span>
              <span ref={macdValueRef} className={isPaper ? 'text-[#525864]' : 'text-[#A3AAB7]'}>
                —
              </span>
            </div>
          </>
        )}

        {/* Empty / Initial Loading State */}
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
                className={`h-1 w-20 rounded-full overflow-hidden ${
                  isPaper ? 'bg-[#181A1E]/[0.10]' : 'bg-white/[0.07]'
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
              <span
                title={!isLoading && errorMessage ? errorMessage : undefined}
                className={
                  !isLoading && errorMessage
                    ? `max-w-[90%] text-center truncate ${
                        isPaper ? 'text-[#C44E43]' : 'text-[#D1594D]'
                      }`
                    : undefined
                }
              >
                {isLoading
                  ? `Loading ${symbol} ${timeframeLabel}…`
                  : errorMessage
                    ? `Chart error: ${errorMessage}`
                    : `No bars for ${symbol} (${timeframeLabel})`}
              </span>
              {!isLoading && (onRefresh || (onChangeTimeframe && timeframeId !== '5m')) && (
                <div className="pointer-events-auto flex items-center gap-1.5 mt-1">
                  {onRefresh && (
                    <button
                      type="button"
                      onClick={onRefresh}
                      className={`h-[22px] px-2 rounded-[4px] border text-2xs font-semibold transition-colors ${
                        isPaper
                          ? 'bg-[#EFECE4] hover:bg-[#E5E1D7] border-[#181A1E]/15 text-[#181A1E]'
                          : 'bg-[#1E2025] hover:bg-[#262930] border-white/[0.12] text-[#E8EAEE]'
                      }`}
                    >
                      Retry
                    </button>
                  )}
                  {onChangeTimeframe && timeframeId !== '5m' && (
                    <button
                      type="button"
                      onClick={() => onChangeTimeframe('5m')}
                      className={`h-[22px] px-2 rounded-[4px] border text-2xs font-semibold transition-colors ${
                        isPaper
                          ? 'bg-[#1E8A7E]/14 hover:bg-[#1E8A7E]/22 border-[#1E8A7E]/35 text-[#1E8A7E]'
                          : 'bg-[#26A69A]/14 hover:bg-[#26A69A]/22 border-[#26A69A]/35 text-[#64CFC4]'
                      }`}
                    >
                      Switch to 5m
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const TosChartTile: React.FC<TosChartTileProps> = React.memo(
  TosChartTileInner,
  (prev, next) => {
    return (
      prev.timeframeId === next.timeframeId &&
      prev.timeframeLabel === next.timeframeLabel &&
      prev.interval === next.interval &&
      prev.bounds === next.bounds &&
      prev.symbol === next.symbol &&
      prev.bars === next.bars &&
      prev.liveSpotSubCents === next.liveSpotSubCents &&
      prev.bidSubCents === next.bidSubCents &&
      prev.askSubCents === next.askSubCents &&
      prev.changePct === next.changePct &&
      prev.isLoading === next.isLoading &&
      prev.errorMessage === next.errorMessage &&
      prev.showStudies === next.showStudies &&
      prev.showMovingAverages === next.showMovingAverages &&
      prev.isMaximized === next.isMaximized &&
      prev.linkGroup === next.linkGroup &&
      prev.isFocused === next.isFocused &&
      prev.onToggleMaximize === next.onToggleMaximize &&
      prev.onChangeSymbol === next.onChangeSymbol &&
      prev.onChangeTimeframe === next.onChangeTimeframe &&
      prev.onCycleLinkGroup === next.onCycleLinkGroup &&
      prev.onRefresh === next.onRefresh &&
      prev.testId === next.testId &&
      shallowEqualChartTradeContext(prev.chartTradeContext, next.chartTradeContext)
    );
  },
);
TosChartTile.displayName = 'TosChartTile';
