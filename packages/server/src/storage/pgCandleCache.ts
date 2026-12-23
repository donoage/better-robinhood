import {
  getEasternParts,
  getEquityMarketSessionStatus,
  getMostRecentRegularSessionCloseMs,
  type CandleBar,
  type ChartBounds,
  type ChartInterval,
} from '@better-robinhood/shared';
import {
  getEquityHistoryAnchorEndMs,
  getMaxSafeEquityLookbackMs,
} from '../mcp/officialMcpClient.js';
import type { PgSettingsStore } from './pgSettingsStore.js';

export interface CandleCoverage {
  earliestFetchedSec: number;
  latestFetchedSec: number;
}

export interface PgCandleSeriesResult {
  bars: CandleBar[];
  coverage: CandleCoverage | null;
}

export const INTERVAL_STEP_SEC: Readonly<Record<ChartInterval, number>> = {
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

/**
 * Walks backwards from `anchorMs` by `weekdays` ET weekdays (Mon-Fri), skipping weekends.
 * Using 22 weekdays guarantees >= 20 US trading days even across holiday weeks.
 */
export function subtractWeekdaysMs(anchorMs: number, weekdays: number): number {
  let cursorMs = anchorMs;
  let remaining = Math.max(0, Math.trunc(weekdays));
  const maxSteps = remaining * 2 + 14;
  let steps = 0;
  while (remaining > 0 && steps < maxSteps) {
    cursorMs -= 86_400_000;
    const dow = getEasternParts(cursorMs).dayOfWeek;
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
    steps += 1;
  }
  return cursorMs;
}

function subtractWeekdayHoursMs(anchorMs: number, weekdayHours: number): number {
  let cursorMs = anchorMs;
  let remaining = Math.max(0, Math.trunc(weekdayHours));
  const maxSteps = remaining * 3 + 72;
  let steps = 0;
  while (remaining > 0 && steps < maxSteps) {
    cursorMs -= 3_600_000;
    const dow = getEasternParts(cursorMs).dayOfWeek;
    if (dow !== 0 && dow !== 6) {
      remaining -= 1;
    }
    steps += 1;
  }
  return cursorMs;
}

/**
 * Target history window start (epoch seconds):
 * Guarantees >= 20 trading days (22 weekdays) for minute..hour intraday intervals,
 * and deep multi-month/year windows for 4hour..month intervals.
 */
export function getTargetHistoryStartSec(
  nowMs: number,
  interval: ChartInterval,
  bounds: ChartBounds,
): number {
  let startMs: number;
  switch (interval) {
    case '15second':
      startMs =
        bounds === '24_5'
          ? subtractWeekdayHoursMs(nowMs, 16)
          : subtractWeekdaysMs(nowMs, bounds === 'extended' ? 1 : 2);
      break;
    case '30second':
      startMs = subtractWeekdaysMs(
        nowMs,
        bounds === '24_5' ? 2 : bounds === 'extended' ? 3 : 4,
      );
      break;
    case 'minute':
    case '5minute':
    case '10minute':
    case '15minute':
      startMs = subtractWeekdaysMs(nowMs, 22);
      break;
    case '30minute':
    case 'hour':
      startMs = nowMs - 35 * 86_400_000;
      break;
    case '4hour':
      startMs = nowMs - 120 * 86_400_000;
      break;
    case 'day':
      startMs = nowMs - 220 * 86_400_000;
      break;
    case 'week':
      startMs = nowMs - 1095 * 86_400_000;
      break;
    case 'month':
      startMs = nowMs - 3650 * 86_400_000;
      break;
  }
  const alignMs = interval === '15minute' ? 900_000 : 60_000;
  return Math.floor(startMs / alignMs) * (alignMs / 1000);
}

/**
 * Anchors intraday historical queries during closed sessions to the most recent completed
 * session close for the requested asset class and `bounds`:
 * - Cash indexes: anchored to the most recent regular session close (16:00 ET / 13:00 ET early close)
 *   whenever outside RTH.
 * - Equities: anchored to the most recent completed session close for `bounds` (`regular` -> 16:00 ET /
 *   13:00 ET early close; `extended` -> prior trading day 20:00 ET; `24_5` -> prior trading day 20:00 ET
 *   during weekend/holiday closures).
 * Interday intervals (`day`/`week`/`month`) always stay at `nowMs`.
 */
export function getHistoryAnchorEndMs(
  nowMs: number,
  isIndex: boolean,
  interval: ChartInterval,
  bounds: ChartBounds = 'regular',
): number {
  const isInterday = interval === 'day' || interval === 'week' || interval === 'month';
  if (isInterday) return nowMs;
  if (isIndex) {
    return getEquityMarketSessionStatus(nowMs).isRegularHours
      ? nowMs
      : getMostRecentRegularSessionCloseMs(nowMs);
  }
  return getEquityHistoryAnchorEndMs(nowMs, interval, bounds);
}

/**
 * Effective target start (epoch seconds) for a specific symbol (equity or index),
 * clamped to `plan.maxTotalChunks` steps so intervals whose per-call wall-clock cap
 * limits total backfill always converge cleanly into incremental mode instead of
 * re-triggering cold backfills on every TTL expiry.
 */
export function getEffectiveTargetHistoryStartSec(
  nowMs: number,
  isIndex: boolean,
  interval: ChartInterval,
  bounds: ChartBounds,
): number {
  const anchorMs = getHistoryAnchorEndMs(nowMs, isIndex, interval, bounds);
  const baseTargetSec = getTargetHistoryStartSec(anchorMs, interval, bounds);
  const plan = getHistoryChunkPlan(isIndex, interval, bounds);
  let cursorMs = anchorMs;
  for (let i = 0; i < plan.maxTotalChunks; i++) {
    const nextMs = plan.stepBackFrom(cursorMs);
    if (nextMs >= cursorMs) break;
    cursorMs = nextMs;
    if (Math.floor(cursorMs / 1000) <= baseTargetSec) {
      return baseTargetSec;
    }
  }
  const alignMs = interval === '15minute' ? 900_000 : 60_000;
  const planFloorSec = Math.floor(cursorMs / alignMs) * (alignMs / 1000);
  return Math.max(baseTargetSec, planFloorSec);
}

/**
 * Maximum bars returned to the web client for a single symbol/interval/bounds.
 * Sized to cover >= 20 trading days without truncating intraday history.
 */
export function getMaxReturnedBars(interval: ChartInterval, bounds: ChartBounds): number {
  switch (interval) {
    case '15second':
    case '30second':
      return 4_500;
    case 'minute':
      return bounds === '24_5' ? 34_000 : bounds === 'extended' ? 23_000 : 10_000;
    case '5minute':
      return 7_500;
    case '10minute':
      return 4_000;
    case '15minute':
      return 3_000;
    default:
      return 2_500;
  }
}

export interface HistoryChunkPlan {
  /** Advance window backwards by one MCP-safe wall-clock chunk (ms). */
  stepBackFrom: (endMs: number) => number;
  /** Maximum chunks to fetch synchronously before returning to the HTTP caller. */
  maxSyncChunks: number;
  /** Maximum total chunks to backfill in background to reach targetStartSec. */
  maxTotalChunks: number;
}

/**
 * Returns MCP-safe chunk sizes that stay strictly below Robinhood's 5,000-bar equity cap
 * and 1,500-interval wall-clock index cap.
 */
export function getHistoryChunkPlan(
  isIndex: boolean,
  interval: ChartInterval,
  bounds: ChartBounds,
): HistoryChunkPlan {
  if (isIndex) {
    switch (interval) {
      case '15second':
        return { stepBackFrom: (e) => e - 5 * 3_600_000, maxSyncChunks: 1, maxTotalChunks: 1 };
      case '30second':
        return { stepBackFrom: (e) => e - 11 * 3_600_000, maxSyncChunks: 1, maxTotalChunks: 1 };
      case 'minute':
        return { stepBackFrom: (e) => e - 22 * 3_600_000, maxSyncChunks: 1, maxTotalChunks: 10 };
      case '5minute':
      case '15minute':
        return { stepBackFrom: (e) => e - 4 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 9 };
      case '10minute':
        return { stepBackFrom: (e) => e - 9 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 4 };
      case '30minute':
        return { stepBackFrom: (e) => e - 28 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 2 };
      case 'hour':
        return { stepBackFrom: (e) => e - 55 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 1 };
      case '4hour':
        return { stepBackFrom: (e) => e - 120 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 1 };
      case 'day':
        return { stepBackFrom: (e) => e - 220 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 1 };
      case 'week':
        return { stepBackFrom: (e) => e - 1095 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 1 };
      case 'month':
        return { stepBackFrom: (e) => e - 3650 * 86_400_000, maxSyncChunks: 1, maxTotalChunks: 1 };
    }
  }

  const equitySpanMs = getMaxSafeEquityLookbackMs(interval, bounds);
  const stepBackFrom = (e: number): number => e - equitySpanMs;

  switch (interval) {
    case '15second':
      return {
        stepBackFrom,
        maxSyncChunks: 1,
        maxTotalChunks: bounds === '24_5' ? 4 : bounds === 'extended' ? 3 : 2,
      };
    case '30second':
      return {
        stepBackFrom,
        maxSyncChunks: 1,
        maxTotalChunks: bounds === 'regular' ? 2 : 3,
      };
    case 'minute':
      if (bounds === '24_5') {
        return { stepBackFrom, maxSyncChunks: 1, maxTotalChunks: 11 };
      }
      if (bounds === 'extended') {
        return { stepBackFrom, maxSyncChunks: 1, maxTotalChunks: 9 };
      }
      return { stepBackFrom, maxSyncChunks: 2, maxTotalChunks: 4 };
    case '5minute':
    case '15minute':
      if (bounds === '24_5') {
        // 15 calendar days * 288 5m bars/day = 4,320 bars (< 5,000 cap); 2 sync chunks = 30 cal days immediately
        return { stepBackFrom, maxSyncChunks: 2, maxTotalChunks: 3 };
      }
      if (bounds === 'extended') {
        // 22 calendar days * 192 5m bars/day = 4,224 bars (< 5,000 cap); 2 sync chunks = 44 cal days
        return { stepBackFrom, maxSyncChunks: 2, maxTotalChunks: 2 };
      }
      // regular (78/day): 35 calendar days = 2,730 bars (< 5,000 cap) in 1 call!
      return { stepBackFrom, maxSyncChunks: 1, maxTotalChunks: 1 };
    case '10minute':
      return {
        stepBackFrom,
        maxSyncChunks: bounds === '24_5' ? 2 : 1,
        maxTotalChunks: bounds === '24_5' ? 2 : 1,
      };
    case '30minute':
    case 'hour':
    case '4hour':
    case 'day':
    case 'week':
    case 'month':
      return { stepBackFrom, maxSyncChunks: 1, maxTotalChunks: 1 };
  }
}

export function mergeCandleBars(
  existing: readonly CandleBar[],
  incoming: readonly CandleBar[],
  maxBars: number,
): CandleBar[] {
  if (existing.length === 0 && incoming.length === 0) return [];

  // O(K) tail-merge fast path when incoming is strictly ascending and lands at/near the existing tail
  if (existing.length > 0 && incoming.length > 0) {
    let incomingAscending = true;
    for (let i = 1; i < incoming.length; i++) {
      if (incoming[i]!.timeSec <= incoming[i - 1]!.timeSec) {
        incomingAscending = false;
        break;
      }
    }
    if (incomingAscending) {
      const firstIncomingSec = incoming[0]!.timeSec;
      let cutIdx = existing.length;
      let tailOrdered = true;
      let upperSec = Infinity;
      while (cutIdx > 0 && existing[cutIdx - 1]!.timeSec >= firstIncomingSec) {
        const curSec = existing[cutIdx - 1]!.timeSec;
        if (curSec >= upperSec) {
          tailOrdered = false;
          break;
        }
        upperSec = curSec;
        cutIdx -= 1;
      }
      if (tailOrdered && (cutIdx === 0 || existing[cutIdx - 1]!.timeSec < firstIncomingSec)) {
        let prefixOrdered = true;
        for (let i = 1; i < cutIdx; i++) {
          if (existing[i]!.timeSec <= existing[i - 1]!.timeSec) {
            prefixOrdered = false;
            break;
          }
        }
        if (prefixOrdered) {
          const mergedTail: CandleBar[] = [];
          let ei = cutIdx;
          let ii = 0;
          while (ei < existing.length && ii < incoming.length) {
            const eb = existing[ei]!;
            const ib = incoming[ii]!;
            if (eb.timeSec < ib.timeSec) {
              mergedTail.push(eb);
              ei += 1;
            } else if (ib.timeSec < eb.timeSec) {
              mergedTail.push(ib);
              ii += 1;
            } else {
              mergedTail.push(ib);
              ei += 1;
              ii += 1;
            }
          }
          while (ei < existing.length) mergedTail.push(existing[ei++]!);
          while (ii < incoming.length) mergedTail.push(incoming[ii++]!);

          const totalLen = cutIdx + mergedTail.length;
          const dropCount = totalLen > maxBars ? totalLen - maxBars : 0;
          if (dropCount >= cutIdx) {
            return mergedTail.slice(dropCount - cutIdx);
          }
          const result = existing.slice(dropCount, cutIdx);
          for (let k = 0; k < mergedTail.length; k++) {
            result.push(mergedTail[k]!);
          }
          return result;
        }
      }
    }
  } else if (incoming.length === 0) {
    let existingAscending = true;
    for (let i = 1; i < existing.length; i++) {
      if (existing[i]!.timeSec <= existing[i - 1]!.timeSec) {
        existingAscending = false;
        break;
      }
    }
    if (existingAscending) {
      return existing.length > maxBars ? existing.slice(-maxBars) : [...existing];
    }
  }

  const byTime = new Map<number, CandleBar>();
  for (const bar of existing) {
    byTime.set(bar.timeSec, bar);
  }
  for (const bar of incoming) {
    byTime.set(bar.timeSec, bar);
  }
  const sorted = [...byTime.values()].sort((a, b) => a.timeSec - b.timeSec);
  return sorted.length > maxBars ? sorted.slice(-maxBars) : sorted;
}

const UPSERT_BATCH_SIZE = 2_500;

export class PgCandleCache {
  private readonly pgStore: PgSettingsStore;
  private readonly logger?: { warn: (msg: string) => void };

  constructor(pgStore: PgSettingsStore, opts?: { logger?: { warn: (msg: string) => void } }) {
    this.pgStore = pgStore;
    this.logger = opts?.logger;
  }

  private warn(msg: string): void {
    if (this.logger) {
      this.logger.warn(msg);
    } else {
      console.warn(msg);
    }
  }

  isReady(): boolean {
    return this.pgStore.isReady();
  }

  async getSeries(
    symbol: string,
    interval: ChartInterval,
    bounds: ChartBounds,
    fromTimeSec: number,
    maxBars: number,
  ): Promise<PgCandleSeriesResult> {
    const pool = this.pgStore.getPool();
    if (!pool) {
      return { bars: [], coverage: null };
    }
    const sym = symbol.trim().toUpperCase();
    try {
      const [covRes, barsRes] = await Promise.all([
        pool.query<{ earliest_fetched_sec: string | number; latest_fetched_sec: string | number }>(
          `SELECT earliest_fetched_sec, latest_fetched_sec
           FROM chart_candle_coverage
           WHERE symbol = $1 AND "interval" = $2 AND bounds = $3`,
          [sym, interval, bounds],
        ),
        pool.query<{
          time_sec: string | number;
          open: number;
          high: number;
          low: number;
          close: number;
          volume: number;
        }>(
          `SELECT time_sec, open, high, low, close, volume
           FROM chart_candles
           WHERE symbol = $1 AND "interval" = $2 AND bounds = $3 AND time_sec >= $4
           ORDER BY time_sec DESC
           LIMIT $5`,
          [sym, interval, bounds, Math.max(0, Math.trunc(fromTimeSec)), Math.max(1, Math.trunc(maxBars))],
        ),
      ]);

      let coverage: CandleCoverage | null = null;
      const covRow = covRes.rows[0];
      if (covRow) {
        const earliest = Number(covRow.earliest_fetched_sec);
        const latest = Number(covRow.latest_fetched_sec);
        if (Number.isFinite(earliest) && Number.isFinite(latest) && earliest > 0 && latest >= earliest) {
          coverage = { earliestFetchedSec: earliest, latestFetchedSec: latest };
        }
      }

      const rawBars: CandleBar[] = [];
      for (let i = barsRes.rows.length - 1; i >= 0; i--) {
        const row = barsRes.rows[i]!;
        const timeSec = Number(row.time_sec);
        if (
          !Number.isInteger(timeSec) ||
          timeSec <= 0 ||
          row.open <= 0 ||
          row.high <= 0 ||
          row.low <= 0 ||
          row.close <= 0
        ) {
          continue;
        }
        rawBars.push({
          timeSec,
          open: row.open,
          high: row.high,
          low: row.low,
          close: row.close,
          volume: Math.max(0, row.volume),
        });
      }
      const bars = rawBars.length > maxBars ? rawBars.slice(-maxBars) : rawBars;
      return { bars, coverage };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.warn(`[PgCandleCache] Failed reading ${sym} ${interval} ${bounds}: ${msg}`);
      return { bars: [], coverage: null };
    }
  }

  async upsertBars(
    symbol: string,
    interval: ChartInterval,
    bounds: ChartBounds,
    bars: readonly CandleBar[],
    rangeStartSec: number,
    rangeEndSec: number,
  ): Promise<void> {
    const pool = this.pgStore.getPool();
    if (!pool) return;
    const sym = symbol.trim().toUpperCase();
    const safeStart = Math.max(1, Math.trunc(rangeStartSec));
    const safeEnd = Math.max(safeStart, Math.trunc(rangeEndSec));
    const stepSec = INTERVAL_STEP_SEC[interval];
    const contiguityToleranceSec = Math.max(stepSec * 2, 900);
    try {
      for (let i = 0; i < bars.length; i += UPSERT_BATCH_SIZE) {
        const slice = bars.slice(i, i + UPSERT_BATCH_SIZE);
        const timeSecs: number[] = new Array(slice.length);
        const opens: number[] = new Array(slice.length);
        const highs: number[] = new Array(slice.length);
        const lows: number[] = new Array(slice.length);
        const closes: number[] = new Array(slice.length);
        const volumes: number[] = new Array(slice.length);
        for (let j = 0; j < slice.length; j++) {
          const b = slice[j]!;
          timeSecs[j] = b.timeSec;
          opens[j] = b.open;
          highs[j] = b.high;
          lows[j] = b.low;
          closes[j] = b.close;
          volumes[j] = b.volume;
        }
        await pool.query(
          `INSERT INTO chart_candles (symbol, "interval", bounds, time_sec, open, high, low, close, volume)
           SELECT $1, $2, $3, t.time_sec, t.open, t.high, t.low, t.close, t.volume
           FROM UNNEST(
             $4::bigint[],
             $5::double precision[],
             $6::double precision[],
             $7::double precision[],
             $8::double precision[],
             $9::double precision[]
           ) AS t(time_sec, open, high, low, close, volume)
           ON CONFLICT (symbol, "interval", bounds, time_sec) DO UPDATE SET
             open = EXCLUDED.open,
             high = EXCLUDED.high,
             low = EXCLUDED.low,
             close = EXCLUDED.close,
             volume = EXCLUDED.volume`,
          [sym, interval, bounds, timeSecs, opens, highs, lows, closes, volumes],
        );
      }

      const covEarliest =
        bars.length > 0 ? Math.min(safeStart, bars[0]!.timeSec) : safeStart;
      const covLatest =
        bars.length > 0 ? Math.max(safeEnd, bars[bars.length - 1]!.timeSec) : safeEnd;
      // Only merge [earliest, latest] when incoming range is contiguous with (or older-adjacent to)
      // existing coverage; if a newer chunk arrives after a multi-day gap (disjoint), reset coverage
      // to the newer contiguous segment so backfill walks across the missing hole instead of sealing it.
      await pool.query(
        `INSERT INTO chart_candle_coverage (symbol, "interval", bounds, earliest_fetched_sec, latest_fetched_sec, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (symbol, "interval", bounds) DO UPDATE SET
           earliest_fetched_sec = CASE
             WHEN EXCLUDED.earliest_fetched_sec > chart_candle_coverage.latest_fetched_sec + $6
               THEN EXCLUDED.earliest_fetched_sec
             WHEN EXCLUDED.latest_fetched_sec + $6 < chart_candle_coverage.earliest_fetched_sec
               THEN chart_candle_coverage.earliest_fetched_sec
             ELSE LEAST(chart_candle_coverage.earliest_fetched_sec, EXCLUDED.earliest_fetched_sec)
           END,
           latest_fetched_sec = CASE
             WHEN EXCLUDED.earliest_fetched_sec > chart_candle_coverage.latest_fetched_sec + $6
               THEN EXCLUDED.latest_fetched_sec
             WHEN EXCLUDED.latest_fetched_sec + $6 < chart_candle_coverage.earliest_fetched_sec
               THEN chart_candle_coverage.latest_fetched_sec
             ELSE GREATEST(chart_candle_coverage.latest_fetched_sec, EXCLUDED.latest_fetched_sec)
           END,
           updated_at = NOW()`,
        [sym, interval, bounds, covEarliest, covLatest, contiguityToleranceSec],
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.warn(`[PgCandleCache] Failed upserting ${sym} ${interval} ${bounds}: ${msg}`);
    }
  }
}
