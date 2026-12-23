import Fastify, { type FastifyReply } from 'fastify';
import {
  GexProfileResponseSchema,
  PENNY_MIN_TICKS,
  SUBCENTS_PER_DOLLAR,
  type ChainSnapshot,
  type GexProfileResponse,
  type OptionContractQuote,
} from '@better-robinhood/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  EquityQuoteInfo,
  OptionChainMetadata,
  OptionInstrumentInfo,
} from '../../mcp/officialMcpClient.js';
import { registerGexRoutes, type GexMcpClient } from './gexRoutes.js';

function makeQuote(params: {
  optionId: string;
  symbol?: string;
  expirationDate?: string;
  strikeSubCents: number;
  optionType: 'call' | 'put';
  gamma?: number;
  openInterest?: number;
  volume?: number;
}): OptionContractQuote {
  return {
    optionId: params.optionId,
    chainId: 'chain-1',
    symbol: params.symbol ?? 'SPY',
    expirationDate: params.expirationDate ?? '2026-12-24',
    strikeSubCents: params.strikeSubCents,
    optionType: params.optionType,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 10_000,
    askSubCents: 10_500,
    markSubCents: 10_250,
    lastTradeSubCents: 10_250,
    priorCloseSubCents: 10_000,
    gamma: params.gamma ?? 0.02,
    openInterest: params.openInterest ?? 1000,
    volume: params.volume ?? 100,
    quoteAsOfMs: 1_798_030_000_000,
  };
}

