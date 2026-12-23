import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { IRange, LogicalRange, TickMarkType, Time } from 'lightweight-charts';
import {
  computeEma,
  computeEmaWithTailState,
  computeIntradayVwap,
  computeIntradayVwapWithTailState,
  computeMacd,
  computeMacdWithTailState,
  computeRsi,
  computeRsiWithTailState,
  computeSma,
  computeSmaWithTailState,
  sanitizeCandleBars,
  stepEmaTail,
  stepMacdTail,
  stepRsiTail,
  stepSmaTail,
  stepVwapTail,
  type CandleBar,
} from './chartsAndAnalytics';
import {
  canMutateLiveCandle,
  computePreservedLogicalRangeAfterSetData,
  computeSyncedLogicalRange,
  createEasternChartTimeFormatter,
  createEasternTickMarkFormatter,
  EXCLUDE_FROM_PRICE_AUTOSCALE,
  getEasternChartTimeOptions,
  getEasternTzAbbrev,
  getLiveRolloverBucketSec,
  getYtdStartTimeSec,
  isTickInCandleBucket,
  sanitizeTickerSymbol,
} from './chartUtils';
import { formatClockTime } from '../utils/format';

/** Helper to construct a UTC epoch ms from an ISO-8601 timestamp with explicit offset (e.g. `-04:00` EDT). */
function tsMs(iso: string): number {
  return Date.parse(iso);
}

