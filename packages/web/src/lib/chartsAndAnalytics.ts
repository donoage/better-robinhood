import {
  computeMidSubCents,
  getEasternParts,
  SUBCENTS_PER_DOLLAR,
  type OptionAction,
  type OptionType,
  type StrikeRow,
} from '@better-robinhood/shared';

/* ==================== Frozen Backend Chart Contract ==================== */

export type ChartInterval =
  | '15second'
  | '30second'
  | 'minute'
  | '5minute'
  | '10minute'
  | '15minute'
  | '30minute'
  | 'hour'
  | '4hour'
  | 'day'
  | 'week'
  | 'month';

export type ChartBounds = 'regular' | 'extended' | '24_5';

export interface CandleBar {
  timeSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SymbolCandles {
  symbol: string;
  interval: ChartInterval;
  bounds: ChartBounds;
  bars: CandleBar[];
  asOfMs: number;
}

export interface ChartsCandlesResponse {
  ok: true;
  interval: ChartInterval;
  bounds: ChartBounds;
  charts: Record<string, SymbolCandles>;
  transportReady?: boolean;
}

/* ==================== Candle Sanitization & Indicators ==================== */

/**
 * Ensures strictly ascending, unique integer timestamps and finite OHLCV numbers
 * as required by lightweight-charts v5.4.
 */
export function sanitizeCandleBars(rawBars: readonly CandleBar[]): CandleBar[] {
  if (rawBars.length === 0) return [];
  let alreadyClean = true;
  let prevTimeSec = 0;
  for (let i = 0; i < rawBars.length; i++) {
    const b = rawBars[i]!;
    const t = b.timeSec;
    if (
      !Number.isInteger(t) ||
      t <= prevTimeSec ||
      !Number.isFinite(b.open) ||
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close) ||
      b.high < b.open ||
      b.high < b.close ||
      b.low > b.open ||
      b.low > b.close ||
      !Number.isFinite(b.volume) ||
      b.volume < 0
    ) {
      alreadyClean = false;
      break;
    }
    prevTimeSec = t;
  }
  if (alreadyClean) {
    return rawBars as CandleBar[];
  }
  const byTime = new Map<number, CandleBar>();
  for (const b of rawBars) {
    const timeSec = Math.floor(b.timeSec);
    if (
      !Number.isFinite(timeSec) ||
      timeSec <= 0 ||
      !Number.isFinite(b.open) ||
      !Number.isFinite(b.high) ||
      !Number.isFinite(b.low) ||
      !Number.isFinite(b.close)
    ) {
      continue;
    }
    const open = b.open;
    const close = b.close;
    const high = Math.max(b.high, open, close);
    const low = Math.min(b.low, open, close);
    const volume = Number.isFinite(b.volume) && b.volume >= 0 ? b.volume : 0;
    byTime.set(timeSec, { timeSec, open, high, low, close, volume });
  }
  return Array.from(byTime.values()).sort((a, b) => a.timeSec - b.timeSec);
}

export interface IndicatorPoint {
  timeSec: number;
  value: number;
}

/**
 * Returns the exact UTC epoch second for 20:00:00 America/New_York on the calendar date (y, m, d)
 * (1-indexed month `m`, day `d` may be 0 or overflow and is normalized by Date.UTC).
 * Handles EST/EDT transitions cleanly since 20:00 ET is always either 00:00 UTC or 01:00 UTC next day.
 */
function getEt2000UtcSecFromYmd(y: number, m: number, d: number): number {
  const edtCandidateSec = Date.UTC(y, m - 1, d + 1, 0, 0, 0) / 1000;
  const parts = getEasternParts(edtCandidateSec * 1000);
  if (parts.minutesFromMidnight === 20 * 60) {
    return edtCandidateSec;
  }
  return edtCandidateSec + 3_600;
}

