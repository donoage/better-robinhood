import { describe, expect, it } from 'vitest';
import type { IRange, LogicalRange, Time } from 'lightweight-charts';
import { computeIntradayVwap, type CandleBar } from './chartsAndAnalytics';
import {
  canMutateLiveCandle,
  computeSyncedLogicalRange,
  EXCLUDE_FROM_PRICE_AUTOSCALE,
  getLiveRolloverBucketSec,
  isTickInCandleBucket,
  sanitizeTickerSymbol,
} from './chartUtils';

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