function tsSec(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

function makeBar(timeSec: number, price: number, volume = 100): CandleBar {
  return {
    timeSec,
    open: price,
    high: price,
    low: price,
    close: price,
    volume,
  };
}

describe('EXCLUDE_FROM_PRICE_AUTOSCALE (TradingView "Scale price chart only")', () => {
  it('always returns null so non-price overlay indicators never distort price auto-scaling', () => {
    expect(EXCLUDE_FROM_PRICE_AUTOSCALE()).toBeNull();
  });
});

describe('computeIntradayVwap — ET trading-session rollover in continuous 24_5 streams', () => {
  it('resets VWAP cleanly on ET trading session rollover (20:00 ET) across a continuous multi-day 24_5 stream with no >3h gap', () => {
    // Continuous hourly bars from Sun 20:00 ET (Mon session) -> Mon 19:00 ET -> Mon 20:00 ET (Tue session) -> Tue 19:00 ET -> Tue 20:00 ET (Wed session)
    // Every consecutive bar is strictly 1 hour (3600s < 10800s) apart, so a >3h gap check alone would NEVER reset!
    const startSec = tsSec('2026-06-07T20:00:00-04:00'); // Sun 20:00 ET (Mon session start)
    const bars: CandleBar[] = [];
    for (let h = 0; h < 60; h++) {
      const t = startSec + h * 3_600;
      // Session 0 (h = 0..23): price = 100
      // Session 1 (h = 24..47): price = 200 (starts Mon 20:00 ET)
      // Session 2 (h = 48..59): price = 300 (starts Tue 20:00 ET)
      const price = h < 24 ? 100 : h < 48 ? 200 : 300;
      bars.push(makeBar(t, price, 1000));
    }

    const vwap = computeIntradayVwap(bars, 'hour');
    expect(vwap).toHaveLength(bars.length);

    // End of Monday session (Mon 19:00 ET, h = 23): pure 100
    expect(vwap[23]!.value).toBeCloseTo(100, 6);

    // First bar of Tuesday session (Mon 20:00 ET, h = 24): MUST reset to 200 (not 104 average with Monday!)
    expect(vwap[24]!.value).toBeCloseTo(200, 6);

    // Tuesday RTH (Tue 10:00 ET, h = 38): pure 200
    expect(vwap[38]!.value).toBeCloseTo(200, 6);

    // First bar of Wednesday session (Tue 20:00 ET, h = 48): MUST reset to 300
    expect(vwap[48]!.value).toBeCloseTo(300, 6);
    expect(vwap[59]!.value).toBeCloseTo(300, 6);
  });

  it('keeps overnight Sun 23:55 ET -> Mon 00:05 ET -> Mon 09:30 ET continuous within the same Monday trading session', () => {
    const bars: CandleBar[] = [
      makeBar(tsSec('2026-06-07T23:55:00-04:00'), 100, 100),
      makeBar(tsSec('2026-06-08T00:05:00-04:00'), 110, 100),
      makeBar(tsSec('2026-06-08T01:00:00-04:00'), 120, 100),
    ];

    const vwap = computeIntradayVwap(bars, '5minute');
    expect(vwap[0]!.value).toBeCloseTo(100, 6);
    // Across midnight ET (still Monday's 24H session): cumulative average (100 + 110) / 2 = 105
    expect(vwap[1]!.value).toBeCloseTo(105, 6);
    expect(vwap[2]!.value).toBeCloseTo(110, 6);
  });

  it('still resets on an unexpected >3h intraday gap fallback within the same ET date', () => {
    const bars: CandleBar[] = [
      makeBar(tsSec('2026-06-08T09:30:00-04:00'), 100, 500),
      makeBar(tsSec('2026-06-08T13:30:00-04:00'), 150, 500), // 4h gap (> 3h)
    ];
    const vwap = computeIntradayVwap(bars, '5minute');
    expect(vwap[0]!.value).toBeCloseTo(100, 6);
    expect(vwap[1]!.value).toBeCloseTo(150, 6);
  });
});

describe('canMutateLiveCandle — session gating for equities, cash indexes, and options', () => {
  // Regular Monday June 8, 2026 (EDT = UTC-4)
  const mon1555Et = tsMs('2026-06-08T15:55:00-04:00');
  const mon1605Et = tsMs('2026-06-08T16:05:00-04:00');
  const mon1625Et = tsMs('2026-06-08T16:25:00-04:00'); // Cboe Curb (16:15–17:00 ET)
  const mon2200Et = tsMs('2026-06-08T22:00:00-04:00'); // 24-Hour Market overnight

  // Early-close Friday November 27, 2026 (Black Friday, EST = UTC-5, closes 13:00 ET)
  const earlyClose1305Et = tsMs('2026-11-27T13:05:00-05:00');

  it('blocks SPY equity RTH live mutation at 16:05 ET (equities close 16:00 ET, not options 16:15 ET)', () => {
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', mon1555Et, false)).toBe(true);
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', mon1605Et, false)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', earlyClose1305Et, false)).toBe(false);
    // SPY equity DOES allow mutation at 16:05 ET under extended / 24_5 bounds
    expect(canMutateLiveCandle('SPY', '5minute', 'extended', mon1605Et, false)).toBe(true);
    expect(canMutateLiveCandle('SPY', '5minute', '24_5', mon2200Et, false)).toBe(true);
    expect(canMutateLiveCandle('SPY', '5minute', 'extended', mon2200Et, false)).toBe(false);
  });

  it('restricts cash indexes (SPX, NDX, VIX) to equity RTH even under extended or 24_5 bounds', () => {
    expect(canMutateLiveCandle('SPX', '5minute', 'regular', mon1555Et, false)).toBe(true);
    expect(canMutateLiveCandle('SPX', '5minute', '24_5', mon2200Et, false)).toBe(false);
    expect(canMutateLiveCandle('SPX', '5minute', 'extended', mon1605Et, false)).toBe(false);
    expect(canMutateLiveCandle('NDX', '5minute', '24_5', mon2200Et, false)).toBe(false);
  });

  it('allows option EXTENDED_CURB mutation only when bounds !== regular', () => {
    // SPY option at 16:05 ET is still in options RTH (closes 16:15 ET)
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', mon1605Et, true)).toBe(true);

    // SPX option at 16:25 ET is in Cboe EXTENDED_CURB (16:15–17:00 ET):
    // blocked under 'regular' RTH bounds, allowed under 'extended' and '24_5' bounds
    expect(canMutateLiveCandle('SPX', '5minute', 'regular', mon1625Et, true)).toBe(false);
    expect(canMutateLiveCandle('SPX', '5minute', 'extended', mon1625Et, true)).toBe(true);
    expect(canMutateLiveCandle('SPX', '5minute', '24_5', mon1625Et, true)).toBe(true);
  });
});

describe('sanitizeTickerSymbol — preserves class-share hyphens/dots & index carets', () => {
  it('preserves BRK-B, BRK.B, BF-B, and ^SPX while uppercasing and stripping invalid characters', () => {
    expect(sanitizeTickerSymbol('brk-b')).toBe('BRK-B');
    expect(sanitizeTickerSymbol('  BRK-B  ')).toBe('BRK-B');
    expect(sanitizeTickerSymbol('brk.b')).toBe('BRK.B');
    expect(sanitizeTickerSymbol('bf-b!')).toBe('BF-B');
    expect(sanitizeTickerSymbol('^spx')).toBe('^SPX');
    expect(sanitizeTickerSymbol('$spy ')).toBe('SPY');
  });
});

