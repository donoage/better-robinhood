import { describe, expect, it } from 'vitest';
import type { CandleBar } from './chartsAndAnalytics';
import {
  computeBollingerBands,
  computeEstimatedCvd,
  computeFlowHeatmapBuckets,
  computeHeikinAshi,
} from './chartIndicators';

function makeBar(
  timeSec: number,
  open: number,
  high: number,
  low: number,
  close: number,
  volume = 1000,
): CandleBar {
  return { timeSec, open, high, low, close, volume };
}

describe('computeHeikinAshi', () => {
  it('returns empty array for empty input', () => {
    expect(computeHeikinAshi([])).toEqual([]);
  });

  it('computes exact Heikin-Ashi OHLC values and preserves timeSec and volume', () => {
    const bars: CandleBar[] = [
      makeBar(1_700_000_000, 100, 110, 95, 105, 500),
      makeBar(1_700_000_060, 105, 115, 102, 112, 800),
      makeBar(1_700_000_120, 112, 114, 98, 100, 1200),
    ];

    const ha = computeHeikinAshi(bars);
    expect(ha).toHaveLength(3);

    // Bar 0: haClose = (100+110+95+105)/4 = 102.5, haOpen = (100+105)/2 = 102.5
    expect(ha[0]).toEqual({
      timeSec: 1_700_000_000,
      open: 102.5,
      high: 110,
      low: 95,
      close: 102.5,
      volume: 500,
    });

    // Bar 1: haClose = (105+115+102+112)/4 = 108.5, haOpen = (102.5+102.5)/2 = 102.5
    expect(ha[1]).toEqual({
      timeSec: 1_700_000_060,
      open: 102.5,
      high: 115,
      low: 102,
      close: 108.5,
      volume: 800,
    });

    // Bar 2: haClose = (112+114+98+100)/4 = 106, haOpen = (102.5+108.5)/2 = 105.5
    expect(ha[2]).toEqual({
      timeSec: 1_700_000_120,
      open: 105.5,
      high: 114,
      low: 98,
      close: 106,
      volume: 1200,
    });
  });

  it('enforces haHigh >= max(high, haOpen, haClose) and haLow <= min(low, haOpen, haClose)', () => {
    const bars: CandleBar[] = [
      makeBar(100, 100, 102, 99, 101, 10),
      makeBar(160, 120, 121, 119, 120, 10), // gap up so haOpen (~100.5) < bar.low (119)
    ];

    const ha = computeHeikinAshi(bars);
    expect(ha[1]!.low).toBe(ha[1]!.open);
    expect(ha[1]!.low).toBeLessThan(bars[1]!.low);
    expect(ha[1]!.high).toBe(121);
  });
});