function getVwapEtSessionBounds(timeSec: number): {
  sessionDate: string;
  startSec: number;
  endSec: number;
} {
  const et = getEasternParts(timeSec * 1000);
  const [y, m, d] = et.dateStr.split('-').map(Number);
  if (!y || !m || !d) {
    return { sessionDate: et.dateStr, startSec: timeSec, endSec: timeSec + 1 };
  }
  if (et.minutesFromMidnight >= 20 * 60) {
    const startSec = getEt2000UtcSecFromYmd(y, m, d);
    const endSec = getEt2000UtcSecFromYmd(y, m, d + 1);
    const nextEt = getEasternParts((timeSec + 4 * 3_600) * 1000);
    return { sessionDate: nextEt.dateStr, startSec, endSec };
  }
  const startSec = getEt2000UtcSecFromYmd(y, m, d - 1);
  const endSec = getEt2000UtcSecFromYmd(y, m, d);
  return { sessionDate: et.dateStr, startSec, endSec };
}

export interface VwapTailState {
  resetOnSession: boolean;
  cumPv: number;
  cumVol: number;
  prevTimeSec: number;
  sessionDate: string;
  sessionStartSec: number;
  sessionEndSec: number;
}

export function stepVwapTail(
  state: VwapTailState,
  bar: CandleBar,
): { value: number; nextState: VwapTailState } {
  let cumPv = state.cumPv;
  let cumVol = state.cumVol;
  let sessionDate = state.sessionDate;
  let sessionStartSec = state.sessionStartSec;
  let sessionEndSec = state.sessionEndSec;

  if (state.resetOnSession) {
    let nextSessionDate = sessionDate;
    if (
      sessionDate === '' ||
      bar.timeSec >= sessionEndSec ||
      bar.timeSec < sessionStartSec
    ) {
      const bounds = getVwapEtSessionBounds(bar.timeSec);
      nextSessionDate = bounds.sessionDate;
      sessionStartSec = bounds.startSec;
      sessionEndSec = bounds.endSec;
    }
    const sessionRolled = sessionDate !== '' && nextSessionDate !== sessionDate;
    const gapReset = state.prevTimeSec > 0 && bar.timeSec - state.prevTimeSec > 10_800;
    if (sessionRolled || gapReset) {
      cumPv = 0;
      cumVol = 0;
    }
    sessionDate = nextSessionDate;
  }

  const typical = (bar.high + bar.low + bar.close) / 3;
  const vol = bar.volume > 0 ? bar.volume : 1;
  cumPv += typical * vol;
  cumVol += vol;

  return {
    value: cumVol > 0 ? cumPv / cumVol : bar.close,
    nextState: {
      resetOnSession: state.resetOnSession,
      cumPv,
      cumVol,
      prevTimeSec: bar.timeSec,
      sessionDate,
      sessionStartSec,
      sessionEndSec,
    },
  };
}

/**
 * Computes intraday VWAP AND returns the penultimate-bar state (before the final bar)
 * so live ticks can update the tail in O(1) without rescanning full history.
 */
export function computeIntradayVwapWithTailState(
  bars: readonly CandleBar[],
  interval: ChartInterval,
): { points: IndicatorPoint[]; penultimateState: VwapTailState } {
  const resetOnSession =
    interval !== 'day' &&
    interval !== 'week' &&
    interval !== 'month' &&
    interval !== '4hour';
  const emptyState: VwapTailState = {
    resetOnSession,
    cumPv: 0,
    cumVol: 0,
    prevTimeSec: 0,
    sessionDate: '',
    sessionStartSec: 0,
    sessionEndSec: 0,
  };
  if (bars.length === 0) return { points: [], penultimateState: emptyState };

  const points: IndicatorPoint[] = new Array(bars.length);
  let cumPv = 0;
  let cumVol = 0;
  let prevTimeSec = 0;
  let sessionDate = '';
  let sessionStartSec = 0;
  let sessionEndSec = 0;
  let penultimateState: VwapTailState = emptyState;
  const lastIdx = bars.length - 1;

  for (let i = 0; i < bars.length; i++) {
    if (i === lastIdx) {
      penultimateState = {
        resetOnSession,
        cumPv,
        cumVol,
        prevTimeSec,
        sessionDate,
        sessionStartSec,
        sessionEndSec,
      };
    }
    const bar = bars[i]!;
    if (resetOnSession) {
      let nextSessionDate = sessionDate;
      if (
        sessionDate === '' ||
        bar.timeSec >= sessionEndSec ||
        bar.timeSec < sessionStartSec
      ) {
        const bounds = getVwapEtSessionBounds(bar.timeSec);
        nextSessionDate = bounds.sessionDate;
        sessionStartSec = bounds.startSec;
        sessionEndSec = bounds.endSec;
      }
      const sessionRolled = sessionDate !== '' && nextSessionDate !== sessionDate;
      const gapReset = prevTimeSec > 0 && bar.timeSec - prevTimeSec > 10_800;
      if (sessionRolled || gapReset) {
        cumPv = 0;
        cumVol = 0;
      }
      sessionDate = nextSessionDate;
    }
    prevTimeSec = bar.timeSec;
    const typical = (bar.high + bar.low + bar.close) / 3;
    const vol = bar.volume > 0 ? bar.volume : 1;
    cumPv += typical * vol;
    cumVol += vol;
    points[i] = {
      timeSec: bar.timeSec,
      value: cumVol > 0 ? cumPv / cumVol : bar.close,
    };
  }
  return { points, penultimateState };
}