describe('computeSyncedLogicalRange — timestamp alignment across differing bar densities', () => {
  it('maps timeRange via binary search and preserves right-margin overshoot across SPY 24H vs SPX RTH', () => {
    // Target tile (SPX RTH): 10 bars from 09:30 ET to 10:15 ET (every 5 minutes)
    const rthStart = tsSec('2026-06-08T09:30:00-04:00');
    const spxBars: CandleBar[] = Array.from({ length: 10 }, (_, idx) =>
      makeBar(rthStart + idx * 300, 5800 + idx),
    );

    // Source tile (SPY 24H): has 200 bars ending at 10:15 ET (sourceLastIdx = 199),
    // currently viewing 09:45 ET (bar 3 on SPX) through 10:15 ET (bar 9 on SPX) + 10 bars right margin
    const sourceLastIdx = 199;
    const timeRange: IRange<Time> = {
      from: (rthStart + 3 * 300) as Time,
      to: (rthStart + 9 * 300) as Time,
    };
    const logicalRange = { from: 193, to: 209 } as LogicalRange; // rightOvershoot = 209 - 199 = 10

    const mapped = computeSyncedLogicalRange(spxBars, timeRange, logicalRange, sourceLastIdx);
    expect(mapped).not.toBeNull();
    expect(mapped!.from).toBeCloseTo(3, 6);
    expect(mapped!.to).toBeCloseTo(9 + 10, 6);
  });
});

describe('isTickInCandleBucket & getLiveRolloverBucketSec — interday UTC-midnight bars & rollovers', () => {
  // Tue Dec 22, 2026 13:48 EST (during RTH)
  const tue1348Est = tsMs('2026-12-22T13:48:00-05:00');
  const monDailyUtcSec = tsSec('2026-12-21T00:00:00Z');
  const tueDailyUtcSec = tsSec('2026-12-22T00:00:00Z');
  const tueDailySimSec = tsSec('2026-12-22T13:30:00Z');
  const prevWeekUtcSec = tsSec('2026-12-14T00:00:00Z');
  const curWeekUtcSec = tsSec('2026-12-21T00:00:00Z');
  const prevMonthUtcSec = tsSec('2026-11-01T00:00:00Z');
  const curMonthUtcSec = tsSec('2026-12-01T00:00:00Z');

  it('matches Robinhood 00:00:00Z daily/weekly/monthly bars to the active ET trading period without shifting back 1 day', () => {
    expect(isTickInCandleBucket(tueDailyUtcSec, 'day', tue1348Est)).toBe(true);
    expect(isTickInCandleBucket(tueDailySimSec, 'day', tue1348Est)).toBe(true);
    expect(isTickInCandleBucket(monDailyUtcSec, 'day', tue1348Est)).toBe(false);

    expect(isTickInCandleBucket(curWeekUtcSec, 'week', tue1348Est)).toBe(true);
    expect(isTickInCandleBucket(prevWeekUtcSec, 'week', tue1348Est)).toBe(false);
    // Holiday-shortened week (MLK Mon 2026-01-19 -> bar stamped Tue 2026-01-20T00:00:00Z) matches Thu 2026-01-22
    expect(
      isTickInCandleBucket(tsSec('2026-01-20T00:00:00Z'), 'week', tsMs('2026-01-22T11:00:00-05:00')),
    ).toBe(true);

    expect(isTickInCandleBucket(curMonthUtcSec, 'month', tue1348Est)).toBe(true);
    expect(isTickInCandleBucket(prevMonthUtcSec, 'month', tue1348Est)).toBe(false);
  });

  it('computes strictly-ascending rollover buckets for day, week, month, and intraday bars', () => {
    // Yesterday's daily bar rolls over to today 00:00:00Z; today's daily bar returns null
    expect(getLiveRolloverBucketSec(monDailyUtcSec, 'day', tue1348Est)).toBe(tueDailyUtcSec);
    expect(getLiveRolloverBucketSec(tueDailyUtcSec, 'day', tue1348Est)).toBeNull();
    expect(getLiveRolloverBucketSec(tsSec('2026-12-21T13:30:00Z'), 'day', tue1348Est)).toBe(
      tueDailyUtcSec,
    );

    // Prior week / prior month roll over cleanly to current week Monday / 1st of month UTC midnight
    expect(getLiveRolloverBucketSec(prevWeekUtcSec, 'week', tue1348Est)).toBe(curWeekUtcSec);
    expect(getLiveRolloverBucketSec(curWeekUtcSec, 'week', tue1348Est)).toBeNull();
    expect(getLiveRolloverBucketSec(prevMonthUtcSec, 'month', tue1348Est)).toBe(curMonthUtcSec);
    expect(getLiveRolloverBucketSec(curMonthUtcSec, 'month', tue1348Est)).toBeNull();

    // Intraday 5minute rollover works identically
    const bar1340 = tsSec('2026-12-22T13:40:00-05:00');
    expect(getLiveRolloverBucketSec(bar1340, '5minute', tue1348Est)).toBe(
      tsSec('2026-12-22T13:45:00-05:00'),
    );
  });
});

