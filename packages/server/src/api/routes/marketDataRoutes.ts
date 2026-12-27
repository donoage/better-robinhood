import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  ChartBoundsSchema,
  ChartIntervalSchema,
  SUBCENTS_PER_DOLLAR,
  getEasternParts,
  getEquityMarketSessionStatus,
  getInterdayBarDateStr,
  getInterdayPeriodKey,
  getInterdayPeriodStartUtcSec,
  getMarketSessionStatus,
  getUsEquityRegularSessionWindowMs,
  is24HourMarketOpen,
  isGthCurbEligibleSymbol,
  isUsEquityTradingDay,
  type CandleBar,
  type ChainSnapshot,
  type ChartBounds,
  type ChartInterval,
  type ChartsCandlesResponse,
  type EquityPriceBookSnapshot,
  type OptionContractQuote,
  type OptionPosition,
  type SymbolCandles,
} from '@better-robinhood/shared';
import { z } from 'zod';
import { AuthRequiredError } from '../../auth/oauthManager.js';
import { AbortError } from '../../clock.js';
import {
  DEFAULT_INDEX_OPTION_SYMBOLS,
  computeHistoricalStartIso,
  getEquityHistoryAnchorEndMs,
  type EquityQuoteInfo,
  type OfficialRobinhoodMcpClient,
  type OptionInstrumentInfo,
} from '../../mcp/officialMcpClient.js';
import { RequestLane } from '../../mcp/rateGovernor.js';
import {
  getEffectiveTargetHistoryStartSec,
  getHistoryAnchorEndMs,
  getHistoryChunkPlan,
  getMaxReturnedBars,
  getTargetHistoryStartSec,
  INTERVAL_STEP_SEC,
  mergeCandleBars,
  type CandleCoverage,
  type PgCandleCache,
  type PgCandleSeriesResult,
} from '../../storage/pgCandleCache.js';

const VALID_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CHART_CANDLE_TTL_MS_BY_INTERVAL: Readonly<Record<ChartInterval, number>> = {
  '15second': 4_500,
  '30second': 4_500,
  minute: 9_000,
  '5minute': 18_000,
  '10minute': 18_000,
  '15minute': 18_000,
  '30minute': 18_000,
  hour: 55_000,
  '4hour': 60_000,
  day: 55_000,
  week: 300_000,
  month: 300_000,
};

const MAX_LIVE_EQUITY_QUOTE_STALENESS_MS = 15 * 60_000;
const TODAY_RTH_SESSION_CACHE_MAX_ENTRIES = 256;
const TODAY_RTH_INTRADAY_SOURCE_INTERVALS: readonly ChartInterval[] = [
  '5minute',
  'minute',
  '15minute',
  '10minute',
  '30minute',
];
const TODAY_RTH_INTRADAY_SOURCE_BOUNDS: readonly ChartBounds[] = ['regular', 'extended', '24_5'];

function aggregateRthSessionBar(
  bars: readonly CandleBar[],
  openSec: number,
  closeSec: number,
): CandleBar | null {
  let open = 0;
  let high = 0;
  let low = Number.POSITIVE_INFINITY;
  let close = 0;
  let volume = 0;
  let count = 0;
  for (const b of bars) {
    if (b.timeSec < openSec || b.timeSec >= closeSec) continue;
    if (b.open <= 0 || b.high <= 0 || b.low <= 0 || b.close <= 0) continue;
    if (count === 0) {
      open = b.open;
    }
    if (b.high > high) high = b.high;
    if (b.low < low) low = b.low;
    close = b.close;
    if (Number.isFinite(b.volume) && b.volume > 0) volume += b.volume;
    count += 1;
  }
  if (count === 0 || open <= 0 || close <= 0 || !Number.isFinite(low)) {
    return null;
  }
  return {
    timeSec: openSec,
    open,
    high: Math.max(high, open, close),
    low: Math.min(low, open, close),
    close,
    volume,
  };
}

export function isTodayRthEntryFresh(
  fetchedAtMs: number,
  hasBar: boolean,
  nowMs: number,
  rthCloseMs: number,
  rthTtlMs: number,
): boolean {
  if (!hasBar) {
    return nowMs - fetchedAtMs <= 10_000;
  }
  const settledAtMs = rthCloseMs + 30_000;
  if (nowMs < settledAtMs) {
    return nowMs - fetchedAtMs <= rthTtlMs;
  }
  return fetchedAtMs >= settledAtMs;
}

export function isMarketOpenForChartBounds(
  tsMs: number,
  bounds: string,
  symbol?: string,
  opts?: { isOption?: boolean; isIndex?: boolean },
): boolean {
  const isOption = Boolean(opts?.isOption);
  if (isOption) {
    const status = getMarketSessionStatus(tsMs, symbol);
    if (status.state === 'REGULAR_OPEN' || status.state === 'EARLY_CLOSE_SOON') {
      return true;
    }
    if (status.state === 'EXTENDED_CURB') {
      return bounds !== 'regular';
    }
    return false;
  }

  const upperSym = symbol?.trim().toUpperCase();
  const isCashIndex = Boolean(
    opts?.isIndex || (upperSym && DEFAULT_INDEX_OPTION_SYMBOLS.has(upperSym)),
  );
  const eqStatus = getEquityMarketSessionStatus(tsMs);

  if (isCashIndex) {
    return eqStatus.state === 'REGULAR_OPEN' || eqStatus.state === 'EARLY_CLOSE_SOON';
  }

  if (bounds === '24_5') {
    return is24HourMarketOpen(tsMs);
  }
  if (eqStatus.state === 'REGULAR_OPEN' || eqStatus.state === 'EARLY_CLOSE_SOON') {
    return true;
  }
  if (bounds === 'extended') {
    if (eqStatus.isExtendedHours) return true;
    if (eqStatus.state === 'CLOSED') return false;
    const et = getEasternParts(tsMs);
    if (et.dayOfWeek === 0 || et.dayOfWeek === 6) return false;
    return et.minutesFromMidnight >= 4 * 60 && et.minutesFromMidnight < 20 * 60;
  }
  return false;
}

export interface RegisterMarketDataRoutesDeps {
  mcpClient: OfficialRobinhoodMcpClient;
  pgCandleCache?: PgCandleCache;
  initPersistence?: () => Promise<unknown>;
  shutdownSignal?: AbortSignal;
  clock: { now(): number };
  isSimServer: boolean;
  ignoreMarketClosed: boolean;
  validSymbolRe: RegExp;
  safeOptionIdRe: RegExp;
  l2BookTtlMs: number;
  optionCandlesTtlMs: number;
  maxConcurrentQuoteWarms: number;
  chartCandlesCache: Map<
    string,
    { data: SymbolCandles; fetchedAtMs: number; coverage?: CandleCoverage | null }
  >;
  chartCandlesInFlight: Map<string, Promise<SymbolCandles | null>>;
  underlyingQuotesCache: Map<string, number>;
  underlyingQuoteAsOfCache: Map<string, number>;
  equityQuoteCache: Map<string, EquityQuoteInfo>;
  priceBookCache: Map<string, { book: EquityPriceBookSnapshot | null; fetchedAtMs: number }>;
  priceBookInFlight: Map<string, Promise<EquityPriceBookSnapshot | null>>;
  optionCandlesCache: Map<string, { bars: CandleBar[]; fetchedAtMs: number }>;
  optionCandlesInFlight: Map<string, Promise<CandleBar[]>>;
  quoteCache: Map<string, OptionContractQuote>;
  instrumentCache: Map<string, OptionInstrumentInfo>;
  quoteWarmInFlight: Map<string, Promise<OptionContractQuote | null>>;
  getSelectedChainSymbol: () => string;
  getSelectedStrikeRadius: () => number;
  getChartCacheEpoch: () => number;
  getEnrichmentEpoch: () => number;
  getAuthSessionEpoch: () => number;
  getIsClosing: () => boolean;
  getFocusedOptionId: () => string | null;
  setFocusedOptionId: (optionId: string | null) => void;
  getFocusedOptionIds: () => string[];
  setFocusedOptionIds: (optionIds: string[]) => void;
  getOptionPositions: () => OptionPosition[];
  setOptionPositions: (positions: OptionPosition[]) => void;
  getActiveChain: () => ChainSnapshot | null;
  setActiveChain: (chain: ChainSnapshot | null) => void;
  loadChain: (
    symbol: string,
    expiration?: string | null,
    strikeRadius?: number,
    lane?: RequestLane,
    callerSignal?: AbortSignal,
    settlement?: 'pm' | 'am' | null,
    options?: { previewOnly?: boolean; minExpirationAfter?: string | null },
  ) => Promise<ChainSnapshot | null>;
  setChartCandlesCacheEntry: (
    key: string,
    data: SymbolCandles,
    fetchedAtMs: number,
    coverage?: CandleCoverage | null,
  ) => void;
  setPriceBookCacheEntry: (key: string, book: EquityPriceBookSnapshot | null, fetchedAtMs: number) => void;
  setOptionCandlesCacheEntry: (key: string, bars: CandleBar[], fetchedAtMs: number) => void;
  upsertQuoteRaceSafe: (incoming: OptionContractQuote) => OptionContractQuote;
  mergeQuotesIntoOptionPositions: (rawPositions: OptionPosition[]) => OptionPosition[];
  broadcastSnapshot: () => void;
  broadcastQuoteDelta: (params: {
    optionIds: Iterable<string>;
    underlyingSymbols: Iterable<string>;
    includeOptionPositions?: boolean;
    includeEquityPositions?: boolean;
    includeTriggers?: boolean;
    touchedChain?: boolean;
  }) => void;
  sendDomainError: (reply: FastifyReply, err: unknown) => FastifyReply;
}