/**
 * Computes intraday VWAP from sanitized ascending bars.
 * For intraday intervals, resets cumulative PV/V whenever the ET trading session date rolls over
 * (keeping continuous 24_5 streams true intraday VWAP instead of a multi-day average) or on an
 * unexpected session gap (>3h) fallback.
 */
export function computeIntradayVwap(
  bars: readonly CandleBar[],
  interval: ChartInterval,
): IndicatorPoint[] {
  return computeIntradayVwapWithTailState(bars, interval).points;
}

export interface EmaTailState {
  period: number;
  prevEma: number | null;
}

export function stepEmaTail(
  state: EmaTailState,
  close: number,
): { value: number; nextState: EmaTailState } {
  const k = 2 / (state.period + 1);
  const value = state.prevEma === null ? close : close * k + state.prevEma * (1 - k);
  return { value, nextState: { period: state.period, prevEma: value } };
}

export function computeEmaWithTailState(
  bars: readonly CandleBar[],
  period: number,
): { points: IndicatorPoint[]; penultimateState: EmaTailState } {
  if (bars.length === 0 || period <= 0) {
    return { points: [], penultimateState: { period, prevEma: null } };
  }
  const k = 2 / (period + 1);
  const points: IndicatorPoint[] = new Array(bars.length);
  let ema = bars[0]!.close;
  let penultimateEma: number | null = null;
  const lastIdx = bars.length - 1;

  for (let i = 0; i < bars.length; i++) {
    if (i === lastIdx) {
      penultimateEma = i === 0 ? null : ema;
    }
    const bar = bars[i]!;
    ema = i === 0 ? bar.close : bar.close * k + ema * (1 - k);
    points[i] = { timeSec: bar.timeSec, value: ema };
  }
  return { points, penultimateState: { period, prevEma: penultimateEma } };
}

/**
 * Computes exponential moving average (EMA) from sanitized ascending bars.
 */
export function computeEma(bars: readonly CandleBar[], period: number): IndicatorPoint[] {
  return computeEmaWithTailState(bars, period).points;
}

export interface SmaTailState {
  period: number;
  /** Sum of the (period - 1) closes immediately preceding the final bar (null when bars.length < period). */
  prevWindowSum: number | null;
}

export function computeSmaWithTailState(
  bars: readonly CandleBar[],
  period: number,
): { points: IndicatorPoint[]; penultimateState: SmaTailState } {
  const p = Math.floor(period);
  if (bars.length === 0 || !Number.isFinite(p) || p <= 0 || bars.length < p) {
    return { points: [], penultimateState: { period: p, prevWindowSum: null } };
  }
  const points: IndicatorPoint[] = [];
  let sum = 0;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i]!;
    sum += bar.close;
    if (i >= p) {
      sum -= bars[i - p]!.close;
    }
    if (i >= p - 1) {
      points.push({ timeSec: bar.timeSec, value: sum / p });
    }
  }
  const lastClose = bars[bars.length - 1]!.close;
  return { points, penultimateState: { period: p, prevWindowSum: sum - lastClose } };
}

export function stepSmaTail(
  state: SmaTailState,
  close: number,
): number | null {
  if (state.prevWindowSum === null || state.period <= 0) return null;
  return (state.prevWindowSum + close) / state.period;
}

/**
 * Computes simple moving average (SMA) from sanitized ascending bars.
 * Skips initial warmup bars (< period - 1).
 */