describe('computeIntradayVwap — DST transitions, 34k-bar throughput & O(1) incremental tail equivalence', () => {
  it('handles Spring Forward (Mar 8, 2026) and Fall Back (Nov 1, 2026) 20:00 ET session boundaries accurately', () => {
    // Spring Forward: Sun Mar 8, 2026 02:00 EST -> 03:00 EDT (20:00 EDT = Mon Mar 9 00:00 UTC)
    const springBars: CandleBar[] = [
      makeBar(tsSec('2026-03-07T20:00:00-05:00'), 100, 100), // Sun session start (EST)
      makeBar(tsSec('2026-03-08T19:55:00-04:00'), 110, 100), // Still Sun session (EDT, 5m before 20:00 EDT)
      makeBar(tsSec('2026-03-08T20:00:00-04:00'), 200, 100), // Mon session start (20:00 EDT -> resets!)
      makeBar(tsSec('2026-03-08T20:05:00-04:00'), 220, 100),
    ];
    // Keep gap <= 3h by inserting intermediate bars every 2h during Sunday so only session boundary resets
    const denseSpring: CandleBar[] = [];
    for (let t = tsSec('2026-03-07T20:00:00-05:00'); t <= tsSec('2026-03-08T19:00:00-04:00'); t += 3_600) {
      denseSpring.push(makeBar(t, 100, 100));
    }
    denseSpring.push(springBars[1]!, springBars[2]!, springBars[3]!);
    const springVwap = computeIntradayVwap(denseSpring, '5minute');
    const idx2000Spring = denseSpring.length - 2;
    expect(springVwap[idx2000Spring - 1]!.value).toBeLessThan(110); // accumulated with 100s
    expect(springVwap[idx2000Spring]!.value).toBeCloseTo(200, 6); // clean reset at 20:00 EDT!
    expect(springVwap[idx2000Spring + 1]!.value).toBeCloseTo(210, 6);

    // Fall Back: Sun Nov 1, 2026 02:00 EDT -> 01:00 EST (20:00 EST = Mon Nov 2 01:00 UTC)
    const denseFall: CandleBar[] = [];
    for (let t = tsSec('2026-10-31T20:00:00-04:00'); t <= tsSec('2026-11-01T19:00:00-05:00'); t += 3_600) {
      denseFall.push(makeBar(t, 100, 100));
    }
    denseFall.push(
      makeBar(tsSec('2026-11-01T19:55:00-05:00'), 110, 100), // Still Sun session (19:55 EST)
      makeBar(tsSec('2026-11-01T20:00:00-05:00'), 300, 100), // Mon session start (20:00 EST -> resets!)
      makeBar(tsSec('2026-11-01T20:05:00-05:00'), 320, 100),
    );
    const fallVwap = computeIntradayVwap(denseFall, '5minute');
    const idx2000Fall = denseFall.length - 2;
    expect(fallVwap[idx2000Fall - 1]!.value).toBeLessThan(110);
    expect(fallVwap[idx2000Fall]!.value).toBeCloseTo(300, 6); // clean reset at 20:00 EST!
    expect(fallVwap[idx2000Fall + 1]!.value).toBeCloseTo(310, 6);
  });

  it('computes 34,000 continuous 1-minute bars in well under 250ms (O(1) session boundary checks)', () => {
    const startSec = tsSec('2026-06-01T09:30:00-04:00');
    const bars: CandleBar[] = new Array(34_000);
    for (let i = 0; i < 34_000; i++) {
      const px = 500 + Math.sin(i * 0.01) * 5;
      bars[i] = {
        timeSec: startSec + i * 60,
        open: px,
        high: px + 0.5,
        low: px - 0.5,
        close: px + 0.1,
        volume: 100 + (i % 50),
      };
    }
    const t0 = performance.now();
    const res = computeIntradayVwap(bars, 'minute');
    const elapsedMs = performance.now() - t0;
    expect(res).toHaveLength(34_000);
    expect(Number.isFinite(res[33_999]!.value)).toBe(true);
    expect(elapsedMs).toBeLessThan(250);
  });

  it('O(1) incremental tail steps match full-history EMA/SMA/VWAP/RSI/MACD across live mutations and bar rollovers', () => {
    const startSec = tsSec('2026-06-08T09:30:00-04:00');
    const bars: CandleBar[] = Array.from({ length: 80 }, (_, i) => {
      const px = 100 + Math.sin(i * 0.25) * 4 + i * 0.1;
      return {
        timeSec: startSec + i * 300,
        open: px - 0.2,
        high: px + 0.6,
        low: px - 0.5,
        close: px,
        volume: 500 + i * 10,
      };
    });

    const vwapInit = computeIntradayVwapWithTailState(bars, '5minute');
    const ema9Init = computeEmaWithTailState(bars, 9);
    const ema20Init = computeEmaWithTailState(bars, 20);
    const sma50Init = computeSmaWithTailState(bars, 50);
    const rsiInit = computeRsiWithTailState(bars, 14);
    const macdInit = computeMacdWithTailState(bars, 12, 26, 9);

    // 1. In-bucket live tick mutation on last bar (index 79)
    const mutatedLast: CandleBar = {
      ...bars[79]!,
      high: bars[79]!.high + 2.5,
      close: bars[79]!.close + 2.2,
    };
    const barsMutated = [...bars.slice(0, -1), mutatedLast];

    expect(stepVwapTail(vwapInit.penultimateState, mutatedLast).value).toBeCloseTo(
      computeIntradayVwap(barsMutated, '5minute').at(-1)!.value,
      10,
    );
    expect(stepEmaTail(ema9Init.penultimateState, mutatedLast.close).value).toBeCloseTo(
      computeEma(barsMutated, 9).at(-1)!.value,
      10,
    );
    expect(stepEmaTail(ema20Init.penultimateState, mutatedLast.close).value).toBeCloseTo(
      computeEma(barsMutated, 20).at(-1)!.value,
      10,
    );
    expect(stepSmaTail(sma50Init.penultimateState, mutatedLast.close)!).toBeCloseTo(
      computeSma(barsMutated, 50).at(-1)!.value,
      10,
    );
    expect(stepRsiTail(rsiInit.penultimateState!, mutatedLast.close).value).toBeCloseTo(
      computeRsi(barsMutated, 14).at(-1)!.value,
      10,
    );
    const macdMutStep = stepMacdTail(macdInit.penultimateState!, mutatedLast).point;
    const macdMutFull = computeMacd(barsMutated, 12, 26, 9).at(-1)!;
    expect(macdMutStep.macd).toBeCloseTo(macdMutFull.macd, 10);
    expect(macdMutStep.signal).toBeCloseTo(macdMutFull.signal, 10);
    expect(macdMutStep.histogram).toBeCloseTo(macdMutFull.histogram, 10);

    // 2. Bar rollover: finalize mutatedLast (index 79), append brand-new bar (index 80)
    const newBar: CandleBar = {
      timeSec: mutatedLast.timeSec + 300,
      open: mutatedLast.close,
      high: mutatedLast.close + 0.8,
      low: mutatedLast.close - 1.1,
      close: mutatedLast.close - 0.9,
      volume: 120,
    };
    const barsRolled = [...barsMutated, newBar];

    const vwapPenNext = stepVwapTail(vwapInit.penultimateState, mutatedLast).nextState;
    expect(stepVwapTail(vwapPenNext, newBar).value).toBeCloseTo(
      computeIntradayVwap(barsRolled, '5minute').at(-1)!.value,
      10,
    );
    const ema9PenNext = stepEmaTail(ema9Init.penultimateState, mutatedLast.close).nextState;
    expect(stepEmaTail(ema9PenNext, newBar.close).value).toBeCloseTo(
      computeEma(barsRolled, 9).at(-1)!.value,
      10,
    );
    const rsiPenNext = stepRsiTail(rsiInit.penultimateState!, mutatedLast.close).nextState;
    expect(stepRsiTail(rsiPenNext, newBar.close).value).toBeCloseTo(
      computeRsi(barsRolled, 14).at(-1)!.value,
      10,
    );
    const macdPenNext = stepMacdTail(macdInit.penultimateState!, mutatedLast).nextState;
    const macdRollStep = stepMacdTail(macdPenNext, newBar).point;
    const macdRollFull = computeMacd(barsRolled, 12, 26, 9).at(-1)!;
    expect(macdRollStep.macd).toBeCloseTo(macdRollFull.macd, 10);
    expect(macdRollStep.signal).toBeCloseTo(macdRollFull.signal, 10);
    expect(macdRollStep.histogram).toBeCloseTo(macdRollFull.histogram, 10);
  });
});