describe('computeBollingerBands', () => {
  it('returns empty bands when bars.length < period or invalid args', () => {
    const bars = [makeBar(100, 10, 11, 9, 10), makeBar(160, 10, 11, 9, 11)];
    expect(computeBollingerBands(bars, 20, 2)).toEqual({ upper: [], middle: [], lower: [] });
    expect(computeBollingerBands(bars, 0, 2)).toEqual({ upper: [], middle: [], lower: [] });
    expect(computeBollingerBands(bars, 2, -1)).toEqual({ upper: [], middle: [], lower: [] });
  });

  it('computes exact SMA middle and population standard deviation upper/lower bands', () => {
    // Closes: 10, 12, 14, 16 -> window 3:
    // idx 2: [10,12,14] mean=12, variance=(4+0+4)/3 = 8/3, std=sqrt(8/3)
    // idx 3: [12,14,16] mean=14, std=sqrt(8/3)
    const bars = [
      makeBar(100, 10, 10, 10, 10),
      makeBar(160, 12, 12, 12, 12),
      makeBar(220, 14, 14, 14, 14),
      makeBar(280, 16, 16, 16, 16),
    ];

    const res = computeBollingerBands(bars, 3, 2);
    const expectedStd = Math.sqrt(8 / 3);

    expect(res.middle).toHaveLength(2);
    expect(res.middle[0]).toEqual({ timeSec: 220, value: 12 });
    expect(res.upper[0]!.value).toBeCloseTo(12 + 2 * expectedStd, 10);
    expect(res.lower[0]!.value).toBeCloseTo(12 - 2 * expectedStd, 10);

    expect(res.middle[1]).toEqual({ timeSec: 280, value: 14 });
    expect(res.upper[1]!.value).toBeCloseTo(14 + 2 * expectedStd, 10);
    expect(res.lower[1]!.value).toBeCloseTo(14 - 2 * expectedStd, 10);
  });

  it('remains numerically stable on high-price flat and narrow-range series (e.g. SPX ~6000)', () => {
    const bars: CandleBar[] = [];
    for (let i = 0; i < 25; i++) {
      const price = 6000 + (i % 2 === 0 ? 0.05 : -0.05);
      bars.push(makeBar(1000 + i * 60, price, price, price, price));
    }
    const res = computeBollingerBands(bars, 20, 2);
    expect(res.middle).toHaveLength(6);
    for (let i = 0; i < res.middle.length; i++) {
      expect(res.middle[i]!.value).toBeCloseTo(6000, 10);
      expect(res.upper[i]!.value).toBeCloseTo(6000.1, 10);
      expect(res.lower[i]!.value).toBeCloseTo(5999.9, 10);
    }
  });
});

describe('computeEstimatedCvd', () => {
  it('returns empty structure for empty bars', () => {
    expect(computeEstimatedCvd([])).toEqual({
      cvd: [],
      signal: [],
      barDeltas: [],
      lastValue: 0,
    });
  });

  it('computes OHLCV buying/selling pressure delta, high===low fallback, cumulative CVD, and EMA signal', () => {
    const bars: CandleBar[] = [
      // Full buy: close === high => delta = +1000
      makeBar(100, 100, 110, 100, 110, 1000),
      // Full sell: close === low => delta = -600
      makeBar(160, 110, 110, 100, 100, 600),
      // Midpoint doji: close === (high+low)/2 => delta = 0
      makeBar(220, 105, 110, 100, 105, 500),
      // Flat bar higher than prevClose (106 > 105) => delta = +400
      makeBar(280, 106, 106, 106, 106, 400),
      // Flat bar equal to prevClose (106 === 106) => delta = 0
      makeBar(340, 106, 106, 106, 106, 400),
      // Flat bar lower than prevClose (104 < 106) => delta = -300
      makeBar(400, 104, 104, 104, 104, 300),
    ];

    const res = computeEstimatedCvd(bars, 3);
    expect(res.barDeltas).toEqual([1000, -600, 0, 400, 0, -300]);
    expect(res.cvd.map((p) => p.value)).toEqual([1000, 400, 400, 800, 800, 500]);
    expect(res.lastValue).toBe(500);

    // EMA(3): k = 2 / 4 = 0.5
    // [1000, 700, 550, 675, 737.5, 618.75]
    expect(res.signal.map((p) => p.value)).toEqual([1000, 700, 550, 675, 737.5, 618.75]);
  });

  it('assigns zero delta to a flat initial bar (no prevClose)', () => {
    const res = computeEstimatedCvd([makeBar(100, 50, 50, 50, 50, 200)]);
    expect(res.barDeltas).toEqual([0]);
    expect(res.lastValue).toBe(0);
  });
});