export function computeSma(bars: readonly CandleBar[], period: number): IndicatorPoint[] {
  return computeSmaWithTailState(bars, period).points;
}

function rsiFromAverages(avgGain: number, avgLoss: number): number {
  if (avgGain === 0 && avgLoss === 0) return 50;
  if (avgLoss === 0) return 100;
  if (avgGain === 0) return 0;
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Math.max(0, Math.min(100, rsi));
}

export interface RsiTailState {
  period: number;
  isWarmupSeed: boolean;
  /** When isWarmupSeed=true: sum of gains over 1..p-1. When false: Wilder avgGain at bar n-2. */
  gainAcc: number;
  /** When isWarmupSeed=true: sum of losses over 1..p-1. When false: Wilder avgLoss at bar n-2. */
  lossAcc: number;
  prevClose: number;
}

export function stepRsiTail(
  state: RsiTailState,
  close: number,
): { value: number; nextState: RsiTailState } {
  const p = state.period;
  const delta = close - state.prevClose;
  const gain = delta > 0 ? delta : 0;
  const loss = delta < 0 ? -delta : 0;
  const avgGain = state.isWarmupSeed
    ? (state.gainAcc + gain) / p
    : (state.gainAcc * (p - 1) + gain) / p;
  const avgLoss = state.isWarmupSeed
    ? (state.lossAcc + loss) / p
    : (state.lossAcc * (p - 1) + loss) / p;
  return {
    value: rsiFromAverages(avgGain, avgLoss),
    nextState: {
      period: p,
      isWarmupSeed: false,
      gainAcc: avgGain,
      lossAcc: avgLoss,
      prevClose: close,
    },
  };
}

export function computeRsiWithTailState(
  bars: readonly CandleBar[],
  period = 14,
): { points: IndicatorPoint[]; penultimateState: RsiTailState | null } {
  const p = Math.floor(period);
  if (!Number.isFinite(p) || p <= 0 || bars.length <= p) {
    return { points: [], penultimateState: null };
  }

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i < p; i++) {
    const delta = bars[i]!.close - bars[i - 1]!.close;
    if (delta > 0) gainSum += delta;
    else if (delta < 0) lossSum += -delta;
  }

  let penultimateState: RsiTailState = {
    period: p,
    isWarmupSeed: true,
    gainAcc: gainSum,
    lossAcc: lossSum,
    prevClose: bars[p - 1]!.close,
  };

  const pDelta = bars[p]!.close - bars[p - 1]!.close;
  if (pDelta > 0) gainSum += pDelta;
  else if (pDelta < 0) lossSum += -pDelta;

  let avgGain = gainSum / p;
  let avgLoss = lossSum / p;
  const points: IndicatorPoint[] = [
    {
      timeSec: bars[p]!.timeSec,
      value: rsiFromAverages(avgGain, avgLoss),
    },
  ];

  const lastIdx = bars.length - 1;
  for (let i = p + 1; i < bars.length; i++) {
    if (i === lastIdx) {
      penultimateState = {
        period: p,
        isWarmupSeed: false,
        gainAcc: avgGain,
        lossAcc: avgLoss,
        prevClose: bars[i - 1]!.close,
      };
    }
    const delta = bars[i]!.close - bars[i - 1]!.close;
    const gain = delta > 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (p - 1) + gain) / p;
    avgLoss = (avgLoss * (p - 1) + loss) / p;
    points.push({
      timeSec: bars[i]!.timeSec,
      value: rsiFromAverages(avgGain, avgLoss),
    });
  }
  return { points, penultimateState };
}

/**
 * Computes Wilder's smoothed Relative Strength Index (RSI), clamped to [0, 100],
 * skipping initial warmup bars (< period).
 */
export function computeRsi(bars: readonly CandleBar[], period = 14): IndicatorPoint[] {
  return computeRsiWithTailState(bars, period).points;
}

export interface MacdPoint {
  timeSec: number;
  macd: number;
  signal: number;
  histogram: number;
}

export interface MacdTailState {
  fast: number;
  slow: number;
  signalPeriod: number;
  fastEma: number;
  slowEma: number;
  signalEma: number;
}