describe('Round-2 P1 #5: computePreservedLogicalRangeAfterSetData (TosChartTile + MultiChartTile)', () => {
  const makeBarsFrom = (startSec: number, count: number, stepSec = 300): CandleBar[] =>
    Array.from({ length: count }, (_, idx) => makeBar(startSec + idx * stepSec, 100 + idx * 0.1));

  it('shifts pinned-near-live viewport by newBarsLen - prevBarsLen on live append AND background backfill', () => {
    const startSec = 1_700_000_000;
    // Live append (+1 bar) while pinned near live (to = 105 >= 100 - 2)
    const appended = makeBarsFrom(startSec, 101);
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: appended,
        curRange: { from: 0, to: 105 } as LogicalRange,
      }),
    ).toEqual({ from: 1, to: 106 });

    // Background historical backfill (+200 older bars prepended) while pinned near live
    const backfilled = makeBarsFrom(startSec - 200 * 300, 300);
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: backfilled,
        curRange: { from: 10, to: 105 } as LogicalRange,
      }),
    ).toEqual({ from: 210, to: 305 });

    // Bar-count shrink 100 -> 10 while pinned near live: clamps from to -1 (no huge left blank void) and keeps right padding
    const shrunk10 = makeBarsFrom(startSec + 90 * 300, 10);
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: shrunk10,
        curRange: { from: 0, to: 105 } as LogicalRange,
      }),
    ).toEqual({ from: -1, to: 15 });

    // Extreme bar-count shrink 100 -> 1 (with to = 98 >= 100 - 2): clamps to >= 0 (never negative blank screen!) and from >= -1
    const shrunk1 = makeBarsFrom(startSec + 99 * 300, 1);
    const range1 = computePreservedLogicalRangeAfterSetData({
      prevBarsLen: 100,
      prevFirstBarTimeSec: startSec,
      newBars: shrunk1,
      curRange: { from: 0, to: 98 } as LogicalRange,
    });
    expect(range1).toEqual({ from: -1, to: 0 });
    expect(range1!.to).toBeGreaterThanOrEqual(0);
    expect(range1!.from).toBeGreaterThanOrEqual(-1);

    // 100 -> 1 shrink with standard right padding (+6) preserves padding without left void
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: shrunk1,
        curRange: { from: 20, to: 105 } as LogicalRange,
      }),
    ).toEqual({ from: -1, to: 6 });
  });

  it('shifts scrolled-back viewport by prependedCount on background backfill and stays put on live right-edge appends', () => {
    const startSec = 1_700_000_000;
    const scrolledRange = { from: 15, to: 65 } as LogicalRange; // to=65 < 100-2

    // Live append at right edge (0 older bars prepended) -> returns null (viewport stays locked on bars 15..65)
    const liveAppended = makeBarsFrom(startSec, 102);
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: liveAppended,
        curRange: scrolledRange,
      }),
    ).toBeNull();

    // Background backfill prepends 250 older bars before prevFirstBarTimeSec -> shifts both from & to by +250!
    const backfilled = makeBarsFrom(startSec - 250 * 300, 352);
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: backfilled,
        curRange: scrolledRange,
      }),
    ).toEqual({ from: 265, to: 315 });

    // Completely disjoint older dataset (no bar >= prevFirstBarTimeSec) -> returns null (never shifts off-range)
    const disjointOlder = makeBarsFrom(startSec - 500 * 300, 50);
    expect(
      computePreservedLogicalRangeAfterSetData({
        prevBarsLen: 100,
        prevFirstBarTimeSec: startSec,
        newBars: disjointOlder,
        curRange: scrolledRange,
      }),
    ).toBeNull();
  });

  it('wires computePreservedLogicalRangeAfterSetData into both TosChartTile and MultiChartTile', () => {
    const libDir = dirname(fileURLToPath(import.meta.url));
    const tosTileSrc = readFileSync(resolve(libDir, '..', 'components', 'TosChartTile.tsx'), 'utf8');
    const multiTileSrc = readFileSync(resolve(libDir, '..', 'components', 'MultiChartTile.tsx'), 'utf8');
    expect(tosTileSrc).toContain('computePreservedLogicalRangeAfterSetData');
    expect(multiTileSrc).toContain('computePreservedLogicalRangeAfterSetData');
  });

  it('sanitizeCandleBars O(N) fast path returns clean ascending input verbatim and falls back on dirty inputs', () => {
    const clean: CandleBar[] = [
      { timeSec: 1_700_000_000, open: 100, high: 102, low: 99, close: 101, volume: 1000 },
      { timeSec: 1_700_000_060, open: 101, high: 103, low: 100.5, close: 102.5, volume: 0 },
      { timeSec: 1_700_000_120, open: 102.5, high: 102.5, low: 101, close: 101.5, volume: 550 },
    ];
    expect(sanitizeCandleBars(clean)).toBe(clean);

    // Dirty cases: unsorted, duplicate timestamp, fractional timeSec, invalid OHLC bounds, negative volume
    const dirty: CandleBar[] = [
      { timeSec: 1_700_000_120.7, open: 102, high: 100, low: 104, close: 101, volume: -5 },
      { timeSec: 1_700_000_060, open: 100, high: 101, low: 99, close: 100.5, volume: 200 },
      { timeSec: 1_700_000_060, open: 100, high: 103, low: 99, close: 102, volume: 300 },
      { timeSec: 0, open: 100, high: 101, low: 99, close: 100, volume: 10 },
    ];
    const sanitized = sanitizeCandleBars(dirty);
    expect(sanitized).not.toBe(dirty);
    expect(sanitized).toEqual([
      { timeSec: 1_700_000_060, open: 100, high: 103, low: 99, close: 102, volume: 300 },
      { timeSec: 1_700_000_120, open: 102, high: 102, low: 101, close: 101, volume: 0 },
    ]);
  });
});

