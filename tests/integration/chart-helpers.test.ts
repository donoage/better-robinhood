import { describe, expect, it } from 'vitest';
import { ChartIntervalSchema } from '@better-robinhood/shared';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import { computeHistoricalStartIso } from '../../packages/server/src/mcp/officialMcpClient';
import {
  canMutateLiveCandle,
  computeSessionReferenceOpen,
  isTickInCandleBucket,
} from '../../packages/web/src/components/MultiChartTile';
import {
  aggregateTo12HourBars,
  computeIntradayVwap,
  computeMacd,
  computeRsi,
  computeSma,
  estimateOptionPopPct,
  type CandleBar,
} from '../../packages/web/src/lib/chartsAndAnalytics';

function bar(iso: string, open: number, close: number): CandleBar {
  return {
    timeSec: Math.floor(Date.parse(iso) / 1000),
    open,
    high: Math.max(open, close) + 0.5,
    low: Math.min(open, close) - 0.5,
    close,
    volume: 1000,
  };
}

describe('MultiChartTile session mutation & %chg reference helpers', () => {
  it('gates live candle mutation on RTH for bounds=regular, interval=day, and cash indexes', () => {
    // Mon 2026-12-14 11:00 ET (16:00 UTC) -> RTH open
    const rthOpenMs = Date.UTC(2026, 11, 14, 16, 0, 0);
    // Mon 2026-12-14 18:30 ET (23:30 UTC) -> After-hours (RTH closed, EXT & 24_5 open)
    const afterHoursMs = Date.UTC(2026, 11, 14, 23, 30, 0);
    // Mon 2026-12-14 21:30 ET (Tue 02:30 UTC) -> Overnight (RTH & EXT closed, 24_5 open)
    const overnightMs = Date.UTC(2026, 11, 15, 2, 30, 0);
    // Sat 2026-12-12 14:00 ET (19:00 UTC) -> Weekend (all closed)
    const weekendMs = Date.UTC(2026, 11, 12, 19, 0, 0);
    // Fri 2026-12-25 11:00 ET (16:00 UTC) -> Christmas Holiday (all closed)
    const holidayMs = Date.UTC(2026, 11, 25, 16, 0, 0);

    // RTH open allows all intervals/bounds
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', rthOpenMs)).toBe(true);
    expect(canMutateLiveCandle('SPY', 'day', '24_5', rthOpenMs)).toBe(true);
    expect(canMutateLiveCandle('SPX', '5minute', '24_5', rthOpenMs)).toBe(true);

    // After-hours blocks regular bounds, daily bars, and cash indexes, but allows extended & 24_5 equities
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', afterHoursMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', 'day', 'extended', afterHoursMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', 'day', '24_5', afterHoursMs)).toBe(false);
    expect(canMutateLiveCandle('SPX', '5minute', 'extended', afterHoursMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', 'extended', afterHoursMs)).toBe(true);
    expect(canMutateLiveCandle('SPY', '5minute', '24_5', afterHoursMs)).toBe(true);

    // Overnight blocks regular & extended, allows 24_5 equities
    expect(canMutateLiveCandle('SPY', '5minute', 'regular', overnightMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', 'extended', overnightMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', '24_5', overnightMs)).toBe(true);

    // Weekend & Market Holiday block everything
    expect(canMutateLiveCandle('SPY', '5minute', '24_5', weekendMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', 'extended', weekendMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', '24_5', holidayMs)).toBe(false);
    expect(canMutateLiveCandle('SPY', '5minute', 'extended', holidayMs)).toBe(false);

    // EXTENDED_CURB (SPX Cboe GTH overnight 21:30 ET & Curb 16:30 ET) MUST NOT treat SPX cash index as RTH-open,
    // while GTH-eligible SPX option contracts with bounds='24_5' remain live-updatable
    const spxCurbMs = Date.UTC(2026, 11, 14, 21, 30, 0); // Mon 16:30 ET (Curb -> EXTENDED_CURB)
    expect(canMutateLiveCandle('SPX', '5minute', 'regular', spxCurbMs)).toBe(false);
    expect(canMutateLiveCandle('SPX', 'day', 'regular', spxCurbMs)).toBe(false);
    expect(canMutateLiveCandle('SPX', '5minute', '24_5', overnightMs)).toBe(false);
    expect(canMutateLiveCandle('SPX', '5minute', 'regular', overnightMs)).toBe(false);
    expect(canMutateLiveCandle('SPX', '5minute', '24_5', overnightMs, true)).toBe(true);
    expect(canMutateLiveCandle('SPX', '5minute', 'regular', overnightMs, true)).toBe(false);
  });

  it('isTickInCandleBucket guards against cross-bucket wick mutation across 5m, 09:30-aligned 1h, 12h, and daily bars', () => {
    const bar5mStartSec = Math.floor(Date.parse('2026-12-14T15:30:00Z') / 1000);
    expect(isTickInCandleBucket(bar5mStartSec, '5minute', bar5mStartSec * 1000)).toBe(true);
    expect(isTickInCandleBucket(bar5mStartSec, '5minute', (bar5mStartSec + 299) * 1000)).toBe(true);
    // Crossed into next 5m bucket -> must NOT mutate prior bar!
    expect(isTickInCandleBucket(bar5mStartSec, '5minute', (bar5mStartSec + 300) * 1000)).toBe(false);
    expect(isTickInCandleBucket(bar5mStartSec, '5minute', (bar5mStartSec - 1) * 1000)).toBe(false);

    // 09:30 ET-aligned hourly bar (14:30Z -> covers [14:30Z, 15:30Z))
    const bar1hStartSec = Math.floor(Date.parse('2026-12-14T14:30:00Z') / 1000);
    expect(isTickInCandleBucket(bar1hStartSec, 'hour', Date.parse('2026-12-14T15:15:00Z'))).toBe(true);
    expect(isTickInCandleBucket(bar1hStartSec, 'hour', Date.parse('2026-12-14T15:30:00Z'))).toBe(false);

    // 12h override on 4hour source interval
    const bar12hStartSec = Math.floor(Date.parse('2026-12-14T12:00:00Z') / 1000);
    expect(
      isTickInCandleBucket(bar12hStartSec, '4hour', Date.parse('2026-12-14T20:00:00Z'), 12 * 3_600),
    ).toBe(true);
    expect(
      isTickInCandleBucket(bar12hStartSec, '4hour', Date.parse('2026-12-15T00:00:00Z'), 12 * 3_600),
    ).toBe(false);
    // Daily bars match same ET calendar day and reject prior day's bar
    expect(isTickInCandleBucket(bar5mStartSec, 'day', Date.parse('2026-12-14T19:00:00Z'))).toBe(true);
    expect(isTickInCandleBucket(bar5mStartSec, 'day', Date.parse('2026-12-15T15:00:00Z'))).toBe(false);
  });

  it('computes intraday %chg reference from prior ET session close instead of multi-day-old firstBar.open', () => {
    const multiDayBars: CandleBar[] = [
      // Fri 2026-12-11 (3 days ago)
      bar('2026-12-11T14:30:00Z', 580.0, 582.0),
      bar('2026-12-11T20:55:00Z', 589.0, 590.5),
      // Mon 2026-12-14 (yesterday ET)
      bar('2026-12-14T14:30:00Z', 591.0, 593.0),
      bar('2026-12-14T20:55:00Z', 595.0, 596.25),
      // Tue 2026-12-15 (today ET)
      bar('2026-12-15T14:30:00Z', 597.0, 598.0),
      bar('2026-12-15T15:00:00Z', 598.0, 599.5),
    ];

    // Multi-day intraday must use prior ET session's last bar close (596.25), NOT 3-day-old 580.0!
    expect(computeSessionReferenceOpen(multiDayBars, '5minute')).toBe(596.25);
    expect(computeSessionReferenceOpen(multiDayBars, '15minute')).toBe(596.25);
    expect(computeSessionReferenceOpen(multiDayBars, 'hour')).toBe(596.25);

    // Single-session intraday falls back to first bar open
    const singleDayBars: CandleBar[] = [
      bar('2026-12-15T14:30:00Z', 597.0, 598.0),
      bar('2026-12-15T14:35:00Z', 598.0, 599.5),
    ];
    expect(computeSessionReferenceOpen(singleDayBars, '5minute')).toBe(597.0);

    // Daily interval uses second-to-last bar close (or first bar open when only 1 bar)
    const dailyBars: CandleBar[] = [
      bar('2026-12-14T14:30:00Z', 591.0, 596.25),
      bar('2026-12-15T14:30:00Z', 597.0, 599.5),
    ];
    expect(computeSessionReferenceOpen(dailyBars, 'day')).toBe(596.25);
    expect(computeSessionReferenceOpen([dailyBars[1]!], 'day')).toBe(597.0);
    expect(computeSessionReferenceOpen([], '5minute')).toBeNull();
  });

  it('estimateOptionPopPct treats high IV (> 3.0 = > 300%) continuously as a decimal fraction without collapsing to 5%', () => {
    // 0DTE $105 call at spot $100 with mid $2.36 (breakeven $107.36) on either side of IV = 3.0
    const popAt290 = estimateOptionPopPct({
      optionType: 'call',
      action: 'BTO',
      spotDollars: 100,
      breakevenDollars: 107.36,
      iv: 2.9,
      dte: 0,
    });
    const popAt350 = estimateOptionPopPct({
      optionType: 'call',
      action: 'BTO',
      spotDollars: 100,
      breakevenDollars: 107.36,
      iv: 3.5,
      dte: 0,
    });
    const shortPopAt350 = estimateOptionPopPct({
      optionType: 'call',
      action: 'STO',
      spotDollars: 100,
      breakevenDollars: 107.36,
      iv: 3.5,
      dte: 0,
    });

    expect(popAt290).not.toBeNull();
    expect(popAt350).not.toBeNull();
    expect(shortPopAt350).not.toBeNull();
    // Previously IV=3.5 divided by 100 -> 0.035 -> clamped to 0.05 -> BTO POP collapsed to 1% (STO 99%)
    expect(popAt290!).toBeGreaterThanOrEqual(15);
    expect(popAt290!).toBeLessThanOrEqual(35);
    expect(popAt350!).toBeGreaterThanOrEqual(20);
    expect(popAt350!).toBeLessThanOrEqual(35);
    expect(popAt350!).toBeGreaterThanOrEqual(popAt290!);
    expect(shortPopAt350!).toBe(100 - popAt350!);
  });
});

function seqBars(closes: readonly number[], stepSec = 3600, startSec = 1_700_000_000): CandleBar[] {
  return closes.map((close, idx) => ({
    timeSec: startSec + idx * stepSec,
    open: close,
    high: close + 1,
    low: Math.max(0.01, close - 1),
    close,
    volume: 1000 + idx * 10,
  }));
}

describe('Chart analytics indicators & 12h aggregation', () => {
  it('ChartIntervalSchema & computeHistoricalStartIso support 4hour, week, and month lookbacks', () => {
    expect(ChartIntervalSchema.parse('4hour')).toBe('4hour');
    expect(ChartIntervalSchema.parse('week')).toBe('week');
    expect(ChartIntervalSchema.parse('month')).toBe('month');

    const nowMs = Date.UTC(2026, 11, 14, 16, 0, 0);
    const start4h = Date.parse(computeHistoricalStartIso(nowMs, '4hour', 'regular'));
    const startWeek = Date.parse(computeHistoricalStartIso(nowMs, 'week', 'regular'));
    const startMonth = Date.parse(computeHistoricalStartIso(nowMs, 'month', 'regular'));

    expect(Math.round((nowMs - start4h) / 86_400_000)).toBe(120);
    expect(Math.round((nowMs - startWeek) / 86_400_000)).toBe(1095);
    expect(Math.round((nowMs - startMonth) / 86_400_000)).toBe(3650);
  });

  it('computeSma computes exact rolling averages and handles edge cases', () => {
    const bars = seqBars([10, 20, 30, 40, 50]);

    const sma3 = computeSma(bars, 3);
    expect(sma3).toEqual([
      { timeSec: bars[2]!.timeSec, value: 20 },
      { timeSec: bars[3]!.timeSec, value: 30 },
      { timeSec: bars[4]!.timeSec, value: 40 },
    ]);

    const sma1 = computeSma(bars, 1);
    expect(sma1).toHaveLength(5);
    expect(sma1.map((p) => p.value)).toEqual([10, 20, 30, 40, 50]);

    expect(computeSma([], 3)).toEqual([]);
    expect(computeSma(bars, 0)).toEqual([]);
    expect(computeSma(bars, -5)).toEqual([]);
    expect(computeSma(bars, 6)).toEqual([]);
    expect(computeSma(bars, Number.NaN)).toEqual([]);
  });

  it('computeRsi computes Wilder smoothed RSI for flat, rising, falling, mixed, and edge cases', () => {
    // Flat series -> neutral 50
    const flatBars = seqBars(Array.from({ length: 20 }, () => 100));
    const flatRsi = computeRsi(flatBars, 14);
    expect(flatRsi).toHaveLength(6); // 20 - 14 warmup bars skipped
    expect(flatRsi[0]!.timeSec).toBe(flatBars[14]!.timeSec);
    for (const pt of flatRsi) {
      expect(pt.value).toBe(50);
    }

    // Strictly rising series -> 100
    const risingBars = seqBars(Array.from({ length: 20 }, (_, i) => 100 + i));
    const risingRsi = computeRsi(risingBars, 14);
    expect(risingRsi).toHaveLength(6);
    for (const pt of risingRsi) {
      expect(pt.value).toBe(100);
    }

    // Strictly falling series -> 0
    const fallingBars = seqBars(Array.from({ length: 20 }, (_, i) => 200 - i));
    const fallingRsi = computeRsi(fallingBars, 14);
    expect(fallingRsi).toHaveLength(6);
    for (const pt of fallingRsi) {
      expect(pt.value).toBe(0);
    }

    // Exact Wilder smoothing verification (period = 3)
    const mixedBars = seqBars([10, 12, 11, 13, 12, 15]);
    const mixedRsi = computeRsi(mixedBars, 3);
    expect(mixedRsi).toHaveLength(3);
    expect(mixedRsi[0]!.timeSec).toBe(mixedBars[3]!.timeSec);
    expect(mixedRsi[0]!.value).toBeCloseTo(80, 10);
    expect(mixedRsi[1]!.value).toBeCloseTo(100 - 100 / (1 + 8 / 5), 10);
    expect(mixedRsi[2]!.value).toBeCloseTo(100 - 100 / (1 + 43 / 10), 10);

    // Every emitted RSI stays clamped in [0, 100]
    for (const pt of mixedRsi) {
      expect(pt.value).toBeGreaterThanOrEqual(0);
      expect(pt.value).toBeLessThanOrEqual(100);
    }

    // Edge cases
    expect(computeRsi([], 14)).toEqual([]);
    expect(computeRsi(seqBars([10, 11, 12]), 3)).toEqual([]); // length === period -> insufficient deltas
    expect(computeRsi(mixedBars, 0)).toEqual([]);
    expect(computeRsi(mixedBars, -2)).toEqual([]);
  });

  it('computeMacd computes accurate MACD, signal, and histogram across regimes and edge cases', () => {
    // Flat series -> all zeros
    const flatBars = seqBars(Array.from({ length: 50 }, () => 250));
    const flatMacd = computeMacd(flatBars);
    expect(flatMacd).toHaveLength(50 - (26 + 9 - 2));
    expect(flatMacd[0]!.timeSec).toBe(flatBars[33]!.timeSec);
    for (const pt of flatMacd) {
      expect(pt.macd).toBeCloseTo(0, 10);
      expect(pt.signal).toBeCloseTo(0, 10);
      expect(pt.histogram).toBeCloseTo(0, 10);
    }

    // Linear ramp close[i] = 100 + i -> SMA-seeded EMA lag is (p - 1)/2, so MACD === (26 - 12)/2 === 7 exactly
    const linearBars = seqBars(Array.from({ length: 50 }, (_, i) => 100 + i));
    const linearMacd = computeMacd(linearBars, 12, 26, 9);
    expect(linearMacd).toHaveLength(17);
    for (const pt of linearMacd) {
      expect(pt.macd).toBeCloseTo(7, 10);
      expect(pt.signal).toBeCloseTo(7, 10);
      expect(pt.histogram).toBeCloseTo(0, 10);
    }

    // Accelerating uptrend -> positive MACD & positive histogram
    const accelBars = seqBars(Array.from({ length: 50 }, (_, i) => 100 + 0.05 * i * i));
    const accelMacd = computeMacd(accelBars, 12, 26, 9);
    expect(accelMacd).toHaveLength(17);
    for (const pt of accelMacd) {
      expect(pt.macd).toBeGreaterThan(0);
      expect(pt.signal).toBeGreaterThan(0);
      expect(pt.histogram).toBeGreaterThan(0);
      expect(pt.histogram).toBeCloseTo(pt.macd - pt.signal, 10);
    }

    // Linear downtrend -> negative MACD & negative signal
    const downBars = seqBars(Array.from({ length: 50 }, (_, i) => 500 - 2 * i));
    const downMacd = computeMacd(downBars, 12, 26, 9);
    for (const pt of downMacd) {
      expect(pt.macd).toBeCloseTo(-14, 10);
      expect(pt.signal).toBeCloseTo(-14, 10);
      expect(pt.histogram).toBeCloseTo(0, 10);
    }

    // Edge cases
    expect(computeMacd([], 12, 26, 9)).toEqual([]);
    expect(computeMacd(seqBars(Array.from({ length: 33 }, (_, i) => 100 + i)), 12, 26, 9)).toEqual([]);
    expect(computeMacd(linearBars, 26, 12, 9)).toEqual([]);
    expect(computeMacd(linearBars, 12, 12, 9)).toEqual([]);
    expect(computeMacd(linearBars, 0, 26, 9)).toEqual([]);
    expect(computeMacd(linearBars, 12, 26, 0)).toEqual([]);
  });

  it('aggregateTo12HourBars buckets ascending bars into 43200s windows without mutating inputs', () => {
    const day0 = Math.floor(Date.UTC(2026, 11, 14, 0, 0, 0) / 1000);
    const input: CandleBar[] = [
      // Bucket 0: [day0, day0 + 43200)
      { timeSec: day0, open: 100, high: 104, low: 99, close: 102, volume: 1000 },
      { timeSec: day0 + 14_400, open: 102, high: 108, low: 101, close: 105, volume: 2500 },
      { timeSec: day0 + 28_800, open: 105, high: 106, low: 97, close: 103, volume: 1500 },
      // Bucket 1: [day0 + 43200, day0 + 86400)
      { timeSec: day0 + 43_200, open: 103, high: 110, low: 102, close: 109, volume: 3000 },
      { timeSec: day0 + 57_600, open: 109, high: 112, low: 108, close: 111, volume: 4000 },
      // Bucket 2: [day0 + 86400, day0 + 129600)
      { timeSec: day0 + 90_000, open: 111, high: 115, low: 110, close: 114, volume: 500 },
    ];
    const snapshot = input.map((b) => ({ ...b }));

    const agg = aggregateTo12HourBars(input);
    expect(agg).toEqual([
      { timeSec: day0, open: 100, high: 108, low: 97, close: 103, volume: 5000 },
      { timeSec: day0 + 43_200, open: 103, high: 112, low: 102, close: 111, volume: 7000 },
      { timeSec: day0 + 86_400, open: 111, high: 115, low: 110, close: 114, volume: 500 },
    ]);
    expect(input).toEqual(snapshot);
    expect(aggregateTo12HourBars([])).toEqual([]);
  });

  it('computeIntradayVwap does not reset across session gaps for 4hour, day, week, or month', () => {
    const gapBars: CandleBar[] = [
      { timeSec: 1_700_000_000, open: 100, high: 100, low: 100, close: 100, volume: 1000 },
      // +24 hours gap (> 3h)
      { timeSec: 1_700_086_400, open: 200, high: 200, low: 200, close: 200, volume: 1000 },
    ];

    // Intraday resets -> second bar VWAP = 200
    expect(computeIntradayVwap(gapBars, '5minute')[1]!.value).toBe(200);
    expect(computeIntradayVwap(gapBars, 'hour')[1]!.value).toBe(200);

    // 4hour/day/week/month do NOT reset -> cumulative VWAP = (100*1000 + 200*1000)/2000 = 150
    expect(computeIntradayVwap(gapBars, '4hour')[1]!.value).toBe(150);
    expect(computeIntradayVwap(gapBars, 'day')[1]!.value).toBe(150);
    expect(computeIntradayVwap(gapBars, 'week')[1]!.value).toBe(150);
    expect(computeIntradayVwap(gapBars, 'month')[1]!.value).toBe(150);
  });

  it('FakeRobinhoodMcpServer serves deterministic ascending OHLCV bars for 4hour, week, and month ending at live spot', async () => {
    const fixedNow = Date.UTC(2026, 11, 14, 17, 30);
    const srv = new FakeRobinhoodMcpServer({ nowMs: fixedNow, devBypassToken: 'test-token' });
    await srv.start();
    try {
      const headers = {
        'content-type': 'application/json',
        authorization: 'Bearer test-token',
      };
      const initRes = await fetch(srv.getMcpUrl(), {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      });
      const sessionId = initRes.headers.get('mcp-session-id')!;
      expect(sessionId).toBeTruthy();

      const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await fetch(srv.getMcpUrl(), {
          method: 'POST',
          headers: { ...headers, 'mcp-session-id': sessionId },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
        });
        const json = (await res.json()) as {
          result: { isError?: boolean; content: Array<{ text: string }> };
        };
        return {
          isError: Boolean(json.result.isError),
          data: JSON.parse(json.result.content[0]!.text) as Record<string, unknown>,
        };
      };

      const quoteRes = await callTool(2, 'get_equity_quotes', { symbols: ['SPY'] });
      const quoteResults = quoteRes.data['results'] as Array<Record<string, unknown>>;
      const spySpot = Number(quoteResults[0]!['last_trade_price']);

      let rpcId = 10;
      for (const interval of ['4hour', 'week', 'month'] as const) {
        const histRes = await callTool(++rpcId, 'get_equity_historicals', {
          symbols: ['SPY'],
          start_time: computeHistoricalStartIso(fixedNow, interval, 'regular'),
          interval,
          bounds: 'regular',
        });
        expect(histRes.isError).toBe(false);
        const results = (histRes.data['data'] as { results: Array<Record<string, unknown>> }).results;
        expect(results).toHaveLength(1);
        expect(results[0]!['interval']).toBe(interval);
        const bars = results[0]!['bars'] as Array<Record<string, unknown>>;
        expect(bars.length).toBeGreaterThanOrEqual(60);
        expect(bars.length).toBeLessThanOrEqual(120);

        let prevTs = 0;
        for (const b of bars) {
          const ts = Date.parse(String(b['begins_at']));
          expect(ts).toBeGreaterThan(prevTs);
          prevTs = ts;
          const o = Number(b['open_price']);
          const h = Number(b['high_price']);
          const l = Number(b['low_price']);
          const c = Number(b['close_price']);
          expect(h).toBeGreaterThanOrEqual(Math.max(o, c));
          expect(l).toBeLessThanOrEqual(Math.min(o, c));
          expect(Number(b['volume'])).toBeGreaterThan(0);
        }
        const lastClose = Number(bars[bars.length - 1]!['close_price']);
        expect(lastClose).toBeCloseTo(spySpot, 2);
      }
    } finally {
      await srv.stop();
    }
  });
});