export function stepMacdTail(
  state: MacdTailState,
  bar: CandleBar,
): { point: MacdPoint; nextState: MacdTailState } {
  const kFast = 2 / (state.fast + 1);
  const kSlow = 2 / (state.slow + 1);
  const kSig = 2 / (state.signalPeriod + 1);
  const fastEma = bar.close * kFast + state.fastEma * (1 - kFast);
  const slowEma = bar.close * kSlow + state.slowEma * (1 - kSlow);
  const macd = fastEma - slowEma;
  const signalEma = macd * kSig + state.signalEma * (1 - kSig);
  return {
    point: {
      timeSec: bar.timeSec,
      macd,
      signal: signalEma,
      histogram: macd - signalEma,
    },
    nextState: {
      fast: state.fast,
      slow: state.slow,
      signalPeriod: state.signalPeriod,
      fastEma,
      slowEma,
      signalEma,
    },
  };
}

export function computeMacdWithTailState(
  bars: readonly CandleBar[],
  fast = 12,
  slow = 26,
  signalPeriod = 9,
): { points: MacdPoint[]; penultimateState: MacdTailState | null } {
  const f = Math.floor(fast);
  const s = Math.floor(slow);
  const sig = Math.floor(signalPeriod);
  if (
    !Number.isFinite(f) ||
    !Number.isFinite(s) ||
    !Number.isFinite(sig) ||
    f <= 0 ||
    s <= 0 ||
    sig <= 0 ||
    f >= s ||
    bars.length < s + sig - 1
  ) {
    return { points: [], penultimateState: null };
  }

  const kFast = 2 / (f + 1);
  const kSlow = 2 / (s + 1);
  const kSig = 2 / (sig + 1);

  let fastSum = 0;
  for (let i = 0; i < f; i++) {
    fastSum += bars[i]!.close;
  }
  let fastEma = fastSum / f;
  for (let i = f; i < s; i++) {
    fastEma = bars[i]!.close * kFast + fastEma * (1 - kFast);
  }

  let slowSum = 0;
  for (let i = 0; i < s; i++) {
    slowSum += bars[i]!.close;
  }
  let slowEma = slowSum / s;

  const macdSeries: IndicatorPoint[] = [
    { timeSec: bars[s - 1]!.timeSec, value: fastEma - slowEma },
  ];
  let penultimateFastEma = fastEma;
  let penultimateSlowEma = slowEma;
  const lastBarIdx = bars.length - 1;
  for (let i = s; i < bars.length; i++) {
    if (i === lastBarIdx) {
      penultimateFastEma = fastEma;
      penultimateSlowEma = slowEma;
    }
    const close = bars[i]!.close;
    fastEma = close * kFast + fastEma * (1 - kFast);
    slowEma = close * kSlow + slowEma * (1 - kSlow);
    macdSeries.push({ timeSec: bars[i]!.timeSec, value: fastEma - slowEma });
  }

  let sigSum = 0;
  for (let i = 0; i < sig; i++) {
    sigSum += macdSeries[i]!.value;
  }
  let signalEma = sigSum / sig;
  const firstPoint = macdSeries[sig - 1]!;
  const points: MacdPoint[] = [
    {
      timeSec: firstPoint.timeSec,
      macd: firstPoint.value,
      signal: signalEma,
      histogram: firstPoint.value - signalEma,
    },
  ];

  let penultimateState: MacdTailState | null = null;
  const lastMacdIdx = macdSeries.length - 1;
  for (let i = sig; i < macdSeries.length; i++) {
    if (i === lastMacdIdx) {
      penultimateState = {
        fast: f,
        slow: s,
        signalPeriod: sig,
        fastEma: penultimateFastEma,
        slowEma: penultimateSlowEma,
        signalEma,
      };
    }
    const pt = macdSeries[i]!;
    signalEma = pt.value * kSig + signalEma * (1 - kSig);
    points.push({
      timeSec: pt.timeSec,
      macd: pt.value,
      signal: signalEma,
      histogram: pt.value - signalEma,
    });
  }
  return { points, penultimateState };
}

/**
 * Computes Moving Average Convergence Divergence (MACD) using SMA-seeded EMAs.
 * Emits points once fast, slow, and signal EMAs have warmed up (index >= slow + signalPeriod - 2).
 */