export function registerMarketDataRoutes(
  app: FastifyInstance,
  deps: RegisterMarketDataRoutesDeps,
): void {
  const {
    mcpClient,
    pgCandleCache,
    initPersistence,
    shutdownSignal,
    clock,
    isSimServer,
    ignoreMarketClosed,
    validSymbolRe,
    safeOptionIdRe,
    l2BookTtlMs,
    optionCandlesTtlMs,
    maxConcurrentQuoteWarms,
    chartCandlesCache,
    chartCandlesInFlight,
    underlyingQuotesCache,
    underlyingQuoteAsOfCache,
    equityQuoteCache,
    priceBookCache,
    priceBookInFlight,
    optionCandlesCache,
    optionCandlesInFlight,
    quoteCache,
    instrumentCache,
    quoteWarmInFlight,
    getSelectedChainSymbol,
    getSelectedStrikeRadius,
    getChartCacheEpoch,
    getEnrichmentEpoch,
    getAuthSessionEpoch,
    getIsClosing,
    getFocusedOptionId,
    setFocusedOptionId,
    getFocusedOptionIds,
    setFocusedOptionIds,
    getOptionPositions,
    setOptionPositions,
    getActiveChain,
    setActiveChain,
    loadChain,
    setChartCandlesCacheEntry,
    setPriceBookCacheEntry,
    setOptionCandlesCacheEntry,
    upsertQuoteRaceSafe,
    mergeQuotesIntoOptionPositions,
    broadcastSnapshot,
    broadcastQuoteDelta,
    sendDomainError,
  } = deps;

  const todaySessionBarCache = new Map<
    string,
    { dateStr: string; bar: CandleBar | null; fetchedAtMs: number; epoch: number }
  >();
  const todaySessionBarInFlight = new Map<
    string,
    Promise<{ bar: CandleBar | null; fetchedAtMs: number }>
  >();

  const setTodaySessionBarCacheEntry = (
    sym: string,
    entry: { dateStr: string; bar: CandleBar | null; fetchedAtMs: number; epoch: number },
  ): void => {
    todaySessionBarCache.delete(sym);
    todaySessionBarCache.set(sym, entry);
    while (todaySessionBarCache.size > TODAY_RTH_SESSION_CACHE_MAX_ENTRIES) {
      const oldest = todaySessionBarCache.keys().next().value;
      if (oldest === undefined) break;
      todaySessionBarCache.delete(oldest);
    }
  };

  app.post('/api/v1/chain/select', async (req, reply) => {
    const reqAbort = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded && !reply.sent) reqAbort.abort();
    };
    reply.raw.on('close', onClose);
    try {
      const body = z
        .object({
          symbol: z
            .string()
            .trim()
            .transform((s) => s.toUpperCase())
            .refine((s) => validSymbolRe.test(s), 'Invalid symbol format'),
          expiration: z
            .preprocess(
              (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
              z
                .string()
                .trim()
                .refine((s) => VALID_DATE_RE.test(s), 'Expiration must be YYYY-MM-DD')
                .nullable()
                .optional(),
            ),
          strikeRadius: z.number().int().min(1).max(60).optional(),
          radius: z.number().int().min(1).max(60).optional(),
          settlement: z.preprocess(
            (v) => (typeof v === 'string' ? (v.trim() === '' ? null : v.trim().toLowerCase()) : v),
            z.enum(['pm', 'am']).nullable().optional(),
          ),
          previewOnly: z.boolean().optional(),
          minExpirationAfter: z
            .preprocess(
              (v) => (typeof v === 'string' && v.trim() === '' ? null : v),
              z
                .string()
                .trim()
                .refine((s) => VALID_DATE_RE.test(s), 'minExpirationAfter must be YYYY-MM-DD')
                .nullable()
                .optional(),
            ),
        })
        .parse(req.body);
      const chain = await loadChain(
        body.symbol,
        body.expiration ?? null,
        body.strikeRadius ?? body.radius ?? getSelectedStrikeRadius(),
        RequestLane.INTERACTIVE,
        reqAbort.signal,
        body.settlement ?? null,
        {
          previewOnly: Boolean(body.previewOnly),
          minExpirationAfter: body.minExpirationAfter ?? null,
        },
      );
      if (!chain) {
        return reply.code(404).send({
          error: `No option chain available for ${body.symbol}`,
          code: 'NO_OPTION_CHAIN',
        });
      }
      if (!body.previewOnly) {
        broadcastSnapshot();
      }
      return reply.code(200).send({ ok: true, activeChain: chain });
    } catch (err) {
      if (err instanceof AbortError) {
        return reply.code(409).send({ error: 'Chain request superseded or aborted', code: 'REQUEST_ABORTED' });
      }
      return sendDomainError(reply, err);
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  app.get('/api/v1/chain', async (req, reply) => {
    const reqAbort = new AbortController();
    const onClose = () => {
      if (!reply.raw.writableEnded && !reply.sent) reqAbort.abort();
    };
    reply.raw.on('close', onClose);
    try {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawSymbol =
        typeof q['symbol'] === 'string' && q['symbol'].trim().length > 0
          ? q['symbol'].trim().toUpperCase()
          : getSelectedChainSymbol();
      if (!validSymbolRe.test(rawSymbol)) {
        return reply.code(400).send({ error: 'Invalid symbol parameter', code: 'VALIDATION_ERROR' });
      }
      const rawExp =
        typeof q['expiration'] === 'string' && q['expiration'].trim().length > 0
          ? q['expiration'].trim()
          : null;
      if (rawExp !== null && !VALID_DATE_RE.test(rawExp)) {
        return reply.code(400).send({ error: 'Invalid expiration format (expected YYYY-MM-DD)', code: 'VALIDATION_ERROR' });
      }
      const radiusParam = q['strikeRadius'] !== undefined ? q['strikeRadius'] : q['radius'];
      let radius = getSelectedStrikeRadius();
      if (radiusParam !== undefined && String(radiusParam).trim() !== '') {
        const parsedRadius = Number(radiusParam);
        if (!Number.isFinite(parsedRadius) || !Number.isInteger(parsedRadius) || parsedRadius < 1 || parsedRadius > 60) {
          return reply
            .code(400)
            .send({ error: 'strikeRadius/radius must be an integer between 1 and 60', code: 'VALIDATION_ERROR' });
        }
        radius = parsedRadius;
      }
      const rawSettlement =
        typeof q['settlement'] === 'string' && q['settlement'].trim().length > 0
          ? q['settlement'].trim().toLowerCase()
          : null;
      if (rawSettlement !== null && rawSettlement !== 'pm' && rawSettlement !== 'am') {
        return reply
          .code(400)
          .send({ error: "Invalid settlement parameter (expected 'pm' or 'am')", code: 'VALIDATION_ERROR' });
      }
      const chain = await loadChain(
        rawSymbol,
        rawExp,
        radius,
        RequestLane.INTERACTIVE,
        reqAbort.signal,
        rawSettlement as 'pm' | 'am' | null,
      );
      if (!chain) {
        return reply.code(404).send({
          error: `No option chain available for ${rawSymbol}`,
          code: 'NO_OPTION_CHAIN',
        });
      }
      broadcastSnapshot();
      return reply.code(200).send({ ok: true, activeChain: chain });
    } catch (err) {
      if (err instanceof AbortError) {
        return reply.code(409).send({ error: 'Chain request superseded or aborted', code: 'REQUEST_ABORTED' });
      }
      return sendDomainError(reply, err);
    } finally {
      reply.raw.off('close', onClose);
    }
  });

  const candleBackfillInFlight = new Set<string>();

  function scheduleCandleBackfill(params: {
    sym: string;
    interval: ChartInterval;
    bounds: ChartBounds;
    earliestCoveredSec: number;
    targetStartSec: number;
    reqEpoch: number;
    completedChunks?: number;
  }): void {
    if (!pgCandleCache?.isReady()) return;
    const { sym, interval, bounds, targetStartSec, reqEpoch } = params;
    const cacheKey = `${sym}:${interval}:${bounds}`;
    if (candleBackfillInFlight.has(cacheKey)) return;
    const isIndex = mcpClient.isKnownIndexSymbol(sym);
    const plan = getHistoryChunkPlan(isIndex, interval, bounds);
    const stepSec = INTERVAL_STEP_SEC[interval];
    const alignSec = interval === '15minute' ? 900 : 60;
    const completedChunks = params.completedChunks ?? plan.maxSyncChunks;
    const maxBgChunks = Math.max(0, plan.maxTotalChunks - completedChunks);
    if (params.earliestCoveredSec <= targetStartSec + stepSec || maxBgChunks <= 0) {
      return;
    }

    candleBackfillInFlight.add(cacheKey);
    void (async () => {
      try {
        let cursorEndSec = Math.ceil(params.earliestCoveredSec / alignSec) * alignSec;
        const maxBars = getMaxReturnedBars(interval, bounds);
        for (let chunkIdx = 0; chunkIdx < maxBgChunks; chunkIdx++) {
          if (
            getIsClosing() ||
            shutdownSignal?.aborted ||
            reqEpoch !== getChartCacheEpoch() ||
            mcpClient.getTransportState() !== 'READY' ||
            cursorEndSec <= targetStartSec + stepSec
          ) {
            break;
          }
          const rawStartSec = Math.floor(plan.stepBackFrom(cursorEndSec * 1000) / (alignSec * 1000)) * alignSec;
          const alignedTargetSec = Math.floor(targetStartSec / alignSec) * alignSec;
          const chunkStartSec = Math.max(alignedTargetSec, Math.min(rawStartSec, cursorEndSec - alignSec));
          if (chunkStartSec >= cursorEndSec) break;
          const startTimeIso = new Date(chunkStartSec * 1000).toISOString();
          const endTimeIso = new Date(cursorEndSec * 1000).toISOString();
          const fetchedMap = await mcpClient.getEquityHistoricals(
            { symbols: [sym], interval, bounds, startTimeIso, endTimeIso },
            RequestLane.BACKGROUND,
          );
          if (getIsClosing() || shutdownSignal?.aborted || reqEpoch !== getChartCacheEpoch()) {
            break;
          }
          const entry = fetchedMap.get(sym);
          if (!entry) {
            break;
          }
          const fetchedBars = entry.bars;
          await pgCandleCache.upsertBars(sym, interval, bounds, fetchedBars, chunkStartSec, cursorEndSec);
          if (fetchedBars.length > 0 && !getIsClosing() && reqEpoch === getChartCacheEpoch()) {
            const curCached = chartCandlesCache.get(cacheKey);
            if (curCached) {
              const merged = mergeCandleBars(fetchedBars, curCached.data.bars, maxBars);
              const nextCov: CandleCoverage = curCached.coverage
                ? {
                    earliestFetchedSec: Math.min(curCached.coverage.earliestFetchedSec, chunkStartSec),
                    latestFetchedSec: Math.max(curCached.coverage.latestFetchedSec, cursorEndSec),
                  }
                : {
                    earliestFetchedSec: chunkStartSec,
                    latestFetchedSec: cursorEndSec,
                  };
              setChartCandlesCacheEntry(
                cacheKey,
                { ...curCached.data, bars: merged },
                curCached.fetchedAtMs,
                nextCov,
              );
            }
          }
          cursorEndSec = chunkStartSec;
        }
      } catch {
        // Best-effort background backfill; next refresh can retry cleanly
      } finally {
        candleBackfillInFlight.delete(cacheKey);
      }
    })();
  }

  app.get('/api/v1/charts/candles', async (req, reply) => {
    try {
      if (initPersistence) {
        await initPersistence();
      }
      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawSymbols =
        typeof q['symbols'] === 'string' && q['symbols'].trim().length > 0
          ? q['symbols']
          : 'SPY,QQQ,NVDA,TSLA';
      const parsedSymbols = [
        ...new Set(
          rawSymbols
            .split(',')
            .map((s) => s.trim().toUpperCase())
            .filter((s) => /^[A-Z0-9.\-^]{1,12}$/.test(s)),
        ),
      ].slice(0, 12);
      const symbols = parsedSymbols.length > 0 ? parsedSymbols : ['SPY', 'QQQ', 'NVDA', 'TSLA'];

      const interval = ChartIntervalSchema.parse(
        typeof q['interval'] === 'string' && q['interval'].trim().length > 0 ? q['interval'].trim() : '5minute',
      );
      const bounds = ChartBoundsSchema.parse(
        typeof q['bounds'] === 'string' && q['bounds'].trim().length > 0 ? q['bounds'].trim() : 'regular',
      );

      const ttlMs = CHART_CANDLE_TTL_MS_BY_INTERVAL[interval];
      const nowMs = clock.now();
      const nowSec = Math.floor(nowMs / 1000);
      const stepSec = INTERVAL_STEP_SEC[interval];
      const maxBars = getMaxReturnedBars(interval, bounds);
      const getSymTargetStartSec = (sym: string): number =>
        getEffectiveTargetHistoryStartSec(nowMs, mcpClient.isKnownIndexSymbol(sym), interval, bounds);
      const getSymReadFromSec = (sym: string): number => {
        const isIndex = mcpClient.isKnownIndexSymbol(sym);
        const anchorMs = getHistoryAnchorEndMs(nowMs, isIndex, interval, bounds);
        return getTargetHistoryStartSec(anchorMs, interval, bounds);
      };
      const charts: Record<string, SymbolCandles> = {};
      const inFlightToAwait: Array<{ sym: string; promise: Promise<SymbolCandles | null> }> = [];
      const missingSymbols: string[] = [];

      for (const sym of symbols) {
        const cacheKey = `${sym}:${interval}:${bounds}`;
        const cached = chartCandlesCache.get(cacheKey);
        if (cached && nowMs - cached.fetchedAtMs < ttlMs) {
          charts[sym] = cached.data;
        } else {
          const existingInFlight = chartCandlesInFlight.get(cacheKey);
          if (existingInFlight) {
            inFlightToAwait.push({ sym, promise: existingInFlight });
          } else {
            missingSymbols.push(sym);
          }
        }
      }

      const pgReady = Boolean(pgCandleCache?.isReady());
      if (missingSymbols.length > 0 && (mcpClient.getTransportState() === 'READY' || pgReady)) {
        const reqEpoch = getChartCacheEpoch();
        const batchResultPromise = (async (): Promise<
          Map<string, { data: SymbolCandles; coverage: CandleCoverage | null }>
        > => {
          const out = new Map<string, { data: SymbolCandles; coverage: CandleCoverage | null }>();
          const pgBySym = new Map<string, PgCandleSeriesResult>();
          if (pgReady && pgCandleCache) {
            const pgFetchSymbols: string[] = [];
            for (const sym of missingSymbols) {
              const cacheKey = `${sym}:${interval}:${bounds}`;
              const warm = chartCandlesCache.get(cacheKey);
              const warmCov = warm?.coverage ?? null;
              const isIndex = mcpClient.isKnownIndexSymbol(sym);
              const symTargetStartSec = getSymTargetStartSec(sym);
              const symAnchorMs = getHistoryAnchorEndMs(nowMs, isIndex, interval, bounds);
              const alignSec = interval === '15minute' ? 900 : 60;
              const plan = getHistoryChunkPlan(isIndex, interval, bounds);
              const oneChunkBackSec =
                Math.floor(plan.stepBackFrom(symAnchorMs) / (alignSec * 1000)) * alignSec;
              if (
                warm &&
                warm.data.bars.length > 0 &&
                warmCov &&
                warmCov.earliestFetchedSec <= symTargetStartSec + stepSec &&
                warmCov.latestFetchedSec >= oneChunkBackSec
              ) {
                pgBySym.set(sym, { bars: warm.data.bars, coverage: warmCov });
              } else {
                pgFetchSymbols.push(sym);
              }
            }
            if (pgFetchSymbols.length > 0) {
              const pgEntries = await Promise.all(
                pgFetchSymbols.map(async (sym) => ({
                  sym,
                  res: await pgCandleCache.getSeries(
                    sym,
                    interval,
                    bounds,
                    getSymReadFromSec(sym),
                    maxBars,
                  ),
                })),
              );
              for (const { sym, res } of pgEntries) {
                pgBySym.set(sym, res);
              }
            }
          }

          if (mcpClient.getTransportState() !== 'READY') {
            for (const sym of missingSymbols) {
              const pgSeries = pgBySym.get(sym);
              if (pgSeries && pgSeries.bars.length > 0) {
                out.set(sym, {
                  data: {
                    symbol: sym,
                    interval,
                    bounds,
                    bars: pgSeries.bars,
                    asOfMs: nowMs,
                  },
                  coverage: pgSeries.coverage,
                });
              }
            }
            return out;
          }

          // When PG is not active (e.g., sim mode / unit tests), preserve single batched MCP call
          if (!pgReady || !pgCandleCache) {
            const fetchedMap = await mcpClient.getEquityHistoricals(
              { symbols: missingSymbols, interval, bounds },
              RequestLane.INTERACTIVE,
            );
            for (const [sym, entry] of fetchedMap.entries()) {
              out.set(sym, { data: entry, coverage: null });
            }
            return out;
          }

          const overlapSec = Math.max(stepSec * 2, 900);
          const incrementalEquitySyms: string[] = [];
          const incrementalIndexSyms: string[] = [];
          const coldSyms: string[] = [];
          let minIncEqStartSec = nowSec;
          let minIncIdxStartSec = nowSec;

          for (const sym of missingSymbols) {
            const pgSeries = pgBySym.get(sym);
            const cov = pgSeries?.coverage;
            const isIndex = mcpClient.isKnownIndexSymbol(sym);
            const symTargetStartSec = getSymTargetStartSec(sym);
            const symAnchorMs = getHistoryAnchorEndMs(nowMs, isIndex, interval, bounds);
            const alignSec = interval === '15minute' ? 900 : 60;
            const plan = getHistoryChunkPlan(isIndex, interval, bounds);
            const oneChunkBackSec =
              Math.floor(plan.stepBackFrom(symAnchorMs) / (alignSec * 1000)) * alignSec;
            if (
              cov &&
              cov.earliestFetchedSec <= symTargetStartSec + stepSec &&
              cov.latestFetchedSec >= oneChunkBackSec
            ) {
              const effectiveLatestSec = Math.min(cov.latestFetchedSec, Math.floor(symAnchorMs / 1000));
              const rawTail = Math.max(
                symTargetStartSec,
                oneChunkBackSec,
                effectiveLatestSec - overlapSec,
              );
              const symTailStart = Math.floor(rawTail / alignSec) * alignSec;
              if (isIndex) {
                incrementalIndexSyms.push(sym);
                if (symTailStart < minIncIdxStartSec) minIncIdxStartSec = symTailStart;
              } else {
                incrementalEquitySyms.push(sym);
                if (symTailStart < minIncEqStartSec) minIncEqStartSec = symTailStart;
              }
            } else {
              coldSyms.push(sym);
            }
          }

          const branches: Array<Promise<void>> = [];

          const runIncrementalGroup = (
            groupSyms: string[],
            groupStartSec: number,
            alignSec: number,
            endBoundarySec?: number,
          ): Promise<void> =>
            (async () => {
              let alignedStartSec = Math.floor(groupStartSec / alignSec) * alignSec;
              if (endBoundarySec !== undefined && alignedStartSec >= endBoundarySec) {
                alignedStartSec = endBoundarySec - alignSec;
              }
              const startTimeIso = new Date(alignedStartSec * 1000).toISOString();
              const endTimeIso =
                endBoundarySec !== undefined
                  ? new Date(endBoundarySec * 1000).toISOString()
                  : undefined;
              const fetchedMap = await mcpClient.getEquityHistoricals(
                {
                  symbols: groupSyms,
                  interval,
                  bounds,
                  startTimeIso,
                  ...(endTimeIso ? { endTimeIso } : {}),
                },
                RequestLane.INTERACTIVE,
              );
              const fetchedAt = clock.now();
              const latestCovSec =
                endBoundarySec !== undefined
                  ? Math.min(Math.floor(fetchedAt / 1000), endBoundarySec)
                  : Math.floor(fetchedAt / 1000);
              await Promise.all(
                groupSyms.map(async (sym) => {
                  const pgSeries = pgBySym.get(sym);
                  const fetchedEntry = fetchedMap.get(sym);
                  const fetchedBars = fetchedEntry?.bars ?? [];
                  if (fetchedEntry) {
                    await pgCandleCache.upsertBars(
                      sym,
                      interval,
                      bounds,
                      fetchedBars,
                      alignedStartSec,
                      latestCovSec,
                    );
                  }
                  const mergedBars = mergeCandleBars(pgSeries?.bars ?? [], fetchedBars, maxBars);
                  if (mergedBars.length > 0 || fetchedEntry) {
                    const prevCov = pgSeries?.coverage ?? null;
                    const nextCov: CandleCoverage | null = fetchedEntry
                      ? prevCov
                        ? {
                            earliestFetchedSec: Math.min(prevCov.earliestFetchedSec, alignedStartSec),
                            latestFetchedSec: Math.max(prevCov.latestFetchedSec, latestCovSec),
                          }
                        : { earliestFetchedSec: alignedStartSec, latestFetchedSec: latestCovSec }
                      : prevCov;
                    out.set(sym, {
                      data: {
                        symbol: sym,
                        interval,
                        bounds,
                        bars: mergedBars,
                        asOfMs: fetchedEntry?.asOfMs ?? fetchedAt,
                      },
                      coverage: nextCov,
                    });
                  }
                }),
              );
            })();

          if (incrementalEquitySyms.length > 0) {
            const eqAlignSec = interval === '15minute' ? 900 : 60;
            const eqAnchorMs = getHistoryAnchorEndMs(nowMs, false, interval, bounds);
            const eqEndBoundarySec =
              eqAnchorMs < nowMs
                ? Math.floor(eqAnchorMs / (eqAlignSec * 1000)) * eqAlignSec
                : undefined;
            branches.push(
              runIncrementalGroup(
                incrementalEquitySyms,
                minIncEqStartSec,
                eqAlignSec,
                eqEndBoundarySec,
              ),
            );
          }
          if (incrementalIndexSyms.length > 0) {
            const idxAlignSec = interval === '15minute' ? 900 : 60;
            const idxAnchorMs = getHistoryAnchorEndMs(nowMs, true, interval, bounds);
            const idxEndBoundarySec =
              idxAnchorMs < nowMs
                ? Math.floor(idxAnchorMs / (idxAlignSec * 1000)) * idxAlignSec
                : undefined;
            branches.push(
              runIncrementalGroup(
                incrementalIndexSyms,
                minIncIdxStartSec,
                idxAlignSec,
                idxEndBoundarySec,
              ),
            );
          }

          if (coldSyms.length > 0) {
            branches.push(
              (async () => {
                // Chunk 1: compute explicit start_time (and anchored end_time during closed sessions) from `nowMs`
                // so Chunk 1 fetch, PG coverage, and Chunk 2 `end_time` never diverge across a clock boundary.
                const coldAlignSec = interval === '15minute' ? 900 : 60;
                const coldEqSyms = coldSyms.filter((s) => !mcpClient.isKnownIndexSymbol(s));
                const coldIdxSyms = coldSyms.filter((s) => mcpClient.isKnownIndexSymbol(s));
                const coldIdxSet = new Set(coldIdxSyms);

                const computeColdChunkWindow = (isIndex: boolean): {
                  chunk1StartSec: number;
                  endBoundarySec?: number;
                } => {
                  const symTargetStartSec = getEffectiveTargetHistoryStartSec(
                    nowMs,
                    isIndex,
                    interval,
                    bounds,
                  );
                  const symAnchorMs = getHistoryAnchorEndMs(nowMs, isIndex, interval, bounds);
                  const plan = getHistoryChunkPlan(isIndex, interval, bounds);
                  const endBoundarySec =
                    symAnchorMs < nowMs
                      ? Math.floor(symAnchorMs / (coldAlignSec * 1000)) * coldAlignSec
                      : undefined;
                  const alignedAnchorMs =
                    endBoundarySec !== undefined ? endBoundarySec * 1000 : symAnchorMs;
                  const chunk1StartSec = Math.max(
                    Math.floor(symTargetStartSec / coldAlignSec) * coldAlignSec,
                    Math.floor(plan.stepBackFrom(alignedAnchorMs) / (coldAlignSec * 1000)) *
                      coldAlignSec,
                  );
                  return { chunk1StartSec, endBoundarySec };
                };

                const eqWindow = coldEqSyms.length > 0 ? computeColdChunkWindow(false) : null;
                const idxWindow = coldIdxSyms.length > 0 ? computeColdChunkWindow(true) : null;

                const chunk1Fetches: Array<Promise<Map<string, SymbolCandles>>> = [];
                if (coldEqSyms.length > 0 && eqWindow) {
                  chunk1Fetches.push(
                    mcpClient.getEquityHistoricals(
                      {
                        symbols: coldEqSyms,
                        interval,
                        bounds,
                        startTimeIso: new Date(eqWindow.chunk1StartSec * 1000).toISOString(),
                        ...(eqWindow.endBoundarySec !== undefined
                          ? { endTimeIso: new Date(eqWindow.endBoundarySec * 1000).toISOString() }
                          : {}),
                      },
                      RequestLane.INTERACTIVE,
                    ),
                  );
                }
                if (coldIdxSyms.length > 0 && idxWindow) {
                  chunk1Fetches.push(
                    mcpClient.getEquityHistoricals(
                      {
                        symbols: coldIdxSyms,
                        interval,
                        bounds,
                        startTimeIso: new Date(idxWindow.chunk1StartSec * 1000).toISOString(),
                        ...(idxWindow.endBoundarySec !== undefined
                          ? { endTimeIso: new Date(idxWindow.endBoundarySec * 1000).toISOString() }
                          : {}),
                      },
                      RequestLane.INTERACTIVE,
                    ),
                  );
                }
                const chunk1Settled = await Promise.allSettled(chunk1Fetches);
                const fetchedChunk1 = new Map<string, SymbolCandles>();
                let chunk1FirstErr: unknown = null;
                let chunk1FatalErr: unknown = null;
                for (const res of chunk1Settled) {
                  if (res.status === 'fulfilled') {
                    for (const [sym, series] of res.value.entries()) {
                      fetchedChunk1.set(sym, series);
                    }
                  } else {
                    if (chunk1FirstErr === null) chunk1FirstErr = res.reason;
                    if (
                      chunk1FatalErr === null &&
                      (res.reason instanceof AuthRequiredError || res.reason instanceof AbortError)
                    ) {
                      chunk1FatalErr = res.reason;
                    }
                  }
                }
                if (chunk1FatalErr !== null) throw chunk1FatalErr;
                if (fetchedChunk1.size === 0 && chunk1FirstErr !== null) throw chunk1FirstErr;

                const chunk1DoneMs = clock.now();
                const chunk1DoneSec = Math.floor(chunk1DoneMs / 1000);
                const syncChunk2Syms: Array<{
                  sym: string;
                  chunk1StartSec: number;
                  chunk2StartSec: number;
                }> = [];
                const mergedBySym = new Map<
                  string,
                  {
                    bars: CandleBar[];
                    earliestSec: number;
                    latestSec: number;
                    asOfMs: number;
                    targetStartSec: number;
                  }
                >();

                await Promise.all(
                  coldSyms.map(async (sym) => {
                    const pgSeries = pgBySym.get(sym);
                    const isIndex = coldIdxSet.has(sym);
                    const symTargetStartSec = getEffectiveTargetHistoryStartSec(
                      nowMs,
                      isIndex,
                      interval,
                      bounds,
                    );
                    const plan = getHistoryChunkPlan(isIndex, interval, bounds);
                    const win = isIndex ? idxWindow! : eqWindow!;
                    const chunk1StartSec = win.chunk1StartSec;
                    const latestCovSec =
                      win.endBoundarySec !== undefined
                        ? Math.min(chunk1DoneSec, win.endBoundarySec)
                        : chunk1DoneSec;
                    const entry1 = fetchedChunk1.get(sym);
                    const bars1 = entry1?.bars ?? [];
                    if (entry1) {
                      await pgCandleCache.upsertBars(
                        sym,
                        interval,
                        bounds,
                        bars1,
                        chunk1StartSec,
                        latestCovSec,
                      );
                    }
                    const merged = mergeCandleBars(pgSeries?.bars ?? [], bars1, maxBars);
                    // Only carry forward prior PG earliestFetchedSec if prior coverage is contiguous
                    // with chunk1StartSec; if disjoint after a multi-day gap, walk back across the hole.
                    const isContiguousWithPrior = Boolean(
                      pgSeries?.coverage &&
                        pgSeries.coverage.latestFetchedSec >= chunk1StartSec - Math.max(stepSec * 2, 900),
                    );
                    const earliestCov = isContiguousWithPrior
                      ? Math.min(pgSeries!.coverage!.earliestFetchedSec, chunk1StartSec)
                      : chunk1StartSec;
                    mergedBySym.set(sym, {
                      bars: merged,
                      earliestSec: earliestCov,
                      latestSec: latestCovSec,
                      asOfMs: entry1?.asOfMs ?? chunk1DoneMs,
                      targetStartSec: symTargetStartSec,
                    });
                    if (
                      entry1 &&
                      plan.maxSyncChunks >= 2 &&
                      earliestCov > symTargetStartSec + stepSec
                    ) {
                      const rawChunk2Start =
                        Math.floor(plan.stepBackFrom(chunk1StartSec * 1000) / (coldAlignSec * 1000)) *
                        coldAlignSec;
                      const chunk2StartSec = Math.max(
                        Math.floor(symTargetStartSec / coldAlignSec) * coldAlignSec,
                        Math.min(rawChunk2Start, chunk1StartSec - coldAlignSec),
                      );
                      if (chunk2StartSec < chunk1StartSec) {
                        syncChunk2Syms.push({ sym, chunk1StartSec, chunk2StartSec });
                      }
                    }
                  }),
                );

                // Chunk 2 (sync) for 2-chunk intervals like 5m 24_5 equities so full 20+ trading days arrive immediately
                const syncChunk2FailedSyms = new Set<string>();
                if (syncChunk2Syms.length > 0) {
                  try {
                    const minStartSec = Math.min(...syncChunk2Syms.map((s) => s.chunk2StartSec));
                    const maxEndSec = Math.max(...syncChunk2Syms.map((s) => s.chunk1StartSec));
                    const fetchedChunk2 = await mcpClient.getEquityHistoricals(
                      {
                        symbols: syncChunk2Syms.map((s) => s.sym),
                        interval,
                        bounds,
                        startTimeIso: new Date(minStartSec * 1000).toISOString(),
                        endTimeIso: new Date(maxEndSec * 1000).toISOString(),
                      },
                      RequestLane.INTERACTIVE,
                    );
                    await Promise.all(
                      syncChunk2Syms.map(async ({ sym, chunk1StartSec, chunk2StartSec }) => {
                        const entry2 = fetchedChunk2.get(sym);
                        const bars2 = entry2?.bars ?? [];
                        if (entry2) {
                          await pgCandleCache.upsertBars(
                            sym,
                            interval,
                            bounds,
                            bars2,
                            chunk2StartSec,
                            chunk1StartSec,
                          );
                        } else {
                          syncChunk2FailedSyms.add(sym);
                        }
                        const cur = mergedBySym.get(sym);
                        if (cur) {
                          cur.bars = mergeCandleBars(bars2, cur.bars, maxBars);
                          if (entry2) {
                            cur.earliestSec = Math.min(cur.earliestSec, chunk2StartSec);
                          }
                        }
                      }),
                    );
                  } catch (chunk2Err) {
                    if (chunk2Err instanceof AuthRequiredError || chunk2Err instanceof AbortError) {
                      throw chunk2Err;
                    }
                    // Preserve already-fetched Chunk 1 bars and let background backfill retry Chunk 2
                    for (const { sym } of syncChunk2Syms) {
                      syncChunk2FailedSyms.add(sym);
                    }
                  }
                }

                for (const sym of coldSyms) {
                  const state = mergedBySym.get(sym);
                  if (state && (state.bars.length > 0 || fetchedChunk1.has(sym))) {
                    out.set(sym, {
                      data: {
                        symbol: sym,
                        interval,
                        bounds,
                        bars: state.bars,
                        asOfMs: state.asOfMs,
                      },
                      coverage: fetchedChunk1.has(sym)
                        ? {
                            earliestFetchedSec: state.earliestSec,
                            latestFetchedSec: Math.max(state.earliestSec, state.latestSec),
                          }
                        : (pgBySym.get(sym)?.coverage ?? null),
                    });
                    if (fetchedChunk1.has(sym) && state.earliestSec > state.targetStartSec + stepSec) {
                      scheduleCandleBackfill({
                        sym,
                        interval,
                        bounds,
                        earliestCoveredSec: state.earliestSec,
                        targetStartSec: state.targetStartSec,
                        reqEpoch,
                        ...(syncChunk2FailedSyms.has(sym) ? { completedChunks: 1 } : {}),
                      });
                    }
                  }
                }
              })(),
            );
          }

          const settled = await Promise.allSettled(branches);
          let firstFatalErr: unknown = null;
          let firstAnyErr: unknown = null;
          let rejectedCount = 0;
          for (const r of settled) {
            if (r.status === 'rejected') {
              rejectedCount += 1;
              if (firstAnyErr === null) firstAnyErr = r.reason;
              if (
                firstFatalErr === null &&
                (r.reason instanceof AuthRequiredError || r.reason instanceof AbortError)
              ) {
                firstFatalErr = r.reason;
              }
            }
          }
          if (firstFatalErr !== null) {
            throw firstFatalErr;
          }
          // Fall back to cached PG bars for any symbol whose branch failed transiently
          for (const sym of missingSymbols) {
            if (!out.has(sym)) {
              const pgSeries = pgBySym.get(sym);
              if (pgSeries && pgSeries.bars.length > 0) {
                out.set(sym, {
                  data: {
                    symbol: sym,
                    interval,
                    bounds,
                    bars: pgSeries.bars,
                    asOfMs: nowMs,
                  },
                  coverage: pgSeries.coverage,
                });
              }
            }
          }
          if (rejectedCount === branches.length && branches.length > 0 && out.size === 0 && firstAnyErr !== null) {
            throw firstAnyErr;
          }
          return out;
        })();

        for (const sym of missingSymbols) {
          const cacheKey = `${sym}:${interval}:${bounds}`;
          const symPromise = batchResultPromise
            .then((fetchedMap) => {
              const entry = fetchedMap.get(sym) ?? null;
              if (entry && reqEpoch === getChartCacheEpoch()) {
                setChartCandlesCacheEntry(cacheKey, entry.data, clock.now(), entry.coverage);
              }
              return entry?.data ?? null;
            })
            .finally(() => {
              if (chartCandlesInFlight.get(cacheKey) === symPromise) {
                chartCandlesInFlight.delete(cacheKey);
              }
            });
          chartCandlesInFlight.set(cacheKey, symPromise);
          inFlightToAwait.push({ sym, promise: symPromise });
        }
      }

      if (inFlightToAwait.length > 0) {
        const settled = await Promise.allSettled(
          inFlightToAwait.map(async ({ sym, promise }) => ({ sym, data: await promise })),
        );
        let firstFatalErr: unknown = null;
        let firstAnyErr: unknown = null;
        for (let i = 0; i < settled.length; i++) {
          const res = settled[i]!;
          const { sym } = inFlightToAwait[i]!;
          const cacheKey = `${sym}:${interval}:${bounds}`;
          if (res.status === 'fulfilled') {
            if (res.value.data) {
              charts[sym] = res.value.data;
            } else {
              const stale = chartCandlesCache.get(cacheKey);
              if (stale) {
                charts[sym] = stale.data;
              }
            }
          } else {
            if (firstAnyErr === null) firstAnyErr = res.reason;
            if (
              firstFatalErr === null &&
              (res.reason instanceof AuthRequiredError || res.reason instanceof AbortError)
            ) {
              firstFatalErr = res.reason;
            }
            const stale = chartCandlesCache.get(cacheKey);
            if (stale) {
              charts[sym] = stale.data;
            }
          }
        }
        if (firstFatalErr !== null) {
          throw firstFatalErr;
        }
        if (Object.keys(charts).length === 0 && firstAnyErr !== null) {
          throw firstAnyErr;
        }
      }

      // Immutably merge any newer live underlying quote / developing today session bar
      // (never stamp a stale/unchanged quote into a future synthetic candle from poll wall-clock time,
      // and never mutate chartCandlesCache or pgCandleCache with synthetic bars).
      const mergeNowMs = clock.now();
      if (interval !== 'day' && interval !== 'week' && interval !== 'month') {
        for (const [sym, series] of Object.entries(charts)) {
          const liveSpotSubCents = underlyingQuotesCache.get(sym);
          const liveAsOfMs = underlyingQuoteAsOfCache.get(sym) ?? 0;
          const eq = equityQuoteCache.get(sym);
          const lastTradeAtMs = eq?.lastTradeAtMs ?? 0;
          const tradeTsMs =
            lastTradeAtMs > 0 ? lastTradeAtMs : isSimServer && liveAsOfMs > 0 ? liveAsOfMs : 0;
          if (tradeTsMs <= 0) continue;
          const isRecentTrade = mergeNowMs - tradeTsMs <= MAX_LIVE_EQUITY_QUOTE_STALENESS_MS;
          if (
            liveSpotSubCents &&
            liveSpotSubCents > 0 &&
            series.bars.length > 0 &&
            isRecentTrade &&
            isMarketOpenForChartBounds(tradeTsMs, bounds, sym, {
              isOption: false,
              isIndex: mcpClient.isKnownIndexSymbol(sym),
            })
          ) {
            const spotDollars = Number((liveSpotSubCents / SUBCENTS_PER_DOLLAR).toFixed(4));
            const lastBar = series.bars[series.bars.length - 1]!;
            if (tradeTsMs < lastBar.timeSec * 1000) continue;
            const tradeSec = Math.floor(tradeTsMs / 1000);
            const bucketSec = Math.floor(tradeSec / stepSec) * stepSec;
            const stitchedAsOfMs = Math.max(series.asOfMs, liveAsOfMs, tradeTsMs);
            if (bucketSec > lastBar.timeSec) {
              if (lastTradeAtMs === 0 && spotDollars === lastBar.close) continue;
              const syntheticBar: CandleBar = {
                timeSec: bucketSec,
                open: spotDollars,
                high: spotDollars,
                low: spotDollars,
                close: spotDollars,
                volume: 0,
              };
              const mergedBars = [...series.bars, syntheticBar].slice(-maxBars);
              charts[sym] = {
                ...series,
                bars: mergedBars,
                asOfMs: stitchedAsOfMs,
              };
            } else if (bucketSec === lastBar.timeSec) {
              // Require a recently polled quote for same-bucket overrides so an older LRU cache entry
              // cannot overwrite a fresher historical bar's close backwards.
              const isRecentlyPolledQuote =
                liveAsOfMs > 0 &&
                (liveAsOfMs >= series.asOfMs - 15_000 || mergeNowMs - liveAsOfMs <= 30_000);
              if (!isRecentlyPolledQuote) continue;
              if (
                spotDollars === lastBar.close &&
                spotDollars >= lastBar.low &&
                spotDollars <= lastBar.high
              ) {
                continue;
              }
              const updatedLast: CandleBar = {
                ...lastBar,
                close: spotDollars,
                high: Math.max(lastBar.high, spotDollars),
                low: Math.min(lastBar.low, spotDollars),
              };
              charts[sym] = {
                ...series,
                bars: [...series.bars.slice(0, -1), updatedLast],
                asOfMs: stitchedAsOfMs,
              };
            }
          }
        }
      } else {
        // Interday (`day` / `week` / `month`): Robinhood's historicals endpoint typically omits
        // today's developing session bar until overnight EOD settlement. Once today's US RTH
        // session has opened (>= 09:30 ET on a trading day), synthesize today's real RTH OHLCV
        // from cached/batched 5m intraday bars + live RTH quotes without polluting PG/LRU caches.
        const rthWindow = getUsEquityRegularSessionWindowMs(mergeNowMs);
        if (rthWindow && mergeNowMs >= rthWindow.openMs) {
          const rthOpenSec = Math.floor(rthWindow.openMs / 1000);
          const rthCloseSec = Math.floor(rthWindow.closeMs / 1000);
          const todayPeriodKey = getInterdayPeriodKey(rthWindow.dateStr, interval);
          const todayPeriodStartSec = getInterdayPeriodStartUtcSec(rthWindow.dateStr, interval);
          const symsNeedingTodayOhlc: string[] = [];

          for (const [sym, series] of Object.entries(charts)) {
            if (series.bars.length === 0) continue;
            const lastBar = series.bars[series.bars.length - 1]!;
            const lastDateStr = getInterdayBarDateStr(lastBar.timeSec);
            const lastPeriodKey = getInterdayPeriodKey(lastDateStr, interval);
            if (!lastPeriodKey || !todayPeriodKey) continue;
            if (interval === 'day') {
              // Only fetch auxiliary today RTH OHLCV when Robinhood omitted today's daily candle
              if (lastPeriodKey < todayPeriodKey) {
                symsNeedingTodayOhlc.push(sym);
              }
            } else if (lastPeriodKey <= todayPeriodKey) {
              // For week/month, update current period or append new period when week/month rolled
              symsNeedingTodayOhlc.push(sym);
            }
          }

          const todayRthBySym = new Map<string, { bar: CandleBar | null; fetchedAtMs: number }>();
          const inFlightToAwaitToday: Array<{
            sym: string;
            promise: Promise<{ bar: CandleBar | null; fetchedAtMs: number }>;
          }> = [];
          const symsToFetchToday: string[] = [];
          const currentEpoch = getChartCacheEpoch();

          for (const sym of symsNeedingTodayOhlc) {
            // Step 1: 0-MCP-call reuse from already-warm intraday chartCandlesCache (filtered strictly to RTH)
            let fromCandleCache: { bar: CandleBar; fetchedAtMs: number } | null = null;
            for (const srcIv of TODAY_RTH_INTRADAY_SOURCE_INTERVALS) {
              for (const srcBounds of TODAY_RTH_INTRADAY_SOURCE_BOUNDS) {
                const cachedIntraday = chartCandlesCache.get(`${sym}:${srcIv}:${srcBounds}`);
                if (!cachedIntraday) continue;
                if (
                  !isTodayRthEntryFresh(
                    cachedIntraday.fetchedAtMs,
                    true,
                    mergeNowMs,
                    rthWindow.closeMs,
                    60_000,
                  )
                ) {
                  continue;
                }
                const agg = aggregateRthSessionBar(cachedIntraday.data.bars, rthOpenSec, rthCloseSec);
                if (agg) {
                  fromCandleCache = { bar: agg, fetchedAtMs: cachedIntraday.fetchedAtMs };
                  break;
                }
              }
              if (fromCandleCache) break;
            }
            if (fromCandleCache) {
              todayRthBySym.set(sym, fromCandleCache);
              continue;
            }

            // Step 2: Check dedicated short-TTL todaySessionBarCache
            const cachedToday = todaySessionBarCache.get(sym);
            if (
              cachedToday &&
              cachedToday.epoch === currentEpoch &&
              cachedToday.dateStr === rthWindow.dateStr &&
              isTodayRthEntryFresh(
                cachedToday.fetchedAtMs,
                cachedToday.bar !== null,
                mergeNowMs,
                rthWindow.closeMs,
                30_000,
              )
            ) {
              todayRthBySym.set(sym, { bar: cachedToday.bar, fetchedAtMs: cachedToday.fetchedAtMs });
              continue;
            }

            // Step 3: Coalesce concurrent requests (scoped by chartCacheEpoch) or queue for single batched 5m fetch
            const inFlightKey = `${currentEpoch}:${sym}:${rthWindow.dateStr}`;
            const existingInFlight = todaySessionBarInFlight.get(inFlightKey);
            if (existingInFlight) {
              inFlightToAwaitToday.push({ sym, promise: existingInFlight });
            } else {
              symsToFetchToday.push(sym);
            }
          }

          if (symsToFetchToday.length > 0 && mcpClient.getTransportState() === 'READY') {
            const batchFetchPromise = (async (): Promise<
              Map<string, { bar: CandleBar | null; fetchedAtMs: number }>
            > => {
              const result = new Map<string, { bar: CandleBar | null; fetchedAtMs: number }>();
              const startTimeIso = new Date(rthWindow.openMs).toISOString();
              const endTimeIso =
                mergeNowMs >= rthWindow.closeMs
                  ? new Date(rthWindow.closeMs).toISOString()
                  : undefined;
              const fetchedAtMs = clock.now();
              try {
                for (let offset = 0; offset < symsToFetchToday.length; offset += 20) {
                  const chunk = symsToFetchToday.slice(offset, offset + 20);
                  const fetchedMap = await mcpClient.getEquityHistoricals(
                    {
                      symbols: chunk,
                      interval: '5minute',
                      bounds: 'regular',
                      startTimeIso,
                      ...(endTimeIso ? { endTimeIso } : {}),
                    },
                    RequestLane.INTERACTIVE,
                  );
                  const chunkDoneMs = clock.now();
                  for (const sym of chunk) {
                    const entry = fetchedMap.get(sym);
                    const agg = entry
                      ? aggregateRthSessionBar(entry.bars, rthOpenSec, rthCloseSec)
                      : null;
                    result.set(sym, { bar: agg, fetchedAtMs: entry?.asOfMs ?? chunkDoneMs });
                  }
                }
              } catch (err) {
                if (err instanceof AuthRequiredError || err instanceof AbortError) {
                  throw err;
                }
                // Non-fatal: degrade gracefully to live quote fallback or base historical bars
                for (const sym of symsToFetchToday) {
                  if (!result.has(sym)) {
                    result.set(sym, { bar: null, fetchedAtMs });
                  }
                }
              }
              return result;
            })();

            for (const sym of symsToFetchToday) {
              const inFlightKey = `${currentEpoch}:${sym}:${rthWindow.dateStr}`;
              const symPromise = batchFetchPromise
                .then((fetchedResult) => {
                  const res = fetchedResult.get(sym) ?? { bar: null, fetchedAtMs: clock.now() };
                  if (currentEpoch === getChartCacheEpoch()) {
                    setTodaySessionBarCacheEntry(sym, {
                      dateStr: rthWindow.dateStr,
                      bar: res.bar,
                      fetchedAtMs: res.fetchedAtMs,
                      epoch: currentEpoch,
                    });
                  }
                  return res;
                })
                .finally(() => {
                  if (todaySessionBarInFlight.get(inFlightKey) === symPromise) {
                    todaySessionBarInFlight.delete(inFlightKey);
                  }
                });
              todaySessionBarInFlight.set(inFlightKey, symPromise);
              inFlightToAwaitToday.push({ sym, promise: symPromise });
            }
          }

          if (inFlightToAwaitToday.length > 0) {
            const settledToday = await Promise.allSettled(
              inFlightToAwaitToday.map(async ({ sym, promise }) => ({ sym, res: await promise })),
            );
            for (const item of settledToday) {
              if (item.status === 'fulfilled') {
                todayRthBySym.set(item.value.sym, item.value.res);
              } else if (
                item.reason instanceof AuthRequiredError ||
                item.reason instanceof AbortError
              ) {
                throw item.reason;
              }
            }
          }

          // Merge today's developing RTH bar and/or live RTH quote immutably into each symbol series
          const mergePostFetchNowMs = clock.now();
          for (const [sym, series] of Object.entries(charts)) {
            if (series.bars.length === 0 || todayPeriodStartSec === null || !todayPeriodKey) continue;
            const lastBar = series.bars[series.bars.length - 1]!;
            const lastDateStr = getInterdayBarDateStr(lastBar.timeSec);
            const lastPeriodKey = getInterdayPeriodKey(lastDateStr, interval);
            if (!lastPeriodKey) continue;

            const liveSpotSubCents = underlyingQuotesCache.get(sym);
            const liveAsOfMs = underlyingQuoteAsOfCache.get(sym) ?? 0;
            const eq = equityQuoteCache.get(sym);
            const lastTradeAtMs = eq?.lastTradeAtMs ?? 0;
            const tradeTsMs =
              lastTradeAtMs > 0 ? lastTradeAtMs : isSimServer && liveAsOfMs > 0 ? liveAsOfMs : 0;
            const isInRthNow = mergePostFetchNowMs < rthWindow.closeMs;
            const hasLiveRthQuote =
              Boolean(liveSpotSubCents && liveSpotSubCents > 0) &&
              isInRthNow &&
              tradeTsMs >= rthWindow.openMs &&
              tradeTsMs < rthWindow.closeMs &&
              mergePostFetchNowMs - tradeTsMs <= MAX_LIVE_EQUITY_QUOTE_STALENESS_MS &&
              isMarketOpenForChartBounds(tradeTsMs, 'regular', sym, {
                isOption: false,
                isIndex: mcpClient.isKnownIndexSymbol(sym),
              });
            const spotDollars = hasLiveRthQuote
              ? Number((liveSpotSubCents! / SUBCENTS_PER_DOLLAR).toFixed(4))
              : null;

            const todayRthEntry = todayRthBySym.get(sym);
            let todayBar: CandleBar | null = todayRthEntry?.bar ? { ...todayRthEntry.bar } : null;
            let todayAsOfMs = todayRthEntry?.fetchedAtMs ?? 0;

            if (todayBar && spotDollars !== null) {
              const isFresherQuote =
                liveAsOfMs > 0 &&
                (liveAsOfMs >= todayAsOfMs - 15_000 || mergePostFetchNowMs - liveAsOfMs <= 30_000);
              if (isFresherQuote) {
                todayBar = {
                  ...todayBar,
                  high: Math.max(todayBar.high, spotDollars),
                  low: Math.min(todayBar.low, spotDollars),
                  close: spotDollars,
                };
                todayAsOfMs = Math.max(todayAsOfMs, liveAsOfMs, tradeTsMs);
              }
            } else if (!todayBar && spotDollars !== null) {
              // Fallback before the first 5m bar arrives right after 09:30 ET open
              todayBar = {
                timeSec: todayPeriodStartSec,
                open: spotDollars,
                high: spotDollars,
                low: spotDollars,
                close: spotDollars,
                volume: 0,
              };
              todayAsOfMs = Math.max(liveAsOfMs, tradeTsMs);
            }

            if (lastPeriodKey < todayPeriodKey) {
              if (todayBar && todayPeriodStartSec > lastBar.timeSec) {
                const appendedBar: CandleBar = {
                  ...todayBar,
                  timeSec: todayPeriodStartSec,
                };
                charts[sym] = {
                  ...series,
                  bars: [...series.bars, appendedBar].slice(-maxBars),
                  asOfMs: Math.max(series.asOfMs, todayAsOfMs),
                };
              }
            } else if (lastPeriodKey === todayPeriodKey) {
              if (interval === 'day') {
                const isRecentlyPolledQuote =
                  liveAsOfMs > 0 &&
                  (liveAsOfMs >= series.asOfMs - 15_000 || mergePostFetchNowMs - liveAsOfMs <= 30_000);
                if (
                  spotDollars !== null &&
                  isRecentlyPolledQuote &&
                  (spotDollars !== lastBar.close ||
                    spotDollars < lastBar.low ||
                    spotDollars > lastBar.high)
                ) {
                  const updatedLast: CandleBar = {
                    ...lastBar,
                    close: spotDollars,
                    high: Math.max(lastBar.high, spotDollars),
                    low: Math.min(lastBar.low, spotDollars),
                  };
                  charts[sym] = {
                    ...series,
                    bars: [...series.bars.slice(0, -1), updatedLast],
                    asOfMs: Math.max(series.asOfMs, liveAsOfMs, tradeTsMs),
                  };
                }
              } else if (todayBar) {
                const shouldUpdateClose = isInRthNow || todayAsOfMs >= series.asOfMs - 15_000;
                const nextHigh = Math.max(lastBar.high, todayBar.high);
                const nextLow = Math.min(lastBar.low, todayBar.low);
                const nextClose = shouldUpdateClose ? todayBar.close : lastBar.close;
                const nextVol = Math.max(lastBar.volume, todayBar.volume);
                if (
                  nextHigh !== lastBar.high ||
                  nextLow !== lastBar.low ||
                  nextClose !== lastBar.close ||
                  nextVol !== lastBar.volume
                ) {
                  const updatedLast: CandleBar = {
                    ...lastBar,
                    high: nextHigh,
                    low: nextLow,
                    close: nextClose,
                    volume: nextVol,
                  };
                  charts[sym] = {
                    ...series,
                    bars: [...series.bars.slice(0, -1), updatedLast],
                    asOfMs: Math.max(series.asOfMs, todayAsOfMs),
                  };
                }
              }
            }
          }
        }
      }

      const response: ChartsCandlesResponse = {
        ok: true,
        interval,
        bounds,
        charts,
        ...(!pgReady && mcpClient.getTransportState() !== 'READY' ? { transportReady: false } : {}),
      };
      return reply.code(200).send(response);
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.get('/api/v1/market/l2', async (req, reply) => {
    try {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const rawSym =
        typeof q['symbol'] === 'string' && q['symbol'].trim().length > 0
          ? q['symbol'].trim().toUpperCase()
          : getSelectedChainSymbol();
      if (!/^[A-Z0-9.\-^]{1,12}$/.test(rawSym)) {
        return reply.code(400).send({ error: 'Invalid symbol parameter', code: 'VALIDATION_ERROR' });
      }

      if (mcpClient.isKnownIndexSymbol(rawSym)) {
        return reply.code(200).send({ ok: true, book: null });
      }

      const nowMs = clock.now();
      const cached = priceBookCache.get(rawSym);
      if (cached && nowMs - cached.fetchedAtMs < l2BookTtlMs) {
        return reply.code(200).send({ ok: true, book: cached.book });
      }

      if (mcpClient.getTransportState() !== 'READY') {
        return reply.code(200).send({ ok: true, book: cached?.book ?? null });
      }

      let inFlight = priceBookInFlight.get(rawSym);
      if (!inFlight) {
        const reqEpoch = getEnrichmentEpoch();
        inFlight = mcpClient
          .getEquityPriceBook(rawSym, RequestLane.INTERACTIVE)
          .then((book) => {
            if (reqEpoch === getEnrichmentEpoch() && !getIsClosing()) {
              setPriceBookCacheEntry(rawSym, book, clock.now());
            }
            return book;
          })
          .finally(() => {
            if (priceBookInFlight.get(rawSym) === inFlight) {
              priceBookInFlight.delete(rawSym);
            }
          });
        priceBookInFlight.set(rawSym, inFlight);
      }

      const book = await inFlight;
      return reply.code(200).send({ ok: true, book });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.get('/api/v1/charts/option-candles', async (req, reply) => {
    try {
      const q = (req.query ?? {}) as Record<string, unknown>;
      const optionId = typeof q['optionId'] === 'string' ? q['optionId'].trim() : '';
      if (!optionId || !safeOptionIdRe.test(optionId)) {
        return reply.code(400).send({ error: 'Valid optionId query parameter is required', code: 'VALIDATION_ERROR' });
      }
      const interval = ChartIntervalSchema.parse(
        typeof q['interval'] === 'string' && q['interval'].trim().length > 0 ? q['interval'].trim() : '5minute',
      );
      const bounds = ChartBoundsSchema.parse(
        typeof q['bounds'] === 'string' && q['bounds'].trim().length > 0 ? q['bounds'].trim() : 'regular',
      );

      const knownQuote = quoteCache.get(optionId);
      const knownInst = instrumentCache.get(optionId);
      const knownPos =
        !knownQuote && !knownInst
          ? getOptionPositions().find((p) => p.optionId === optionId)
          : undefined;
      const optionUnderlying =
        knownQuote?.symbol && knownQuote.symbol !== 'UNKNOWN'
          ? knownQuote.symbol
          : knownInst?.symbol ?? knownPos?.symbol ?? null;
      const effectiveBounds: ChartBounds =
        optionUnderlying &&
        !isGthCurbEligibleSymbol(optionUnderlying) &&
        !knownQuote?.overnightMarkOnly
          ? 'regular'
          : bounds;
      const effectiveOptionTtlMs = Math.min(
        optionCandlesTtlMs,
        CHART_CANDLE_TTL_MS_BY_INTERVAL[interval],
      );

      const cacheKey = `${optionId}:${interval}:${effectiveBounds}`;
      const nowMs = clock.now();
      const stitchLiveOptionMark = (sourceBars: CandleBar[]): CandleBar[] => {
        if (sourceBars.length === 0) {
          return sourceBars;
        }
        const liveQuote = quoteCache.get(optionId);
        if (
          !liveQuote ||
          liveQuote.overnightStaleRth ||
          !Number.isFinite(liveQuote.markSubCents) ||
          liveQuote.markSubCents <= 0
        ) {
          return sourceBars;
        }
        const livePrice = liveQuote.markSubCents / SUBCENTS_PER_DOLLAR;
        if (!Number.isFinite(livePrice) || livePrice <= 0) return sourceBars;
        const mergeNowMs = clock.now();
        const rawUpdatedAtMs = liveQuote.quoteUpdatedAtMs ?? 0;
        const quoteTsMs =
          rawUpdatedAtMs > 0
            ? rawUpdatedAtMs
            : isSimServer && Number.isFinite(liveQuote.quoteAsOfMs) && liveQuote.quoteAsOfMs > 0
              ? liveQuote.quoteAsOfMs
              : 0;
        if (!Number.isFinite(quoteTsMs) || quoteTsMs <= 0) {
          return sourceBars;
        }
        const isInterday = interval === 'day' || interval === 'week' || interval === 'month';
        const stitchBounds = isInterday
          ? 'regular'
          : isGthCurbEligibleSymbol(liveQuote.symbol) || liveQuote.overnightMarkOnly
            ? effectiveBounds
            : 'regular';
        const canStitch =
          isSimServer ||
          ignoreMarketClosed ||
          isMarketOpenForChartBounds(quoteTsMs, stitchBounds, liveQuote.symbol, { isOption: true });
        if (!canStitch) return sourceBars;

        const last = sourceBars[sourceBars.length - 1]!;
        if (isInterday) {
          if (mergeNowMs - quoteTsMs > MAX_LIVE_EQUITY_QUOTE_STALENESS_MS) {
            return sourceBars;
          }
          const quoteEtDate = getEasternParts(quoteTsMs).dateStr;
          if (!isSimServer && !ignoreMarketClosed && !isUsEquityTradingDay(quoteEtDate)) {
            return sourceBars;
          }
          const lastKey = getInterdayPeriodKey(getInterdayBarDateStr(last.timeSec), interval);
          const quoteKey = getInterdayPeriodKey(quoteEtDate, interval);
          if (!lastKey || !quoteKey || quoteKey < lastKey) {
            return sourceBars;
          }
          if (quoteKey === lastKey) {
            if (livePrice === last.close && livePrice >= last.low && livePrice <= last.high) {
              return sourceBars;
            }
            const updatedLast: CandleBar = {
              ...last,
              high: Math.max(last.high, livePrice),
              low: Math.min(last.low, livePrice),
              close: livePrice,
            };
            return [...sourceBars.slice(0, -1), updatedLast];
          }
          const periodStartSec = getInterdayPeriodStartUtcSec(quoteEtDate, interval);
          if (periodStartSec === null || periodStartSec <= last.timeSec) {
            return sourceBars;
          }
          if (rawUpdatedAtMs <= 0 && livePrice === last.close) {
            return sourceBars;
          }
          const synthetic: CandleBar = {
            timeSec: periodStartSec,
            open: livePrice,
            high: livePrice,
            low: livePrice,
            close: livePrice,
            volume: 0,
          };
          return [...sourceBars, synthetic];
        }

        const stepSec = INTERVAL_STEP_SEC[interval] ?? 300;
        if (quoteTsMs < last.timeSec * 1000) {
          return sourceBars;
        }
        if (mergeNowMs - quoteTsMs >= Math.max(stepSec * 2, 120) * 1000) {
          return sourceBars;
        }
        const bucketSec = Math.floor(Math.floor(quoteTsMs / 1000) / stepSec) * stepSec;
        if (bucketSec === last.timeSec) {
          if (livePrice === last.close && livePrice >= last.low && livePrice <= last.high) {
            return sourceBars;
          }
          const updatedLast: CandleBar = {
            ...last,
            high: Math.max(last.high, livePrice),
            low: Math.min(last.low, livePrice),
            close: livePrice,
          };
          return [...sourceBars.slice(0, -1), updatedLast];
        }
        if (bucketSec > last.timeSec) {
          if (rawUpdatedAtMs <= 0 && livePrice === last.close) {
            return sourceBars;
          }
          const open = last.close;
          const synthetic: CandleBar = {
            timeSec: bucketSec,
            open,
            high: Math.max(open, livePrice),
            low: Math.min(open, livePrice),
            close: livePrice,
            volume: 0,
          };
          return [...sourceBars, synthetic];
        }
        return sourceBars;
      };

      const cached = optionCandlesCache.get(cacheKey);
      if (cached && nowMs - cached.fetchedAtMs < effectiveOptionTtlMs) {
        return reply.code(200).send({
          ok: true,
          optionId,
          interval,
          bounds: effectiveBounds,
          bars: stitchLiveOptionMark(cached.bars),
        });
      }

      if (mcpClient.getTransportState() !== 'READY') {
        return reply.code(200).send({
          ok: true,
          optionId,
          interval,
          bounds: effectiveBounds,
          bars: stitchLiveOptionMark(cached?.bars ?? []),
        });
      }

      let inFlight = optionCandlesInFlight.get(cacheKey);
      if (!inFlight) {
        const reqEpoch = getEnrichmentEpoch();
        const optionAnchorMs = getEquityHistoryAnchorEndMs(nowMs, interval, effectiveBounds);
        const startTimeIso = computeHistoricalStartIso(optionAnchorMs, interval, effectiveBounds);
        const endTimeIso =
          optionAnchorMs < nowMs ? new Date(optionAnchorMs).toISOString() : undefined;
        inFlight = mcpClient
          .getOptionHistoricals(
            optionId,
            interval,
            startTimeIso,
            RequestLane.INTERACTIVE,
            effectiveBounds,
            undefined,
            endTimeIso,
          )
          .then((bars) => {
            if (reqEpoch === getEnrichmentEpoch() && !getIsClosing()) {
              setOptionCandlesCacheEntry(cacheKey, bars, clock.now());
            }
            return bars;
          })
          .finally(() => {
            if (optionCandlesInFlight.get(cacheKey) === inFlight) {
              optionCandlesInFlight.delete(cacheKey);
            }
          });
        optionCandlesInFlight.set(cacheKey, inFlight);
      }

      const bars = await inFlight;
      return reply.code(200).send({
        ok: true,
        optionId,
        interval,
        bounds: effectiveBounds,
        bars: stitchLiveOptionMark(bars),
      });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  // -------------------------------------------------------------------------
  // Focus-Pin & Pre-Warm Option Quote Routes
  // -------------------------------------------------------------------------

  app.post('/api/v1/quotes/focus', async (req, reply) => {
    try {
      const body = z
        .object({
          optionId: z
            .string()
            .trim()
            .regex(safeOptionIdRe, 'Invalid optionId format')
            .nullable()
            .optional(),
          optionIds: z
            .array(z.string().trim().regex(safeOptionIdRe, 'Invalid optionId format'))
            .max(16)
            .optional(),
        })
        .parse(req.body ?? {});

      if (body.optionIds !== undefined) {
        setFocusedOptionIds(body.optionIds);
      } else {
        setFocusedOptionId(body.optionId ?? null);
      }
      const pinned = getFocusedOptionIds();
      return reply.code(200).send({ ok: true, optionId: getFocusedOptionId(), optionIds: pinned });
    } catch (err) {
      return sendDomainError(reply, err);
    }
  });

  app.post('/api/v1/quotes/warm', async (req, reply) => {
    try {
      const body = z
        .object({
          optionId: z.string().trim().regex(safeOptionIdRe, 'Invalid optionId format'),
          source: z.enum(['hover', 'intent']).optional(),
        })
        .parse(req.body ?? {});

      const source = body.source ?? 'intent';
      const nowMs = clock.now();
      const existing = quoteCache.get(body.optionId) ?? null;
      const existingAgeMs = existing ? nowMs - existing.quoteAsOfMs : Number.POSITIVE_INFINITY;
      const gov = mcpClient.getRateGovernor();

      // (a) Never warm during an active urgent trading saga
      if (gov.isUrgentSagaActive()) {
        return reply.code(200).send({ ok: true, quote: existing });
      }
      // (b) Skip if cached quote is already <=350ms fresh
      if (existing && existingAgeMs <= 350) {
        return reply.code(200).send({ ok: true, quote: existing });
      }
      // (c) Protect Lane 0's 3-token burst reserve:
      //     - Speculative hover warms ALWAYS require >=3.5 total tokens (even on cache miss)
      //     - Intent warms with <=750ms cached quote also skip when tokens < 3.5
      if (
        gov.getAvailableTotalTokens() < 3.5 &&
        (source === 'hover' || (existing !== null && existingAgeMs <= 750))
      ) {
        return reply.code(200).send({ ok: true, quote: existing });
      }
      // (d) Market session gating when live (not sim / not ignoreMarketClosed)
      let sessionState: string | null = null;
      if (!isSimServer && !ignoreMarketClosed) {
        const cachedInst = instrumentCache.get(body.optionId);
        const sym = existing?.symbol ?? cachedInst?.symbol;
        const exp = existing?.expirationDate ?? cachedInst?.expirationDate;
        const settle = existing?.settleOnOpen ?? cachedInst?.settleOnOpen;
        sessionState = getMarketSessionStatus(nowMs, sym, exp, settle).state;
        if (sessionState === 'CLOSED' && !existing?.overnightMarkOnly) {
          return reply.code(200).send({ ok: true, quote: existing });
        }
        if ((sessionState === 'EXTENDED_CURB' || existing?.overnightMarkOnly) && existingAgeMs <= 1_500) {
          return reply.code(200).send({ ok: true, quote: existing });
        }
      }

      if (mcpClient.getTransportState() !== 'READY') {
        return reply.code(200).send({ ok: true, quote: existing });
      }

      let inFlight = quoteWarmInFlight.get(body.optionId);
      if (!inFlight) {
        if (quoteWarmInFlight.size >= maxConcurrentQuoteWarms) {
          return reply.code(200).send({ ok: true, quote: existing });
        }
        const reqEpoch = getAuthSessionEpoch();
        const canDirectOvernight =
          !isSimServer &&
          !ignoreMarketClosed &&
          sessionState === 'EXTENDED_CURB' &&
          existing !== null &&
          existing.overnightMarkOnly === true &&
          !existing.overnightStaleRth &&
          (existing.quoteUpdatedAtMs ?? 0) > 0 &&
          isGthCurbEligibleSymbol(existing.symbol) &&
          typeof mcpClient.hasTool === 'function' &&
          mcpClient.hasTool('get_option_historicals') &&
          typeof mcpClient.refreshOvernightIndexOptionMarks === 'function';

        const fetchQuotePromise: Promise<Map<string, OptionContractQuote>> = canDirectOvernight
          ? mcpClient.refreshOvernightIndexOptionMarks([existing], RequestLane.INTERACTIVE)
          : (() => {
              const hints = new Map<string, OptionInstrumentInfo>();
              const cachedInst = instrumentCache.get(body.optionId);
              if (cachedInst) {
                hints.set(body.optionId, cachedInst);
              } else if (existing && existing.symbol !== 'UNKNOWN') {
                hints.set(body.optionId, {
                  optionId: existing.optionId,
                  chainId: existing.chainId,
                  symbol: existing.symbol,
                  expirationDate: existing.expirationDate,
                  strikeSubCents: existing.strikeSubCents,
                  optionType: existing.optionType,
                  multiplier: existing.multiplier,
                  minTicks: existing.minTicks,
                  tradable: true,
                  state: 'active',
                });
              }
              return mcpClient.getOptionQuotes(
                [body.optionId],
                RequestLane.INTERACTIVE,
                hints.size > 0 ? hints : undefined,
              );
            })();

        inFlight = fetchQuotePromise
          .then((fetched) => {
            if (reqEpoch !== getAuthSessionEpoch() || getIsClosing()) {
              return null;
            }
            const fresh = fetched.get(body.optionId) ?? null;
            if (fresh) {
              const currentCached = quoteCache.get(fresh.optionId);
              const merged = upsertQuoteRaceSafe(fresh);
              if (!currentCached || merged !== currentCached) {
                const currentOptionPositions = getOptionPositions();
                let touchedPositions = false;
                if (currentOptionPositions.some((p) => p.optionId === merged.optionId)) {
                  setOptionPositions(mergeQuotesIntoOptionPositions(currentOptionPositions));
                  touchedPositions = true;
                }
                const currentActiveChain = getActiveChain();
                let touchedChain = false;
                if (currentActiveChain) {
                  const nextStrikes = currentActiveChain.strikes.map((row) => {
                    if (row.call?.optionId === merged.optionId) {
                      touchedChain = true;
                      return { ...row, call: merged };
                    }
                    if (row.put?.optionId === merged.optionId) {
                      touchedChain = true;
                      return { ...row, put: merged };
                    }
                    return row;
                  });
                  if (touchedChain) {
                    setActiveChain({ ...currentActiveChain, strikes: nextStrikes, asOfMs: clock.now() });
                  }
                }
                if (touchedChain || touchedPositions) {
                  broadcastQuoteDelta({
                    optionIds: [merged.optionId],
                    underlyingSymbols: [],
                    includeOptionPositions: touchedPositions,
                    touchedChain,
                  });
                }
              }
              return merged;
            }
            return quoteCache.get(body.optionId) ?? null;
          })
          .catch(() => (reqEpoch === getAuthSessionEpoch() && !getIsClosing() ? (quoteCache.get(body.optionId) ?? null) : null))
          .finally(() => {
            if (quoteWarmInFlight.get(body.optionId) === inFlight) {
              quoteWarmInFlight.delete(body.optionId);
            }
          });
        quoteWarmInFlight.set(body.optionId, inFlight);
      }

      const quote = await inFlight;
      return reply.code(200).send({ ok: true, quote });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return sendDomainError(reply, err);
      }
      return reply.code(200).send({ ok: true, quote: null });
    }
  });
}
