import { getEasternParts } from '@better-robinhood/shared';
import type { CandleBar, IndicatorPoint } from './chartsAndAnalytics';

export interface BollingerBandsResult {
  upper: IndicatorPoint[];
  middle: IndicatorPoint[];
  lower: IndicatorPoint[];
}

export interface EstimatedCvdResult {
  cvd: IndicatorPoint[];
  signal: IndicatorPoint[];
  barDeltas: number[];
  lastValue: number;
}

export interface FlowHeatmapBucket {
  priceDollars: number;
  netNotionalDollars: number;
  buyVolume: number;
  sellVolume: number;
  totalVolume: number;
}

export interface FlowHeatmapOptions {
  bucketCount?: number;
  bucketStepDollars?: number;
}

const CLEAN_PRICE_STEPS = [0.5, 1, 2, 5, 10, 25] as const;
const INTRADAY_GAP_THRESHOLD_SEC = 43_200; // 12h: distinguishes intraday bars from daily+ bars

function normalizeZero(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

/**
 * Computes Heikin-Ashi transformed candles from ascending OHLCV bars.
 */
export function computeHeikinAshi(bars: readonly CandleBar[]): CandleBar[] {
  const len = bars.length;
  if (len === 0) return [];

  const out: CandleBar[] = new Array<CandleBar>(len);
  let prevHaOpen = 0;
  let prevHaClose = 0;

  for (let i = 0; i < len; i++) {
    const bar = bars[i]!;
    const haClose = (bar.open + bar.high + bar.low + bar.close) / 4;
    const haOpen = i === 0 ? (bar.open + bar.close) / 2 : (prevHaOpen + prevHaClose) / 2;
    const haHigh = Math.max(bar.high, haOpen, haClose);
    const haLow = Math.min(bar.low, haOpen, haClose);

    out[i] = {
      timeSec: bar.timeSec,
      open: haOpen,
      high: haHigh,
      low: haLow,
      close: haClose,
      volume: bar.volume,
    };
    prevHaOpen = haOpen;
    prevHaClose = haClose;
  }

  return out;
}

/**
 * Computes Bollinger Bands (middle SMA, upper/lower population standard deviation bands).
 * Emits points starting at index `period - 1`.
 */
export function computeBollingerBands(
  bars: readonly CandleBar[],
  period = 20,
  stdDevMult = 2,
): BollingerBandsResult {
  const p = Math.floor(period);
  if (
    !Number.isFinite(p) ||
    p <= 0 ||
    !Number.isFinite(stdDevMult) ||
    stdDevMult < 0 ||
    bars.length < p
  ) {
    return { upper: [], middle: [], lower: [] };
  }

  const outLen = bars.length - p + 1;
  const upper: IndicatorPoint[] = new Array<IndicatorPoint>(outLen);
  const middle: IndicatorPoint[] = new Array<IndicatorPoint>(outLen);
  const lower: IndicatorPoint[] = new Array<IndicatorPoint>(outLen);

  let windowSum = 0;
  for (let i = 0; i < p - 1; i++) {
    windowSum += bars[i]!.close;
  }

  for (let i = p - 1; i < bars.length; i++) {
    const bar = bars[i]!;
    windowSum += bar.close;
    if (i >= p) {
      windowSum -= bars[i - p]!.close;
    }

    const mean = windowSum / p;
    let sqDiffSum = 0;
    for (let j = i - p + 1; j <= i; j++) {
      const diff = bars[j]!.close - mean;
      sqDiffSum += diff * diff;
    }
    const stdDev = Math.sqrt(sqDiffSum / p);
    const offset = stdDevMult * stdDev;

    const outIdx = i - (p - 1);
    middle[outIdx] = { timeSec: bar.timeSec, value: mean };
    upper[outIdx] = { timeSec: bar.timeSec, value: mean + offset };
    lower[outIdx] = { timeSec: bar.timeSec, value: mean - offset };
  }

  return { upper, middle, lower };
}

/**
 * Estimates Cumulative Volume Delta (CVD) and its EMA signal line from OHLCV bars.
 */
export function computeEstimatedCvd(
  bars: readonly CandleBar[],
  emaPeriod = 14,
): EstimatedCvdResult {
  const len = bars.length;
  if (len === 0) {
    return { cvd: [], signal: [], barDeltas: [], lastValue: 0 };
  }

  const p = Math.max(1, Math.floor(Number.isFinite(emaPeriod) ? emaPeriod : 14));
  const k = 2 / (p + 1);

  const cvd: IndicatorPoint[] = new Array<IndicatorPoint>(len);
  const signal: IndicatorPoint[] = new Array<IndicatorPoint>(len);
  const barDeltas: number[] = new Array<number>(len);

  let cumDelta = 0;
  let ema = 0;

  for (let i = 0; i < len; i++) {
    const bar = bars[i]!;
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
    let delta = 0;

    if (vol > 0) {
      const range = bar.high - bar.low;
      if (range > 0) {
        delta = (vol * (2 * bar.close - bar.high - bar.low)) / range;
      } else if (i > 0) {
        const prevClose = bars[i - 1]!.close;
        if (bar.close > prevClose) {
          delta = vol;
        } else if (bar.close < prevClose) {
          delta = -vol;
        }
      }
    }

    delta = normalizeZero(delta);
    cumDelta = normalizeZero(cumDelta + delta);
    ema = i === 0 ? cumDelta : normalizeZero(cumDelta * k + ema * (1 - k));

    barDeltas[i] = delta;
    cvd[i] = { timeSec: bar.timeSec, value: cumDelta };
    signal[i] = { timeSec: bar.timeSec, value: ema };
  }

  return { cvd, signal, barDeltas, lastValue: cumDelta };
}

function selectSessionBars(bars: readonly CandleBar[]): readonly CandleBar[] {
  if (bars.length <= 1) return bars;

  let minPositiveGap = Number.POSITIVE_INFINITY;
  for (let i = 1; i < bars.length; i++) {
    const gap = bars[i]!.timeSec - bars[i - 1]!.timeSec;
    if (gap > 0 && gap < minPositiveGap) {
      minPositiveGap = gap;
    }
  }
  if (!Number.isFinite(minPositiveGap) || minPositiveGap >= INTRADAY_GAP_THRESHOLD_SEC) {
    return bars;
  }

  const latestDateStr = getEasternParts(bars[bars.length - 1]!.timeSec * 1000).dateStr;
  let startIdx = bars.length - 1;
  while (startIdx > 0) {
    const prevDateStr = getEasternParts(bars[startIdx - 1]!.timeSec * 1000).dateStr;
    if (prevDateStr !== latestDateStr) break;
    startIdx--;
  }
  return startIdx === 0 ? bars : bars.slice(startIdx);
}

function chooseCleanPriceStep(priceRange: number, bucketCount: number): number {
  const idealStep = priceRange > 0 ? priceRange / bucketCount : CLEAN_PRICE_STEPS[0];
  for (const step of CLEAN_PRICE_STEPS) {
    if (step >= idealStep) return step;
  }
  return CLEAN_PRICE_STEPS[CLEAN_PRICE_STEPS.length - 1] ?? 25;
}

/**
 * Aggregates intraday session (or latest day) bar volume and net buying/selling notional
 * into clean price-level buckets, sorted descending by `priceDollars`.
 */
export function computeFlowHeatmapBuckets(
  bars: readonly CandleBar[],
  opts?: FlowHeatmapOptions,
): FlowHeatmapBucket[] {
  if (bars.length === 0) return [];

  const sessionBars = selectSessionBars(bars);
  let minClose = Number.POSITIVE_INFINITY;
  let maxClose = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < sessionBars.length; i++) {
    const c = sessionBars[i]!.close;
    if (c < minClose) minClose = c;
    if (c > maxClose) maxClose = c;
  }
  if (!Number.isFinite(minClose) || !Number.isFinite(maxClose)) return [];

  const requestedBuckets = opts?.bucketCount;
  const bucketCount =
    requestedBuckets !== undefined && Number.isFinite(requestedBuckets) && requestedBuckets >= 1
      ? Math.floor(requestedBuckets)
      : 12;

  const customStep = opts?.bucketStepDollars;
  const step =
    customStep !== undefined && Number.isFinite(customStep) && customStep > 0
      ? customStep
      : chooseCleanPriceStep(maxClose - minClose, bucketCount);

  const buckets = new Map<number, FlowHeatmapBucket>();

  for (let i = 0; i < sessionBars.length; i++) {
    const bar = sessionBars[i]!;
    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
    if (vol <= 0) continue;

    let buyVol: number;
    let sellVol: number;
    let delta: number;

    const range = bar.high - bar.low;
    if (range > 0) {
      const rawBuyFrac = (bar.close - bar.low) / range;
      const buyFrac = rawBuyFrac < 0 ? 0 : rawBuyFrac > 1 ? 1 : rawBuyFrac;
      buyVol = vol * buyFrac;
      sellVol = vol * (1 - buyFrac);
      delta = buyVol - sellVol;
    } else if (i > 0) {
      const prevClose = sessionBars[i - 1]!.close;
      if (bar.close > prevClose) {
        buyVol = vol;
        sellVol = 0;
        delta = vol;
      } else if (bar.close < prevClose) {
        buyVol = 0;
        sellVol = vol;
        delta = -vol;
      } else {
        buyVol = vol * 0.5;
        sellVol = vol * 0.5;
        delta = 0;
      }
    } else {
      buyVol = vol * 0.5;
      sellVol = vol * 0.5;
      delta = 0;
    }

    const priceDollars = Math.round(Math.round(bar.close / step) * step * 10_000) / 10_000;
    const netNotional = delta * bar.close;

    const existing = buckets.get(priceDollars);
    if (!existing) {
      buckets.set(priceDollars, {
        priceDollars,
        netNotionalDollars: normalizeZero(netNotional),
        buyVolume: buyVol,
        sellVolume: sellVol,
        totalVolume: vol,
      });
    } else {
      existing.netNotionalDollars = normalizeZero(existing.netNotionalDollars + netNotional);
      existing.buyVolume += buyVol;
      existing.sellVolume += sellVol;
      existing.totalVolume += vol;
    }
  }

  return Array.from(buckets.values()).sort((a, b) => b.priceDollars - a.priceDollars);
}