export function computeMacd(
  bars: readonly CandleBar[],
  fast = 12,
  slow = 26,
  signalPeriod = 9,
): MacdPoint[] {
  return computeMacdWithTailState(bars, fast, slow, signalPeriod).points;
}

/**
 * Aggregates ascending OHLCV bars into 12-hour buckets keyed by
 * `Math.floor(b.timeSec / 43200) * 43200` (first open, max high, min low, last close, sum volume).
 */
export function aggregateTo12HourBars(bars: readonly CandleBar[]): CandleBar[] {
  if (bars.length === 0) return [];
  let needsSort = false;
  for (let i = 1; i < bars.length; i++) {
    if (bars[i]!.timeSec < bars[i - 1]!.timeSec) {
      needsSort = true;
      break;
    }
  }
  const ordered = needsSort ? [...bars].sort((a, b) => a.timeSec - b.timeSec) : bars;
  const buckets = new Map<number, CandleBar>();

  for (const b of ordered) {
    const bucketSec = Math.floor(b.timeSec / 43_200) * 43_200;
    const existing = buckets.get(bucketSec);
    if (!existing) {
      buckets.set(bucketSec, {
        timeSec: bucketSec,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      });
    } else {
      existing.high = Math.max(existing.high, b.high);
      existing.low = Math.min(existing.low, b.low);
      existing.close = b.close;
      existing.volume += b.volume;
    }
  }
  return Array.from(buckets.values());
}

/* ==================== Tastytrade 1-SD Expected Move ==================== */

export interface ExpectedMoveSummary {
  emSubCents: number;
  emDollars: number;
  emPct: number;
  upperSubCents: number;
  lowerSubCents: number;
  atmStrikeSubCents: number;
}

function getQuoteMidSubCents(q: StrikeRow['call']): number {
  if (!q) return 0;
  if (q.bidSubCents > 0 && q.askSubCents > 0) {
    return computeMidSubCents(q.bidSubCents, q.askSubCents, q.minTicks);
  }
  if (q.markSubCents > 0) return q.markSubCents;
  if (q.lastTradeSubCents > 0) return q.lastTradeSubCents;
  return 0;
}

/**
 * Tastytrade 1-SD Expected Move approximation:
 * emSubCents = round(0.85 * (atmCallMid + atmPutMid)) from closest ATM strike with valid Call & Put quotes.
 */
export function computeExpectedMoveSubCents(
  strikes: readonly StrikeRow[],
  underlyingPriceSubCents: number,
): ExpectedMoveSummary | null {
  if (strikes.length === 0 || underlyingPriceSubCents <= 0) return null;

  let bestRow: StrikeRow | null = null;
  let bestDist = Infinity;
  let bestCallMid = 0;
  let bestPutMid = 0;

  for (const row of strikes) {
    const callMid = getQuoteMidSubCents(row.call);
    const putMid = getQuoteMidSubCents(row.put);
    if (callMid <= 0 || putMid <= 0) continue;
    const dist = Math.abs(row.strikeSubCents - underlyingPriceSubCents);
    if (dist < bestDist) {
      bestDist = dist;
      bestRow = row;
      bestCallMid = callMid;
      bestPutMid = putMid;
    }
  }

  if (!bestRow) return null;
  const emSubCents = Math.round(0.85 * (bestCallMid + bestPutMid));
  if (emSubCents <= 0) return null;

  const emDollars = emSubCents / SUBCENTS_PER_DOLLAR;
  const emPct = (emSubCents / underlyingPriceSubCents) * 100;

  return {
    emSubCents,
    emDollars,
    emPct,
    upperSubCents: underlyingPriceSubCents + emSubCents,
    lowerSubCents: Math.max(0, underlyingPriceSubCents - emSubCents),
    atmStrikeSubCents: bestRow.strikeSubCents,
  };
}

/* ==================== Black-Scholes, POP % & OptionStrat Heatmap ==================== */

const RISK_FREE_RATE = 0.045;

/** Abramowitz & Stegun standard normal CDF approximation (error < 7.5e-8). */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t) *
      Math.exp(-absX * absX);
  return 0.5 * (1 + sign * y);
}