describe('Eastern Time (America/New_York) chart axis, crosshair & clock formatting', () => {
  it('formats intraday timestamps in 12-hour AM/PM EST (winter) and EDT (summer), including midnight & noon', () => {
    const timeFmt = createEasternChartTimeFormatter({ isInterday: false, secondsVisible: false });
    const timeSecFmt = createEasternChartTimeFormatter({ isInterday: false, secondsVisible: true });
    const tickFmt = createEasternTickMarkFormatter({ isInterday: false, secondsVisible: false });
    const tickSecFmt = createEasternTickMarkFormatter({ isInterday: false, secondsVisible: true });

    // Winter EST (UTC-5): 2026-12-23 14:30:00Z = 9:30:00 AM EST
    const estOpen = tsSec('2026-12-23T14:30:00Z') as Time;
    expect(timeFmt(estOpen)).toBe("Dec 23 '26 9:30 AM EST");
    expect(timeSecFmt(estOpen)).toBe("Dec 23 '26 9:30:00 AM EST");
    expect(tickFmt(estOpen, 3 as TickMarkType, 'en-US')).toBe('9:30 AM');
    expect(tickFmt(estOpen, 2 as TickMarkType, 'en-US')).toBe('Dec 23');
    expect(tickFmt(estOpen, 1 as TickMarkType, 'en-US')).toBe('Dec');
    expect(tickFmt(estOpen, 0 as TickMarkType, 'en-US')).toBe('2026');
    expect(getEasternTzAbbrev(tsMs('2026-12-23T14:30:00Z'))).toBe('EST');

    // Noon EST: 2026-12-23 17:00:00Z = 12:00:00 PM EST
    const estNoon = tsSec('2026-12-23T17:00:00Z') as Time;
    expect(timeFmt(estNoon)).toBe("Dec 23 '26 12:00 PM EST");
    expect(tickFmt(estNoon, 3 as TickMarkType, 'en-US')).toBe('12:00 PM');

    // Winter EST 15s tick: 2026-12-23 20:55:15Z = 3:55:15 PM EST
    const estClose15s = tsSec('2026-12-23T20:55:15Z') as Time;
    expect(timeSecFmt(estClose15s)).toBe("Dec 23 '26 3:55:15 PM EST");
    expect(tickSecFmt(estClose15s, 4 as TickMarkType, 'en-US')).toBe('3:55:15 PM');
    expect(tickSecFmt(estClose15s, 3 as TickMarkType, 'en-US')).toBe('3:55:15 PM');

    // Midnight EST: 2026-12-24 05:00:00Z = 12:00:00 AM EST -> true ET day boundary on Time tick!
    const estMidnight = tsSec('2026-12-24T05:00:00Z') as Time;
    expect(timeFmt(estMidnight)).toBe("Dec 24 '26 12:00 AM EST");
    expect(tickFmt(estMidnight, 3 as TickMarkType, 'en-US')).toBe('Dec 24');
    expect(formatClockTime(tsMs('2026-12-24T05:00:05Z'))).toBe('12:00:05 AM');

    // True ET month & year midnights render the new ET month/year
    expect(tickFmt(tsSec('2026-12-01T05:00:00Z') as Time, 3 as TickMarkType, 'en-US')).toBe('Dec 1');
    expect(tickFmt(tsSec('2027-01-01T05:00:00Z') as Time, 3 as TickMarkType, 'en-US')).toBe('2027');

    // UTC midnight during winter EST: 2026-12-24 00:00:00Z = Dec 23 7:00 PM EST
    // Must NOT render bare ending day/month/year divider — keeps date + evening clock hour!
    const utcMidnightEst = tsSec('2026-12-24T00:00:00Z') as Time;
    expect(timeFmt(utcMidnightEst)).toBe("Dec 23 '26 7:00 PM EST");
    expect(tickFmt(utcMidnightEst, 2 as TickMarkType, 'en-US')).toBe('Dec 23 7PM');
    expect(tickFmt(utcMidnightEst, 3 as TickMarkType, 'en-US')).toBe('7:00 PM');
    expect(tickFmt(tsSec('2026-12-01T00:00:00Z') as Time, 1 as TickMarkType, 'en-US')).toBe('Nov 30 7PM');
    expect(tickFmt(tsSec('2027-01-01T00:00:00Z') as Time, 0 as TickMarkType, 'en-US')).toBe('Dec 31 7PM');

    // Summer EDT (UTC-4): 2026-06-08 13:30:00Z = 9:30:00 AM EDT
    const edtOpen = tsSec('2026-06-08T13:30:00Z') as Time;
    expect(timeFmt(edtOpen)).toBe("Jun 8 '26 9:30 AM EDT");
    expect(tickFmt(edtOpen, 3 as TickMarkType, 'en-US')).toBe('9:30 AM');
    expect(getEasternTzAbbrev(tsMs('2026-06-08T13:30:00Z'))).toBe('EDT');
    expect(formatClockTime(tsMs('2026-06-08T13:30:45Z'))).toBe('9:30:45 AM');

    // Intraday tickMarkMaxCharacterLength reserves space for AM/PM + evening labels
    expect(
      getEasternChartTimeOptions({ isInterday: false, secondsVisible: false }).timeScale
        .tickMarkMaxCharacterLength,
    ).toBe(11);
  });

  it('getYtdStartTimeSec preserves Jan-1 UTC-midnight interday bars and excludes Dec 31 prior-year evening intraday bars', () => {
    // Interday weekly/monthly bar on Jan 1 00:00:00Z stays in the SAME year (never shifts back to prior year)
    expect(getYtdStartTimeSec(tsSec('2029-01-01T00:00:00Z'), true)).toBe(
      tsSec('2029-01-01T00:00:00Z'),
    );
    // Intraday bar in 2026 starts YTD at Jan 1 12:00:00 AM EST (05:00:00Z), excluding Dec 31 7:00 PM EST (00:00:00Z)
    const ytd2026Intraday = getYtdStartTimeSec(tsSec('2026-12-23T14:30:00Z'), false);
    expect(ytd2026Intraday).toBe(tsSec('2026-01-01T05:00:00Z'));
    expect(tsSec('2026-01-01T00:00:00Z')).toBeLessThan(ytd2026Intraday); // Dec 31 2025 7:00 PM EST excluded
    expect(tsSec('2026-01-01T05:00:00Z')).toBe(ytd2026Intraday); // Jan 1 2026 12:00 AM EST included
  });

  it('preserves UTC-midnight daily/weekly/monthly bar dates without shifting back 1 day in Eastern Time', () => {
    const opts = getEasternChartTimeOptions({ isInterday: true, secondsVisible: false });
    expect(opts.timeScale.timeVisible).toBe(false);

    // Robinhood daily bar for Dec 23, 2026 arrives at 2026-12-23T00:00:00Z -> MUST remain Dec 23, NOT Dec 22!
    const dailyBar = tsSec('2026-12-23T00:00:00Z') as Time;
    expect(opts.localization.timeFormatter(dailyBar)).toBe('Dec 23, 2026');
    expect(opts.timeScale.tickMarkFormatter(dailyBar, 2 as TickMarkType, 'en-US')).toBe('23');
    expect(opts.timeScale.tickMarkFormatter(dailyBar, 1 as TickMarkType, 'en-US')).toBe('Dec');
    expect(opts.timeScale.tickMarkFormatter(dailyBar, 0 as TickMarkType, 'en-US')).toBe('2026');

    // BusinessDay and ISO string fallbacks
    expect(opts.localization.timeFormatter({ year: 2026, month: 12, day: 23 })).toBe('Dec 23, 2026');
    expect(opts.localization.timeFormatter('2026-12-23')).toBe('Dec 23, 2026');
  });

  it('wires getEasternChartTimeOptions into all three chart components (MultiChartTile, TosChartTile, ChartCanvas)', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of ['MultiChartTile.tsx', 'TosChartTile.tsx', 'ChartCanvas.tsx']) {
      const src = readFileSync(resolve(here, '../components', file), 'utf8');
      expect(src).toContain('getEasternChartTimeOptions');
      expect(src).toContain('localization:');
    }
  });
});