describe('computeFlowHeatmapBuckets', () => {
  it('returns empty array for empty or zero-volume bars', () => {
    expect(computeFlowHeatmapBuckets([])).toEqual([]);
    expect(computeFlowHeatmapBuckets([makeBar(100, 100, 101, 99, 100, 0)])).toEqual([]);
  });

  it('buckets latest intraday session bars, conserves volume, computes net notional, and sorts descending', () => {
    const day1Start = Math.floor(Date.parse('2026-12-22T15:00:00Z') / 1000);
    const day2Start = Math.floor(Date.parse('2026-12-23T15:00:00Z') / 1000);

    const bars: CandleBar[] = [
      // Prior day bar (should be excluded since intraday bars span multiple ET days)
      makeBar(day1Start, 90, 91, 89, 91, 9999),
      makeBar(day1Start + 300, 91, 92, 90, 92, 9999),
      // Latest day bars
      // Close 100 (full buy): delta = +1000, notional = +100_000
      makeBar(day2Start, 99, 100, 98, 100, 1000),
      // Close 100.2 (buckets to 100 with step=1; full sell): delta = -400, notional = -40_080
      makeBar(day2Start + 300, 101, 102.2, 100.2, 100.2, 400),
      // Close 105 (full buy): delta = +500, notional = +52_500
      makeBar(day2Start + 600, 104, 105, 103, 105, 500),
    ];

    const buckets = computeFlowHeatmapBuckets(bars, { bucketStepDollars: 1 });
    expect(buckets.map((b) => b.priceDollars)).toEqual([105, 100]);

    const b105 = buckets[0]!;
    expect(b105.buyVolume).toBeCloseTo(500, 8);
    expect(b105.sellVolume).toBeCloseTo(0, 8);
    expect(b105.totalVolume).toBe(500);
    expect(b105.netNotionalDollars).toBeCloseTo(52_500, 6);

    const b100 = buckets[1]!;
    expect(b100.buyVolume).toBeCloseTo(1000, 8);
    expect(b100.sellVolume).toBeCloseTo(400, 8);
    expect(b100.totalVolume).toBe(1400);
    expect(b100.netNotionalDollars).toBeCloseTo(100_000 - 40_080, 6);
  });

  it('auto-selects clean price steps ($0.50, $1, $2, $5, $10, $25) from price range', () => {
    const t0 = Math.floor(Date.parse('2026-12-23T15:00:00Z') / 1000);

    // Range $3 with bucketCount 12 => ideal 0.25 => $0.50
    const narrow = computeFlowHeatmapBuckets([
      makeBar(t0, 100, 100.6, 99.6, 100.4, 100),
      makeBar(t0 + 60, 103, 103.5, 102.5, 103.4, 100),
    ]);
    expect(narrow.map((b) => b.priceDollars)).toEqual([103.5, 100.5]);

    // Range $100 with bucketCount 12 => ideal 8.33 => $10
    const wide = computeFlowHeatmapBuckets([
      makeBar(t0, 500, 505, 495, 504, 100),
      makeBar(t0 + 60, 600, 605, 595, 604, 100),
    ]);
    expect(wide.map((b) => b.priceDollars)).toEqual([600, 500]);

    // Range $240 with bucketCount 12 => ideal 20 => $25
    const veryWide = computeFlowHeatmapBuckets([
      makeBar(t0, 5000, 5010, 4990, 5010, 100),
      makeBar(t0 + 60, 5240, 5255, 5230, 5250, 100),
    ]);
    expect(veryWide.map((b) => b.priceDollars)).toEqual([5250, 5000]);
  });

  it('retains all bars when given daily bars instead of collapsing to a single bar', () => {
    const day0 = Math.floor(Date.parse('2026-12-18T21:00:00Z') / 1000);
    const dailyBars: CandleBar[] = [
      makeBar(day0, 100, 102, 99, 102, 500),
      makeBar(day0 + 86_400, 102, 106, 101, 106, 500),
      makeBar(day0 + 172_800, 106, 110, 105, 110, 500),
    ];

    const buckets = computeFlowHeatmapBuckets(dailyBars, { bucketStepDollars: 2 });
    expect(buckets.map((b) => b.priceDollars)).toEqual([110, 106, 102]);
  });
});