function normalizeSigma(iv: number | null | undefined): number | null {
  if (iv == null || !Number.isFinite(iv) || iv <= 0) return null;
  // Broker/MCP impliedVolatility is always a decimal fraction (e.g. 0.35 = 35%, 3.5 = 350% for 0DTE/far-OTM)
  return Math.max(0.05, Math.min(5.0, iv));
}

export function blackScholesPrice(
  spot: number,
  strike: number,
  timeYears: number,
  rate: number,
  sigma: number,
  optionType: OptionType,
): number {
  if (spot <= 0 || strike <= 0) return 0;
  if (timeYears <= 1e-6 || sigma <= 1e-6) {
    return optionType === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  }
  const sqrtT = Math.sqrt(timeYears);
  const d1 = (Math.log(spot / strike) + (rate + 0.5 * sigma * sigma) * timeYears) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const df = Math.exp(-rate * timeYears);
  if (optionType === 'call') {
    return Math.max(0, spot * normalCdf(d1) - strike * df * normalCdf(d2));
  }
  return Math.max(0, strike * df * normalCdf(-d2) - spot * normalCdf(-d1));
}

function inferImpliedVolFallback(
  spot: number,
  strike: number,
  timeYears: number,
  optionType: OptionType,
  targetPremium: number,
): number {
  if (spot <= 0 || strike <= 0 || timeYears <= 1e-5 || targetPremium <= 0) return 0.3;
  const intrinsic = optionType === 'call' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
  if (targetPremium <= intrinsic + 0.005) return 0.25;
  let lo = 0.05;
  let hi = 2.5;
  for (let i = 0; i < 10; i++) {
    const mid = (lo + hi) * 0.5;
    const px = blackScholesPrice(spot, strike, timeYears, RISK_FREE_RATE, mid, optionType);
    if (px > targetPremium) hi = mid;
    else lo = mid;
  }
  return Math.max(0.08, Math.min(2.5, (lo + hi) * 0.5));
}

/**
 * Estimates Probability of Profit (POP %) for opening single-leg option trades (BTO / STO).
 * Returns integer 1..99, or null for closing actions / insufficient inputs.
 */
export function estimateOptionPopPct(params: {
  optionType: OptionType;
  action: OptionAction;
  spotDollars: number;
  breakevenDollars: number;
  delta?: number | null;
  iv?: number | null;
  dte?: number | null;
}): number | null {
  const { optionType, action, spotDollars, breakevenDollars, delta, iv, dte } = params;
  if (action !== 'BTO' && action !== 'STO') return null;
  if (spotDollars <= 0 || breakevenDollars <= 0) return null;

  const sigma = normalizeSigma(iv);
  const effectiveDays = dte == null ? 1 : dte <= 0 ? 0.35 : dte;
  const timeYears = Math.max(0.15 / 365, effectiveDays / 365);

  let popFraction: number | null = null;

  if (sigma !== null) {
    const sqrtT = Math.sqrt(timeYears);
    const d2 =
      (Math.log(spotDollars / breakevenDollars) +
        (RISK_FREE_RATE - 0.5 * sigma * sigma) * timeYears) /
      (sigma * sqrtT);
    const probAboveBe = normalCdf(d2);
    if (optionType === 'call') {
      popFraction = action === 'BTO' ? probAboveBe : 1 - probAboveBe;
    } else {
      popFraction = action === 'BTO' ? 1 - probAboveBe : probAboveBe;
    }
  } else if (delta != null && Number.isFinite(delta)) {
    const absDelta = Math.max(0.02, Math.min(0.98, Math.abs(delta)));
    const longPop = Math.max(0.02, Math.min(0.96, absDelta * 0.88));
    popFraction = action === 'BTO' ? longPop : 1 - longPop;
  }

  if (popFraction === null || !Number.isFinite(popFraction)) return null;
  return Math.round(Math.max(1, Math.min(99, popFraction * 100)));
}

export interface HeatmapCell {
  pricePctOffset: number;
  underlyingPrice: number;
  timeLabel: string;
  remainingFrac: number;
  theoOptionPrice: number;
  pnlDollars: number;
  pnlPctOfMaxRisk: number;
}

export interface HeatmapRow {
  pctOffset: number;
  pctLabel: string;
  underlyingPrice: number;
  isSpotRow: boolean;
  cells: HeatmapCell[];
}