function makeInstrument(params: {
  optionId: string;
  symbol?: string;
  expirationDate: string;
  strikeSubCents: number;
  optionType: 'call' | 'put';
}): OptionInstrumentInfo {
  return {
    optionId: params.optionId,
    chainId: 'chain-1',
    symbol: params.symbol ?? 'SPY',
    expirationDate: params.expirationDate,
    strikeSubCents: params.strikeSubCents,
    optionType: params.optionType,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    tradable: true,
    state: 'active',
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('GET /api/v1/charts/gex-profile', () => {
  const appsToClose: Array<ReturnType<typeof Fastify>> = [];

  afterEach(async () => {
    while (appsToClose.length > 0) {
      const a = appsToClose.pop()!;
      await a.close();
    }
  });

  function setupTestApp(opts?: {
    nowMs?: number;
    cachedSpotBySymbol?: Record<string, number>;
    activeChain?: ChainSnapshot | null;
    mcpClient?: Partial<GexMcpClient>;
  }) {
    let currentMs = opts?.nowMs ?? Date.parse('2026-12-23T15:00:00Z');
    let activeChain: ChainSnapshot | null = opts?.activeChain ?? null;
    const cachedSpots = new Map<string, number>(
      Object.entries(opts?.cachedSpotBySymbol ?? {}),
    );

    const getOptionChains = vi.fn<GexMcpClient['getOptionChains']>(
      opts?.mcpClient?.getOptionChains ?? (async () => null),
    );
    const getOptionInstruments = vi.fn<GexMcpClient['getOptionInstruments']>(
      opts?.mcpClient?.getOptionInstruments ?? (async () => []),
    );
    const getOptionQuotes = vi.fn<GexMcpClient['getOptionQuotes']>(
      opts?.mcpClient?.getOptionQuotes ?? (async () => new Map()),
    );
    const getEquityQuotes = vi.fn<GexMcpClient['getEquityQuotes']>(
      opts?.mcpClient?.getEquityQuotes ?? (async () => new Map()),
    );

    const app = Fastify({ logger: false });
    appsToClose.push(app);

    registerGexRoutes(app, {
      mcpClient: {
        getOptionChains,
        getOptionInstruments,
        getOptionQuotes,
        getEquityQuotes,
      },
      getCachedSpotSubCents: (sym) => cachedSpots.get(sym) ?? 0,
      getActiveChain: () => activeChain,
      clock: { now: () => currentMs },
      sendDomainError: (reply: FastifyReply, err: unknown) =>
        reply.code(500).send({
          error: err instanceof Error ? err.message : String(err),
          code: 'INTERNAL_ERROR',
        }),
    });

    return {
      app,
      setNowMs: (ms: number) => {
        currentMs = ms;
      },
      setActiveChain: (chain: ChainSnapshot | null) => {
        activeChain = chain;
      },
      mocks: {
        getOptionChains,
        getOptionInstruments,
        getOptionQuotes,
        getEquityQuotes,
      },
    };
  }

  it('validates query parameters and returns 400 on invalid inputs', async () => {
    const { app } = setupTestApp();

    const missingSym = await app.inject({ method: 'GET', url: '/api/v1/charts/gex-profile' });
    expect(missingSym.statusCode).toBe(400);
    expect(missingSym.json().code).toBe('VALIDATION_ERROR');

    const badSym = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=INVALID!SYM',
    });
    expect(badSym.statusCode).toBe(400);

    const badExpLow = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SPY&expirations=0',
    });
    expect(badExpLow.statusCode).toBe(400);

    const badExpHigh = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SPY&expirations=5',
    });
    expect(badExpHigh.statusCode).toBe(400);

    const badExpFloat = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SPY&expirations=1.5',
    });
    expect(badExpFloat.statusCode).toBe(400);

    const badRadiusLow = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SPY&strikeRadius=4',
    });
    expect(badRadiusLow.statusCode).toBe(400);

    const badRadiusHigh = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SPY&strikeRadius=41',
    });
    expect(badRadiusHigh.statusCode).toBe(400);
  });

  it('returns 404 NO_OPTION_CHAIN when symbol has no option chain', async () => {
    const { app, mocks } = setupTestApp();

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=BRK.A',
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ code: 'NO_OPTION_CHAIN' });
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(1);
  });

  it('uses activeChain fast path with 0 MCP calls when expirations=1 and activeChain is fresh', async () => {
    const nowMs = Date.parse('2026-12-23T15:00:00Z');
    const activeChain: ChainSnapshot = {
      symbol: 'SPY',
      chainId: 'chain-spy',
      underlyingPriceSubCents: 500 * SUBCENTS_PER_DOLLAR,
      underlyingChangePct: 0.4,
      underlyingSparkline: [],
      expirations: ['2026-12-24', '2026-12-31'],
      selectedExpiration: '2026-12-24',
      strikes: [
        {
          strikeSubCents: 495 * SUBCENTS_PER_DOLLAR,
          call: makeQuote({ optionId: 'c495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'call', openInterest: 300 }),
          put: makeQuote({ optionId: 'p495', strikeSubCents: 495 * SUBCENTS_PER_DOLLAR, optionType: 'put', openInterest: 3000 }),
          heldCallQty: 0,
          heldPutQty: 0,
        },
        {
          strikeSubCents: 505 * SUBCENTS_PER_DOLLAR,
          call: makeQuote({ optionId: 'c505', strikeSubCents: 505 * SUBCENTS_PER_DOLLAR, optionType: 'call', openInterest: 4000 }),
          put: makeQuote({ optionId: 'p505', strikeSubCents: 505 * SUBCENTS_PER_DOLLAR, optionType: 'put', openInterest: 200 }),
          heldCallQty: 0,
          heldPutQty: 0,
        },
      ],
      asOfMs: nowMs - 5_000,
    };

    const { app, mocks } = setupTestApp({ nowMs, activeChain });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=spy&expirations=1',
    });

    expect(res.statusCode).toBe(200);
    const body = GexProfileResponseSchema.parse(res.json());
    expect(body.symbol).toBe('SPY');
    expect(body.expirationsIncluded).toEqual(['2026-12-24']);
    expect(body.callWallStrikeSubCents).toBe(505 * SUBCENTS_PER_DOLLAR);
    expect(body.putWallStrikeSubCents).toBe(495 * SUBCENTS_PER_DOLLAR);
    expect(mocks.getOptionChains).not.toHaveBeenCalled();
    expect(mocks.getOptionInstruments).not.toHaveBeenCalled();
    expect(mocks.getOptionQuotes).not.toHaveBeenCalled();
    expect(mocks.getEquityQuotes).not.toHaveBeenCalled();
  });

  it('aggregates multiple expirations, resolves spot via equity quotes fallback, filters strike radius, and chunks quotes <= 50', async () => {
    const nowMs = Date.parse('2026-12-23T15:00:00Z'); // 2026-12-23 10:00 ET
    const chainMeta: OptionChainMetadata = {
      chainId: 'chain-nvda',
      symbol: 'NVDA',
      expirations: ['2026-12-22', '2026-12-24', '2026-12-31', '2027-01-15'],
      multiplier: 100,
      minTicks: PENNY_MIN_TICKS,
    };

    // Build 30 strikes ($101..$130) per expiration => with strikeRadius=15 around $115, 30 strikes * 2 types * 2 exps = 120 contracts -> chunks of 50, 50, 20
    const buildExpInstruments = (exp: string): OptionInstrumentInfo[] => {
      const list: OptionInstrumentInfo[] = [];
      for (let dollar = 101; dollar <= 130; dollar++) {
        const strike = dollar * SUBCENTS_PER_DOLLAR;
        list.push(
          makeInstrument({
            optionId: `${exp}-c-${dollar}`,
            symbol: 'NVDA',
            expirationDate: exp,
            strikeSubCents: strike,
            optionType: 'call',
          }),
          makeInstrument({
            optionId: `${exp}-p-${dollar}`,
            symbol: 'NVDA',
            expirationDate: exp,
            strikeSubCents: strike,
            optionType: 'put',
          }),
        );
      }
      return list;
    };

    const chunkSizes: number[] = [];
    const { app, mocks } = setupTestApp({
      nowMs,
      mcpClient: {
        getOptionChains: async () => chainMeta,
        getEquityQuotes: async () => {
          const map = new Map<string, EquityQuoteInfo>();
          map.set('NVDA', {
            symbol: 'NVDA',
            lastPriceSubCents: 115 * SUBCENTS_PER_DOLLAR,
            bidSubCents: 114_9000,
            askSubCents: 115_1000,
            priorCloseSubCents: 114 * SUBCENTS_PER_DOLLAR,
            changePct: 0.87,
            sparkline: [],
            quoteAsOfMs: nowMs,
          });
          return map;
        },
        getOptionInstruments: async (params) => buildExpInstruments(params.expirationDate),
        getOptionQuotes: async (ids) => {
          chunkSizes.push(ids.length);
          const map = new Map<string, OptionContractQuote>();
          for (const id of ids) {
            const parts = id.split('-'); // YYYY-MM-DD-type-dollar
            const exp = `${parts[0]}-${parts[1]}-${parts[2]}`;
            const optType = parts[3] === 'c' ? 'call' : 'put';
            const dollar = Number(parts[4]);
            const oi =
              optType === 'call' && dollar === 120
                ? 9000
                : optType === 'put' && dollar === 110
                  ? 8000
                  : 500;
            map.set(
              id,
              makeQuote({
                optionId: id,
                symbol: 'NVDA',
                expirationDate: exp,
                strikeSubCents: dollar * SUBCENTS_PER_DOLLAR,
                optionType: optType,
                gamma: 0.03,
                openInterest: oi,
              }),
            );
          }
          return map;
        },
      },
    });

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=NVDA&expirations=2&strikeRadius=15',
    });

    expect(res.statusCode).toBe(200);
    const body = GexProfileResponseSchema.parse(res.json());
    expect(body.symbol).toBe('NVDA');
    expect(body.spotSubCents).toBe(115 * SUBCENTS_PER_DOLLAR);
    // Past expiration 2026-12-22 filtered out; nearest 2 selected
    expect(body.expirationsIncluded).toEqual(['2026-12-24', '2026-12-31']);
    expect(body.availableExpirations).toEqual(['2026-12-24', '2026-12-31', '2027-01-15']);
    expect(body.callWallStrikeSubCents).toBe(120 * SUBCENTS_PER_DOLLAR);
    expect(body.putWallStrikeSubCents).toBe(110 * SUBCENTS_PER_DOLLAR);
    expect(mocks.getEquityQuotes).toHaveBeenCalledTimes(1);
    expect(mocks.getOptionInstruments).toHaveBeenCalledTimes(2);
    expect(chunkSizes.length).toBeGreaterThanOrEqual(2);
    for (const size of chunkSizes) {
      expect(size).toBeLessThanOrEqual(50);
    }
    // Verify multi-expiry aggregation at strike $120: 9000 * 2 expirations = 18000 call OI
    const level120 = body.strikes.find((s) => s.strikeSubCents === 120 * SUBCENTS_PER_DOLLAR);
    expect(level120?.callOpenInterest).toBe(18_000);
  });

  it('serves 30s TTL cache hits and refreshes after TTL expiry', async () => {
    const startMs = Date.parse('2026-12-23T15:00:00Z');
    const chainMeta: OptionChainMetadata = {
      chainId: 'chain-qqq',
      symbol: 'QQQ',
      expirations: ['2026-12-24'],
      multiplier: 100,
      minTicks: PENNY_MIN_TICKS,
    };

    const { app, setNowMs, mocks } = setupTestApp({
      nowMs: startMs,
      cachedSpotBySymbol: { QQQ: 450 * SUBCENTS_PER_DOLLAR },
      mcpClient: {
        getOptionChains: async () => chainMeta,
        getOptionInstruments: async () => [
          makeInstrument({ optionId: 'c450', symbol: 'QQQ', expirationDate: '2026-12-24', strikeSubCents: 450 * SUBCENTS_PER_DOLLAR, optionType: 'call' }),
        ],
        getOptionQuotes: async () =>
          new Map([
            [
              'c450',
              makeQuote({ optionId: 'c450', symbol: 'QQQ', expirationDate: '2026-12-24', strikeSubCents: 450 * SUBCENTS_PER_DOLLAR, optionType: 'call' }),
            ],
          ]),
      },
    });

    const first = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=QQQ&expirations=1',
    });
    expect(first.statusCode).toBe(200);
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(1);

    // Advance 20s (< 30s TTL) -> cache hit
    setNowMs(startMs + 20_000);
    const second = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=QQQ&expirations=1',
    });
    expect(second.statusCode).toBe(200);
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(1);

    // Advance to +31s (>= 30s TTL) -> cache miss, refetches
    setNowMs(startMs + 31_000);
    const third = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=QQQ&expirations=1',
    });
    expect(third.statusCode).toBe(200);
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent in-flight requests via single-flight map', async () => {
    const nowMs = Date.parse('2026-12-23T15:00:00Z');
    const gate = createDeferred<OptionChainMetadata | null>();

    const { app, mocks } = setupTestApp({
      nowMs,
      cachedSpotBySymbol: { AAPL: 220 * SUBCENTS_PER_DOLLAR },
      mcpClient: {
        getOptionChains: () => gate.promise,
        getOptionInstruments: async () => [
          makeInstrument({ optionId: 'c220', symbol: 'AAPL', expirationDate: '2026-12-24', strikeSubCents: 220 * SUBCENTS_PER_DOLLAR, optionType: 'call' }),
        ],
        getOptionQuotes: async () =>
          new Map([
            [
              'c220',
              makeQuote({ optionId: 'c220', symbol: 'AAPL', expirationDate: '2026-12-24', strikeSubCents: 220 * SUBCENTS_PER_DOLLAR, optionType: 'call' }),
            ],
          ]),
      },
    });

    const p1 = app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=AAPL&expirations=1',
    });
    const p2 = app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=AAPL&expirations=1',
    });

    gate.resolve({
      chainId: 'chain-aapl',
      symbol: 'AAPL',
      expirations: ['2026-12-24'],
      multiplier: 100,
      minTicks: PENNY_MIN_TICKS,
    });

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(r1.json() as GexProfileResponse).toEqual(r2.json() as GexProfileResponse);
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(1);
    expect(mocks.getOptionInstruments).toHaveBeenCalledTimes(1);
    expect(mocks.getOptionQuotes).toHaveBeenCalledTimes(1);
  });

  it('bypasses stale activeChain (>= 30s) and enforces max 32 LRU cache entries', async () => {
    const nowMs = Date.parse('2026-12-23T15:00:00Z');
    const staleChain: ChainSnapshot = {
      symbol: 'SYM0',
      chainId: 'chain-sym0',
      underlyingPriceSubCents: 100 * SUBCENTS_PER_DOLLAR,
      underlyingChangePct: 0,
      underlyingSparkline: [],
      expirations: ['2026-12-24'],
      selectedExpiration: '2026-12-24',
      strikes: [
        {
          strikeSubCents: 100 * SUBCENTS_PER_DOLLAR,
          call: makeQuote({ optionId: 'c100', symbol: 'SYM0', strikeSubCents: 100 * SUBCENTS_PER_DOLLAR, optionType: 'call' }),
          put: null,
          heldCallQty: 0,
          heldPutQty: 0,
        },
      ],
      asOfMs: nowMs - 30_000, // exactly 30s old -> stale
    };

    const { app, mocks } = setupTestApp({
      nowMs,
      activeChain: staleChain,
      cachedSpotBySymbol: Object.fromEntries(
        Array.from({ length: 34 }, (_, i) => [`SYM${i}`, 100 * SUBCENTS_PER_DOLLAR]),
      ),
      mcpClient: {
        getOptionChains: async (sym) => ({
          chainId: `chain-${sym}`,
          symbol: sym,
          expirations: ['2026-12-24'],
          multiplier: 100,
          minTicks: PENNY_MIN_TICKS,
        }),
        getOptionInstruments: async (params) => [
          makeInstrument({
            optionId: `${params.symbol}-c100`,
            symbol: params.symbol,
            expirationDate: params.expirationDate,
            strikeSubCents: 100 * SUBCENTS_PER_DOLLAR,
            optionType: 'call',
          }),
        ],
        getOptionQuotes: async (ids) => {
          const map = new Map<string, OptionContractQuote>();
          for (const id of ids) {
            const sym = id.split('-')[0]!;
            map.set(
              id,
              makeQuote({
                optionId: id,
                symbol: sym,
                strikeSubCents: 100 * SUBCENTS_PER_DOLLAR,
                optionType: 'call',
              }),
            );
          }
          return map;
        },
      },
    });

    // SYM0 has stale activeChain, so it must hit MCP
    const res0 = await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SYM0&expirations=1',
    });
    expect(res0.statusCode).toBe(200);
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(1);

    // Fill 32 additional symbols (SYM1..SYM32) -> evicts oldest SYM0 from 32-entry LRU
    for (let i = 1; i <= 32; i++) {
      const r = await app.inject({
        method: 'GET',
        url: `/api/v1/charts/gex-profile?symbol=SYM${i}&expirations=1`,
      });
      expect(r.statusCode).toBe(200);
    }
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(33);

    // SYM32 is still cached -> no new MCP call
    await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SYM32&expirations=1',
    });
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(33);

    // SYM0 was evicted -> must refetch
    await app.inject({
      method: 'GET',
      url: '/api/v1/charts/gex-profile?symbol=SYM0&expirations=1',
    });
    expect(mocks.getOptionChains).toHaveBeenCalledTimes(34);
  });
});