export interface OptionHeatmapGrid {
  colLabels: string[];
  rows: HeatmapRow[];
  maxAbsPnl: number;
  usedIv: number;
}

const HEATMAP_PRICE_OFFSETS = [0.04, 0.02, 0, -0.02, -0.04] as const;
const HEATMAP_TIME_FRACS = [1, 0.75, 0.5, 0.25, 0] as const;

function buildTimeLabels(dte: number): string[] {
  if (dte >= 4) {
    return [
      'Now',
      `${Math.max(1, Math.round(dte * 0.75))}d`,
      `${Math.max(1, Math.round(dte * 0.5))}d`,
      `${Math.max(1, Math.round(dte * 0.25))}d`,
      'Exp',
    ];
  }
  if (dte >= 1) {
    const totalHours = dte * 24;
    return [
      'Now',
      `${Math.max(1, Math.round(totalHours * 0.75))}h`,
      `${Math.max(1, Math.round(totalHours * 0.5))}h`,
      `${Math.max(1, Math.round(totalHours * 0.25))}h`,
      'Exp',
    ];
  }
  return ['Now', '4.5h', '3h', '1.5h', 'Exp'];
}

/**
 * OptionStrat-style 5x5 Price (+4%..-4%) x Time (Now -> Exp) Black-Scholes P&L Heatmap.
 * Invoke lazily ONLY when user toggles Heat view active.
 */
export function computeOptionHeatmapGrid(params: {
  optionType: OptionType;
  action: OptionAction;
  strikeDollars: number;
  premiumDollars: number;
  spotDollars: number;
  iv?: number | null;
  dte?: number | null;
  quantity: number;
  multiplier: number;
}): OptionHeatmapGrid {
  const {
    optionType,
    action,
    strikeDollars,
    premiumDollars,
    spotDollars,
    iv,
    dte,
    quantity,
    multiplier,
  } = params;

  const safeSpot = spotDollars > 0 ? spotDollars : Math.max(1, strikeDollars);
  const safeDte = dte == null ? 1 : Math.max(0, dte);
  const totalTimeYears = (safeDte <= 0 ? 0.35 : safeDte) / 365;
  const usedIv =
    normalizeSigma(iv) ??
    inferImpliedVolFallback(safeSpot, strikeDollars, totalTimeYears, optionType, premiumDollars);

  const isShort = action === 'STO' || action === 'BTC';
  const contractMult = Math.max(1, quantity) * Math.max(1, multiplier);
  const costBasis = Math.max(1, premiumDollars * contractMult);
  const colLabels = buildTimeLabels(safeDte);

  let maxAbsPnl = 1;
  const rows: HeatmapRow[] = HEATMAP_PRICE_OFFSETS.map((offset) => {
    const underlyingPrice = Math.max(0.01, safeSpot * (1 + offset));
    const pctLabel =
      offset === 0 ? 'Spot' : `${offset > 0 ? '+' : ''}${Math.round(offset * 100)}%`;

    const cells: HeatmapCell[] = HEATMAP_TIME_FRACS.map((remFrac, colIdx) => {
      const tYears = totalTimeYears * remFrac;
      const theoOptionPrice = blackScholesPrice(
        underlyingPrice,
        strikeDollars,
        tYears,
        RISK_FREE_RATE,
        usedIv,
        optionType,
      );
      const perSharePnl = isShort
        ? premiumDollars - theoOptionPrice
        : theoOptionPrice - premiumDollars;
      const pnlDollars = perSharePnl * contractMult;
      const absPnl = Math.abs(pnlDollars);
      if (absPnl > maxAbsPnl) maxAbsPnl = absPnl;

      return {
        pricePctOffset: offset,
        underlyingPrice,
        timeLabel: colLabels[colIdx] ?? 'Exp',
        remainingFrac: remFrac,
        theoOptionPrice,
        pnlDollars,
        pnlPctOfMaxRisk: (pnlDollars / costBasis) * 100,
      };
    });

    return {
      pctOffset: offset,
      pctLabel,
      underlyingPrice,
      isSpotRow: offset === 0,
      cells,
    };
  });

  return { colLabels, rows, maxAbsPnl, usedIv };
}
