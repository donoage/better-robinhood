import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_RISK_POLICY,
  PENNY_MIN_TICKS,
  type CockpitSnapshot,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionContractQuote,
  type OptionPosition,
} from '@better-robinhood/shared';
import { describe, expect, it, vi } from 'vitest';
import { CockpitApiClient } from './api/client.js';
import {
  decideChainLoadFailureAction,
  decideRateLimitRecoveryAction,
  isIncomingChainRadiusSatisfied,
} from './lib/chainSyncHelpers.js';
import { mergeFresherQuotesIntoIncomingSnapshot } from './hooks/useCockpitWebSocket.js';
import { dispatchUnlockReconciling, getFlattenFailureReason, parseEquityUnlockSymbol } from './hooks/useOrderActions.js';
import {
  computePreferenceRetryDelayMs,
  createPreferenceFlushController,
  PREFERENCE_RETRY_MAX_ATTEMPTS,
  shouldReloadChainForHydratedRadius,
} from './hooks/usePreferencesSync.js';
import { getEffectiveWatchlistSymbols } from './components/WatchlistPane.js';
import { getChartDockFlattenGuard } from './components/ChartBottomDock.js';
import {
  makeOptionInstrumentKey,
  publishChartHover,
  publishLadderHover,
  subscribeChartHover,
  subscribeLadderHover,
} from './lib/ladderChartSync.js';
import { formatSubCentsPlain } from './utils/format.js';

const srcDir = dirname(fileURLToPath(import.meta.url));

function makeQuote(optionId: string, markSubCents: number, quoteAsOfMs: number): OptionContractQuote {
  return {
    optionId,
    chainId: 'chain-spy',
    symbol: 'SPY',
    expirationDate: '2026-12-18',
    strikeSubCents: 6_000_000,
    optionType: 'call',
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: markSubCents - 100,
    askSubCents: markSubCents + 100,
    markSubCents,
    lastTradeSubCents: markSubCents,
    priorCloseSubCents: markSubCents,
    bidSize: 10,
    askSize: 10,
    volume: 100,
    openInterest: 500,
    delta: 0.5,
    gamma: 0.02,
    theta: -0.05,
    vega: 0.1,
    impliedVolatility: 0.2,
    quoteAsOfMs,
  };
}

function makeSnapshot(overrides: Partial<CockpitSnapshot> = {}): CockpitSnapshot {
  const callQ = makeQuote('opt-1', 25_000, 1_000);
  const pos: OptionPosition = {
    optionId: 'opt-1',
    chainId: 'chain-spy',
    accountNumber: 'ACCT-1',
    symbol: 'SPY',
    expirationDate: '2026-12-18',
    dte: 1,
    strikeSubCents: 6_000_000,
    optionType: 'call',
    positionType: 'long',
    quantity: 2,
    availableQty: 2,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    averageCostPerShareSubCents: 20_000,
    bidSubCents: 24_900,
    askSubCents: 25_100,
    markSubCents: 25_000,
    lastTradeSubCents: 25_000,
    priorCloseSubCents: 24_000,
    marketValueCents: 50_000,
    unrealizedPnlCents: 10_000,
    unrealizedPnlPct: 25,
    delta: 0.5,
    gamma: 0.02,
    theta: -0.05,
    vega: 0.1,
    impliedVolatility: 0.2,
    openInterest: 500,
    volume: 100,
    quoteAsOfMs: 1_000,
    tradable: true,
  };
  const eqPos: EquityPosition = {
    accountNumber: 'ACCT-1',
    symbol: 'NVDA',
    quantity: 10,
    availableQty: 10,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingOptionsEventsQty: 0,
    averageCostSubCents: 1_200_000,
    lastPriceSubCents: 1_250_000,
    bidSubCents: 1_249_900,
    askSubCents: 1_250_100,
    marketValueCents: 125_000,
    totalPnlCents: 5_000,
    totalPnlPct: 4.17,
    dayPnlCents: 1_000,
    quoteAsOfMs: 1_000,
    tradable: true,
  };
  return {
    snapshotSeq: 1,
    serverNowMs: 2_000,
    isSimServer: true,
    transportState: 'READY',
    transportMessage: null,
    rateLimitedUntilMs: null,
    marketSession: 'REGULAR_OPEN',
    marketSessionLabel: 'Regular',
    lastPollSuccessMs: 2_000,
    lastQuotePollSuccessMs: 1_000,
    policy: DEFAULT_RISK_POLICY,
    effectiveCaps: {
      maxOrderNotionalCents: 250_000,
      maxDailyOpenNotionalCents: 1_000_000,
      maxContractsPerOrder: 25,
      source: 'ACCOUNT_PCT',
      basisNetLiqCents: 1_000_000,
      basisOptionsBpCents: 500_000,
    },
    accounts: [],
    activeAccountNumber: 'ACCT-1',
    portfolio: null,
    portfolioSparkline: [],
    optionPositions: [pos],
    equityPositions: [eqPos],
    brokerOrders: [],
    equityOrders: [],
    localOrders: [],
    dailyOpenNotionalUsedCents: 0,
    priceTriggers: [],
    activeChain: {
      symbol: 'SPY',
      chainId: 'chain-spy',
      underlyingPriceSubCents: 6_000_000,
      underlyingChangePct: 0.5,
      underlyingSparkline: [5_990_000, 6_000_000],
      expirations: ['2026-12-18'],
      selectedExpiration: '2026-12-18',
      strikes: [{ strikeSubCents: 6_000_000, call: callQ, put: null, heldCallQty: 2, heldPutQty: 0 }],
      asOfMs: 1_000,
    },
    underlyingQuotes: { SPY: 6_000_000 },
    marketPulse: [],
    ...overrides,
  };
}

describe('formatSubCentsPlain (Finding #28)', () => {
  it('preserves 4-decimal precision for sub-$1.00 sub-penny prices, guards non-finite, and uses integer cent rounding', () => {
    expect(formatSubCentsPlain(Number.NaN)).toBe('0.00');
    expect(formatSubCentsPlain(Number.POSITIVE_INFINITY)).toBe('0.00');
    expect(formatSubCentsPlain(Number.NEGATIVE_INFINITY)).toBe('0.00');
    expect(formatSubCentsPlain(0)).toBe('0.00');
    expect(formatSubCentsPlain(-0)).toBe('0.00');
    // Sub-$1.00 sub-penny precision
    expect(formatSubCentsPlain(4_525)).toBe('0.4525');
    expect(formatSubCentsPlain(-4_525)).toBe('-0.4525');
    expect(formatSubCentsPlain(5)).toBe('0.0005');
    expect(formatSubCentsPlain(9_999)).toBe('0.9999');
    // Sub-$1.00 exact cents stays 2 decimals
    expect(formatSubCentsPlain(4_500)).toBe('0.45');
    // >= $1.00 uses exact integer cent rounding (avoids float (1.005).toFixed(2) -> '1.00')
    expect(formatSubCentsPlain(10_000)).toBe('1.00');
    expect(formatSubCentsPlain(10_050)).toBe('1.01');
    expect(formatSubCentsPlain(-10_050)).toBe('-1.01');
    expect(formatSubCentsPlain(26_000)).toBe('2.60');
  });
});

describe('getFlattenFailureReason (Finding #19)', () => {
  const baseOrder: LocalOrderRecord = {
    id: 'lo-1',
    refId: 'ref-1',
    payloadHash: 'hash-1',
    brokerOrderId: 'bo-1',
    parentOrderId: null,
    sagaId: null,
    accountNumber: 'ACCT-1',
    assetClass: 'equity',
    optionId: 'eq:NVDA',
    contractLabel: 'NVDA shares',
    action: 'STC',
    orderType: 'limit',
    side: 'sell',
    positionEffect: 'close',
    quantity: 10,
    filledQuantity: 0,
    limitPriceSubCents: 1_250_000,
    multiplier: 1,
    state: 'FILLED',
    rejectReason: null,
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
  };

  it('returns null for filled or alreadyFlat responses and returns reasons for rejected/ok:false responses', () => {
    expect(getFlattenFailureReason({ ok: true, alreadyFlat: true })).toBeNull();
    expect(getFlattenFailureReason({ ok: true, order: { ...baseOrder, state: 'FILLED' } })).toBeNull();
    expect(
      getFlattenFailureReason({
        ok: true,
        alreadyFlat: true,
        order: { ...baseOrder, state: 'CANCELLED', filledQuantity: 0 },
      }),
    ).toBeNull();
    expect(getFlattenFailureReason({ ok: false, reason: 'Shares locked as collateral' })).toBe(
      'Shares locked as collateral',
    );
    expect(
      getFlattenFailureReason({
        ok: true,
        order: { ...baseOrder, state: 'REJECTED', rejectReason: 'Insufficient shares' },
      }),
    ).toBe('Insufficient shares');
    expect(
      getFlattenFailureReason({
        ok: true,
        order: { ...baseOrder, state: 'CANCELLED', filledQuantity: 0 },
      }),
    ).toBe('Flatten order cancelled');
    expect(getFlattenFailureReason({ ok: false })).toBe('Flatten did not complete');
  });
});

describe('mergeFresherQuotesIntoIncomingSnapshot (Finding #26)', () => {
  it('preserves fresher mid-flight QUOTE_DELTA quotes on chain, option positions, and equity positions while keeping full HTTP snapshot updates', () => {
    const cur = makeSnapshot({
      lastQuotePollSuccessMs: 5_000,
      activeChain: {
        ...makeSnapshot().activeChain!,
        asOfMs: 5_000,
        strikes: [
          {
            strikeSubCents: 6_000_000,
            call: makeQuote('opt-1', 27_500, 5_000),
            put: null,
            heldCallQty: 2,
            heldPutQty: 0,
          },
        ],
      },
      optionPositions: [
        {
          ...makeSnapshot().optionPositions[0]!,
          markSubCents: 27_500,
          unrealizedPnlCents: 15_000,
          quoteAsOfMs: 5_000,
        },
      ],
      equityPositions: [
        {
          ...makeSnapshot().equityPositions[0]!,
          lastPriceSubCents: 1_280_000,
          totalPnlCents: 8_000,
          quoteAsOfMs: 5_000,
        },
      ],
    });

    // Incoming HTTP snapshot has older quoteAsOfMs (3_000) but newer full-snapshot portfolio/serverNowMs
    const incoming = makeSnapshot({
      serverNowMs: 6_000,
      lastPollSuccessMs: 6_000,
      lastQuotePollSuccessMs: 3_000,
      activeChain: {
        ...makeSnapshot().activeChain!,
        asOfMs: 3_000,
        strikes: [
          {
            strikeSubCents: 6_000_000,
            call: makeQuote('opt-1', 25_000, 3_000),
            put: null,
            heldCallQty: 2,
            heldPutQty: 0,
          },
        ],
      },
      optionPositions: [
        {
          ...makeSnapshot().optionPositions[0]!,
          markSubCents: 25_000,
          unrealizedPnlCents: 10_000,
          quoteAsOfMs: 3_000,
        },
      ],
      equityPositions: [
        {
          ...makeSnapshot().equityPositions[0]!,
          lastPriceSubCents: 1_250_000,
          totalPnlCents: 5_000,
          quoteAsOfMs: 3_000,
        },
      ],
    });

    const merged = mergeFresherQuotesIntoIncomingSnapshot(cur, incoming);
    expect(merged.serverNowMs).toBe(6_000);
    expect(merged.lastQuotePollSuccessMs).toBe(5_000);
    expect(merged.activeChain?.strikes[0]?.call?.markSubCents).toBe(27_500);
    expect(merged.activeChain?.asOfMs).toBe(5_000);
    expect(merged.optionPositions[0]?.markSubCents).toBe(27_500);
    expect(merged.equityPositions[0]?.lastPriceSubCents).toBe(1_280_000);

    // When incoming is strictly newer, returns incoming unchanged by reference
    const newerIncoming = makeSnapshot({
      lastQuotePollSuccessMs: 9_000,
      activeChain: {
        ...makeSnapshot().activeChain!,
        asOfMs: 9_000,
        strikes: [
          {
            strikeSubCents: 6_000_000,
            call: makeQuote('opt-1', 29_000, 9_000),
            put: null,
            heldCallQty: 2,
            heldPutQty: 0,
          },
        ],
      },
      optionPositions: [{ ...makeSnapshot().optionPositions[0]!, quoteAsOfMs: 9_000 }],
      equityPositions: [{ ...makeSnapshot().equityPositions[0]!, quoteAsOfMs: 9_000 }],
    });
    expect(mergeFresherQuotesIntoIncomingSnapshot(cur, newerIncoming)).toBe(newerIncoming);
  });
});

describe('UI modal & ticket audit regressions (Findings #24, #25, #29)', () => {
  it('places role="dialog" and data-testid="flatten-all-modal" on the inner card, not the outer backdrop', () => {
    const src = readFileSync(resolve(srcDir, 'components', 'FlattenAllModal.tsx'), 'utf8');
    const backdropIdx = src.indexOf('fixed inset-0');
    const dialogIdx = src.indexOf('role="dialog"');
    const testIdIdx = src.indexOf('data-testid="flatten-all-modal"');
    const cardIdx = src.indexOf('max-w-lg');
    expect(backdropIdx).toBeGreaterThan(-1);
    expect(dialogIdx).toBeGreaterThan(backdropIdx);
    expect(testIdIdx).toBeGreaterThan(backdropIdx);
    expect(cardIdx).toBeGreaterThan(dialogIdx);
  });

  it('resolves user watchlist order consistently for WatchlistPane (name + % change sort) and CommandPalette', () => {
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], { sortMode: 'default' }),
    ).toEqual(['PLTR', 'AAPL', 'NVDA']);
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], { sortMode: 'asc' }),
    ).toEqual(['AAPL', 'NVDA', 'PLTR']);
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], { sortMode: 'desc' }),
    ).toEqual(['PLTR', 'NVDA', 'AAPL']);
    const chgMap = new Map([
      ['PLTR', 3.5],
      ['AAPL', -1.2],
      ['NVDA', 0.8],
    ]);
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], {
        sortMode: 'chg_desc',
        changePctBySymbol: chgMap,
      }),
    ).toEqual(['PLTR', 'NVDA', 'AAPL']);
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], {
        sortMode: 'chg_asc',
        changePctBySymbol: chgMap,
      }),
    ).toEqual(['AAPL', 'NVDA', 'PLTR']);
  });

  it('keeps SpreadBuilderModal and RollPositionModal focus effects free of unstable onClose deps', () => {
    const spreadSrc = readFileSync(resolve(srcDir, 'components', 'SpreadBuilderModal.tsx'), 'utf8');
    const rollSrc = readFileSync(resolve(srcDir, 'components', 'RollPositionModal.tsx'), 'utf8');
    expect(spreadSrc).toContain('onCloseRef');
    expect(rollSrc).toContain('onCloseRef');
  });

  it('synchronizes bidirectional ladder <-> chart hover crosshairs with deduplication and clean clear', () => {
    const ladderEvents: Array<{ instrumentKey: string; priceSubCents: number } | null> = [];
    const chartEvents: Array<{ instrumentKey: string; priceSubCents: number } | null> = [];
    const unsubL = subscribeLadderHover((ev) => ladderEvents.push(ev));
    const unsubC = subscribeChartHover((ev) => chartEvents.push(ev));

    const key = makeOptionInstrumentKey('opt-xsp-730p');
    publishLadderHover({ instrumentKey: key, priceSubCents: 11_700, side: 'sell' });
    publishLadderHover({ instrumentKey: key, priceSubCents: 11_700, side: 'sell' }); // deduped
    publishLadderHover({ instrumentKey: key, priceSubCents: 11_800, side: 'sell' });
    publishLadderHover(null);
    publishLadderHover(null); // deduped

    expect(ladderEvents).toHaveLength(3);
    expect(ladderEvents[0]?.priceSubCents).toBe(11_700);
    expect(ladderEvents[1]?.priceSubCents).toBe(11_800);
    expect(ladderEvents[2]).toBeNull();

    publishChartHover({ instrumentKey: key, priceSubCents: 12_000 });
    publishChartHover({ instrumentKey: key, priceSubCents: 12_000 }); // deduped
    publishChartHover(null);

    expect(chartEvents).toHaveLength(2);
    expect(chartEvents[0]?.priceSubCents).toBe(12_000);
    expect(chartEvents[1]).toBeNull();

    unsubL();
    unsubC();
  });

  it('coalesces concurrent initSession() calls into a single-flight POST /api/v1/bootstrap on #code= (StrictMode double-mount)', async () => {
    const origWindow = (globalThis as Record<string, unknown>).window;
    const origFetch = globalThis.fetch;
    let currentHash = '#code=one-time-boot-code';
    const replaceState = vi.fn((_data: unknown, _unused: string, url?: string | URL | null) => {
      if (typeof url === 'string' && !url.includes('#')) {
        currentHash = '';
      }
    });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: {
          get hash() {
            return currentHash;
          },
          pathname: '/',
          search: '',
        },
        history: { replaceState },
      },
    });

    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    try {
      const client = new CockpitApiClient();
      const p1 = client.initSession();
      const p2 = client.initSession();

      // StrictMode double-mount triggers only ONE network call (POST /api/v1/bootstrap), zero GET /api/v1/session race!
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/v1/bootstrap');
      expect(replaceState).toHaveBeenCalledTimes(1);

      resolveFetch(
        new Response(JSON.stringify({ ok: true, csrfToken: 'csrf-single-flight-123' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );

      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toEqual(r2);
      expect(r1.authenticated).toBe(true);
      expect(r1.bootstrappedFromHash).toBe(true);
      expect(r1.csrfToken).toBe('csrf-single-flight-123');
      expect(client.getCsrfToken()).toBe('csrf-single-flight-123');
    } finally {
      globalThis.fetch = origFetch;
      if (origWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: origWindow,
        });
      }
    }
  });

  it('guards WS radiusSatisfied via server strikeRadius so smaller-radius snapshots never poison expanded SWR caches while small-strike All chains succeed', () => {
    const norm = (s: string | null | undefined) => (s ?? '').trim().toUpperCase();
    const makeStrikes = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        strikeSubCents: (500 + i) * 10_000,
        call: null,
        put: null,
        heldCallQty: 0,
        heldPutQty: 0,
      }));

    // 1. Expanding SPY from radius=6 -> radius=24 or 50: older WS snapshot with strikeRadius=6 MUST be rejected
    expect(
      isIncomingChainRadiusSatisfied({
        incChain: {
          symbol: 'SPY',
          selectedExpiration: '2026-12-18',
          strikes: makeStrikes(13),
          strikeRadius: 6,
        },
        inFlightSymbol: 'SPY',
        inFlightRadius: 24,
        activeChainRadius: { symbol: 'SPY', expiration: '2026-12-18', radius: 6 },
        normalizeSymbol: norm,
      }),
    ).toBe(false);
    expect(
      isIncomingChainRadiusSatisfied({
        incChain: {
          symbol: 'SPY',
          selectedExpiration: '2026-12-18',
          strikes: makeStrikes(13),
          strikeRadius: 6,
        },
        inFlightSymbol: 'SPY',
        inFlightRadius: 50,
        activeChainRadius: { symbol: 'SPY', expiration: '2026-12-18', radius: 6 },
        normalizeSymbol: norm,
      }),
    ).toBe(false);

    // 2. Small-strike ticker (only 8 strikes total) requested at radius=50 (All): server returns strikeRadius=50 -> ACCEPTED!
    expect(
      isIncomingChainRadiusSatisfied({
        incChain: {
          symbol: 'TINY',
          selectedExpiration: '2026-12-18',
          strikes: makeStrikes(8),
          strikeRadius: 50,
        },
        inFlightSymbol: 'TINY',
        inFlightRadius: 50,
        activeChainRadius: null,
        normalizeSymbol: norm,
      }),
    ).toBe(true);

    // 3. Legacy payload without strikeRadius: rejects smaller strike count & rejects radius=50 unless already tracked at 50
    expect(
      isIncomingChainRadiusSatisfied({
        incChain: {
          symbol: 'SPY',
          selectedExpiration: '2026-12-18',
          strikes: makeStrikes(13),
        },
        inFlightSymbol: 'SPY',
        inFlightRadius: 24,
        activeChainRadius: { symbol: 'SPY', expiration: '2026-12-18', radius: 6 },
        normalizeSymbol: norm,
      }),
    ).toBe(false);
    expect(
      isIncomingChainRadiusSatisfied({
        incChain: {
          symbol: 'SPY',
          selectedExpiration: '2026-12-18',
          strikes: makeStrikes(49),
        },
        inFlightSymbol: 'SPY',
        inFlightRadius: 24,
        activeChainRadius: null,
        normalizeSymbol: norm,
      }),
    ).toBe(true);
    expect(
      isIncomingChainRadiusSatisfied({
        incChain: {
          symbol: 'SPY',
          selectedExpiration: '2026-12-18',
          strikes: makeStrikes(13),
        },
        inFlightSymbol: 'SPY',
        inFlightRadius: 50,
        activeChainRadius: { symbol: 'SPY', expiration: '2026-12-18', radius: 6 },
        normalizeSymbol: norm,
      }),
    ).toBe(false);
  });

  it('clears chain loading/inFlight state when 409 or READY-state 503 retries are exhausted', () => {
    // 409 REQUEST_ABORTED: retries once, then clears cleanly
    expect(
      decideChainLoadFailureAction({
        status: 409,
        code: 'REQUEST_ABORTED',
        transportState: 'READY',
        retryCount: 0,
      }),
    ).toEqual({ kind: 'retry_after_delay', delayMs: 150, queueForTransportReady: false });
    expect(
      decideChainLoadFailureAction({
        status: 409,
        code: 'REQUEST_ABORTED',
        transportState: 'READY',
        retryCount: 1,
      }),
    ).toEqual({ kind: 'exhausted_silent_clear' });

    // 503 TRANSPORT_NOT_READY while not READY -> waits for transport READY transition
    expect(
      decideChainLoadFailureAction({
        status: 503,
        code: 'TRANSPORT_NOT_READY',
        transportState: 'CONNECTING',
        retryCount: 0,
      }),
    ).toEqual({ kind: 'wait_for_transport_ready' });

    // 503 while transportState is already READY -> retries once, then clears cleanly instead of freezing
    expect(
      decideChainLoadFailureAction({
        status: 503,
        code: 'TRANSPORT_NOT_READY',
        transportState: 'READY',
        retryCount: 0,
      }),
    ).toEqual({ kind: 'retry_after_delay', delayMs: 250, queueForTransportReady: true });
    expect(
      decideChainLoadFailureAction({
        status: 503,
        code: 'TRANSPORT_NOT_READY',
        transportState: 'READY',
        retryCount: 1,
      }),
    ).toEqual({ kind: 'exhausted_silent_clear' });

    // Non-409/503 error -> fatal_error
    expect(
      decideChainLoadFailureAction({
        status: 500,
        code: 'INTERNAL',
        transportState: 'READY',
        retryCount: 0,
      }),
    ).toEqual({ kind: 'fatal_error' });
  });

  it('triggers immediate chart recovery when server clears rateLimitedUntilMs from >0 to null/0', () => {
    expect(
      decideRateLimitRecoveryAction({
        prevUntilMs: 0,
        nextUntilMs: 0,
        nowMs: 10_000,
      }),
    ).toEqual({ kind: 'noop' });

    expect(
      decideRateLimitRecoveryAction({
        prevUntilMs: 0,
        nextUntilMs: 12_000,
        nowMs: 10_000,
      }),
    ).toEqual({ kind: 'schedule', delayMs: 2_150 });

    // Server cleared rateLimitedUntilMs to null (0) right at T while client timer was at T+150ms -> trigger_now!
    expect(
      decideRateLimitRecoveryAction({
        prevUntilMs: 12_000,
        nextUntilMs: 0,
        nowMs: 12_000,
      }),
    ).toEqual({ kind: 'trigger_now' });

    expect(
      decideRateLimitRecoveryAction({
        prevUntilMs: 0,
        nextUntilMs: 9_900,
        nowMs: 10_000,
      }),
    ).toEqual({ kind: 'trigger_now' });
  });

  it('keeps TosWorkspace pods independent when Unlinked (linkGroup === 0) and scopes option defaults to each pod symbol', () => {
    const tosSrc = readFileSync(resolve(srcDir, 'components', 'TosWorkspace.tsx'), 'utf8');
    expect(tosSrc).toContain('handlePodChangeSymbol');
    expect(tosSrc).toContain('const shouldUpdate = i === idx || (targetGroup > 0 && p.linkGroup === targetGroup);');
    expect(tosSrc).toContain('const podHeld = positionsBySym.get(podSym)');
    expect(tosSrc).toContain('const podOptions = optionsBySym.get(podSym)');
  });

  it('Round-2 P1 #1: dispatchUnlockReconciling routes eq:<SYMBOL> to unlockEquitySymbol and optionIds to unlockReconciling', async () => {
    expect(parseEquityUnlockSymbol('eq:AAPL')).toBe('AAPL');
    expect(parseEquityUnlockSymbol('EQ:brk.b')).toBe('BRK.B');
    expect(parseEquityUnlockSymbol('opt-spy-550c')).toBeNull();
    expect(parseEquityUnlockSymbol('eq:')).toBeNull();

    const unlockEquitySymbol = vi.fn(async () => ({ ok: true, unlockedCount: 1 }));
    const unlockReconciling = vi.fn(async () => ({ ok: true }));

    const eqRes = await dispatchUnlockReconciling(
      { unlockEquitySymbol, unlockReconciling },
      'eq:nvda',
      'ord-eq-1',
    );
    expect(eqRes).toEqual({ isEquity: true, symbol: 'NVDA' });
    expect(unlockEquitySymbol).toHaveBeenCalledWith('NVDA', 'ord-eq-1');
    expect(unlockReconciling).not.toHaveBeenCalled();

    const optRes = await dispatchUnlockReconciling(
      { unlockEquitySymbol, unlockReconciling },
      'opt-1234',
      'ord-opt-1',
    );
    expect(optRes).toEqual({ isEquity: false, symbol: null });
    expect(unlockReconciling).toHaveBeenCalledWith('opt-1234', 'ord-opt-1');
  });

  it('Round-2 P1 #4: SpreadBuilderModal computes spreadMinTicks via resolveSpreadMinTicks instead of hardcoding PENNY_MIN_TICKS', () => {
    const modalSrc = readFileSync(resolve(srcDir, 'components', 'SpreadBuilderModal.tsx'), 'utf8');
    expect(modalSrc).not.toContain('PENNY_MIN_TICKS');
    expect(modalSrc).toContain('resolveSpreadMinTicks');
    expect(modalSrc).toContain('stepPriceByTicks(limitPriceSubCents, -1, spreadMinTicks)');
    expect(modalSrc).toContain('stepPriceByTicks(limitPriceSubCents, 1, spreadMinTicks)');
    expect(modalSrc).not.toContain('if (manualPriceLocked || limitPriceSubCents <= 0 || liveLegs.length === 0) return;');
    expect(modalSrc).toContain('computeComboQuotes(seeded, mt)');
    expect(modalSrc).toContain('computeComboQuotes(presetLegs, mt)');
    expect(modalSrc).toContain('computeComboQuotes(nextLegs, mt)');
  });

  it('Round-2 P1 #6A: createPreferenceFlushController retries failed PATCHes with bounded exponential backoff and cleans up on dispose/reset', async () => {
    vi.useFakeTimers();
    try {
      expect(computePreferenceRetryDelayMs(0)).toBe(2_000);
      expect(computePreferenceRetryDelayMs(1)).toBe(4_000);
      expect(computePreferenceRetryDelayMs(2)).toBe(8_000);
      expect(computePreferenceRetryDelayMs(3)).toBe(16_000);
      expect(computePreferenceRetryDelayMs(4)).toBe(30_000);
      expect(computePreferenceRetryDelayMs(10)).toBe(30_000);

      let authenticated = true;
      let calls = 0;
      const received: Array<Record<string, unknown>> = [];
      const patchPreferences = vi.fn(async (patch: Record<string, unknown>) => {
        calls += 1;
        received.push(patch);
        if (calls <= 2) {
          throw new Error(`transient failure #${calls}`);
        }
        return { ok: true };
      });
      const patchPreferencesKeepalive = vi.fn();

      const ctrl = createPreferenceFlushController({
        canFlush: () => authenticated,
        patchPreferences,
        patchPreferencesKeepalive,
        debounceMs: 150,
      });

      ctrl.enqueue({ workspaceView: 'tos' });
      ctrl.scheduleFlush();

      // 150ms debounce fires attempt #1 -> fails
      await vi.advanceTimersByTimeAsync(150);
      expect(patchPreferences).toHaveBeenCalledTimes(1);
      expect(ctrl.getPendingSnapshot()).toEqual({ workspaceView: 'tos' });

      // Attempt #2 fires after 2,000ms -> fails
      await vi.advanceTimersByTimeAsync(1_999);
      expect(patchPreferences).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(patchPreferences).toHaveBeenCalledTimes(2);

      // Attempt #3 fires after 4,000ms -> succeeds & resets pending + backoff
      await vi.advanceTimersByTimeAsync(3_999);
      expect(patchPreferences).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(patchPreferences).toHaveBeenCalledTimes(3);
      expect(received[2]).toEqual({ workspaceView: 'tos' });
      expect(ctrl.getPendingSnapshot()).toEqual({});

      // Subsequent failure starts fresh at 2,000ms (backoff reset after success) and respects dispose
      patchPreferences.mockRejectedValueOnce(new Error('offline'));
      ctrl.enqueue({ soundEnabled: false });
      ctrl.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150);
      expect(patchPreferences).toHaveBeenCalledTimes(4);
      expect(ctrl.getPendingSnapshot()).toEqual({ soundEnabled: false });

      // Disposing clears pending retry timer and flushes via keepalive
      ctrl.dispose();
      expect(patchPreferencesKeepalive).toHaveBeenCalledWith({ soundEnabled: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(patchPreferences).toHaveBeenCalledTimes(4);

      // Auth logout during retry stops retrying
      const failAlways = vi.fn(async () => {
        throw new Error('down');
      });
      const ctrl2 = createPreferenceFlushController({
        canFlush: () => authenticated,
        patchPreferences: failAlways,
        patchPreferencesKeepalive: vi.fn(),
        debounceMs: 150,
      });
      ctrl2.enqueue({ privacyMode: true });
      ctrl2.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150);
      expect(failAlways).toHaveBeenCalledTimes(1);
      authenticated = false;
      ctrl2.reset();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(failAlways).toHaveBeenCalledTimes(1);

      // Caps retry attempts at PREFERENCE_RETRY_MAX_ATTEMPTS
      authenticated = true;
      const failCap = vi.fn(async () => {
        throw new Error('permanent');
      });
      const ctrl3 = createPreferenceFlushController({
        canFlush: () => authenticated,
        patchPreferences: failCap,
        patchPreferencesKeepalive: vi.fn(),
        debounceMs: 150,
      });
      ctrl3.enqueue({ strikeRadius: 12 });
      ctrl3.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150 + 500_000);
      expect(failCap).toHaveBeenCalledTimes(1 + PREFERENCE_RETRY_MAX_ATTEMPTS);
      ctrl3.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round-2 review #1: createPreferenceFlushController prevents failed ARMED_ONE_CLICK PATCH from resurrecting after deleteKeys, serializes overlapping edits, and isolates reset() generations', async () => {
    vi.useFakeTimers();
    try {
      const makeDeferred = <T,>() => {
        let resolve!: (val: T) => void;
        let reject!: (err: unknown) => void;
        const promise = new Promise<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      };

      // (a) Failed ARMED_ONE_CLICK PATCH after deleteKeys() from flushSafetyDisarm MUST NOT resurrect ARMED_ONE_CLICK
      const defArm = makeDeferred<unknown>();
      const patch1 = vi.fn(() => defArm.promise);
      const ctrlA = createPreferenceFlushController({
        canFlush: () => true,
        patchPreferences: patch1,
        patchPreferencesKeepalive: vi.fn(),
        debounceMs: 150,
      });
      ctrlA.enqueue({ safetyMode: 'ARMED_ONE_CLICK', directFireEnabled: true, soundEnabled: false });
      ctrlA.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150);
      expect(patch1).toHaveBeenCalledTimes(1);

      // User disarms to SAFE while ARMED_ONE_CLICK PATCH is still in-flight
      ctrlA.deleteKeys(['safetyMode', 'armedExpiresAtMs', 'directFireEnabled']);

      // In-flight ARMED_ONE_CLICK PATCH now rejects
      defArm.reject(new Error('network blip'));
      await Promise.resolve();
      await Promise.resolve();

      // safetyMode & directFireEnabled MUST NOT be resurrected; only untouched soundEnabled retries!
      expect(ctrlA.getPendingSnapshot()).toEqual({ soundEnabled: false });
      patch1.mockResolvedValueOnce({ ok: true });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(patch1).toHaveBeenCalledTimes(2);
      expect(patch1).toHaveBeenLastCalledWith({ soundEnabled: false });
      ctrlA.dispose();

      // (b) Overlapping edits serialize cleanly (at most 1 PATCH in-flight) without losing newer values
      const defFirst = makeDeferred<unknown>();
      const defSecond = makeDeferred<unknown>();
      let callCount = 0;
      const sentPayloads: Array<Record<string, unknown>> = [];
      const patch2 = vi.fn((payload: Record<string, unknown>) => {
        callCount += 1;
        sentPayloads.push(payload);
        return callCount === 1 ? defFirst.promise : defSecond.promise;
      });
      const ctrlB = createPreferenceFlushController({
        canFlush: () => true,
        patchPreferences: patch2,
        patchPreferencesKeepalive: vi.fn(),
        debounceMs: 150,
      });
      ctrlB.enqueue({ strikeRadius: 12 });
      ctrlB.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150);
      expect(patch2).toHaveBeenCalledTimes(1);

      // User edits strikeRadius again while #1 is still in-flight
      ctrlB.enqueue({ strikeRadius: 20, workspaceView: 'tos' });
      ctrlB.scheduleFlush();
      // Even after debounce fires, #2 does NOT overlap with in-flight #1
      await vi.advanceTimersByTimeAsync(500);
      expect(patch2).toHaveBeenCalledTimes(1);

      // #1 rejects -> MUST NOT overwrite newer strikeRadius: 20 with stale 12, and drains #2 cleanly!
      defFirst.reject(new Error('stale fail'));
      await Promise.resolve();
      await Promise.resolve();
      expect(ctrlB.getPendingSnapshot()).toEqual({ strikeRadius: 20, workspaceView: 'tos' });
      await vi.advanceTimersByTimeAsync(150);
      expect(patch2).toHaveBeenCalledTimes(2);
      expect(sentPayloads[1]).toEqual({ strikeRadius: 20, workspaceView: 'tos' });
      defSecond.resolve({ ok: true });
      await Promise.resolve();
      expect(ctrlB.getPendingSnapshot()).toEqual({});
      ctrlB.dispose();

      // (c) reset() bumps generation so pre-logout in-flight PATCH cannot resurrect keys after re-login
      let authed = true;
      const defPreLogout = makeDeferred<unknown>();
      const patch3 = vi.fn(() => defPreLogout.promise);
      const ctrlC = createPreferenceFlushController({
        canFlush: () => authed,
        patchPreferences: patch3,
        patchPreferencesKeepalive: vi.fn(),
        debounceMs: 150,
      });
      ctrlC.enqueue({ safetyMode: 'ARMED_ONE_CLICK' });
      ctrlC.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150);
      expect(patch3).toHaveBeenCalledTimes(1);

      // Logout -> reset() -> re-login
      authed = false;
      ctrlC.reset();
      authed = true;

      // Stale pre-logout PATCH rejects AFTER re-login -> MUST be completely ignored!
      defPreLogout.reject(new Error('401 session expired'));
      await Promise.resolve();
      await Promise.resolve();
      expect(ctrlC.getPendingSnapshot()).toEqual({});

      // New session edits work cleanly (inFlight was reset cleanly by generation bump)
      patch3.mockResolvedValueOnce({ ok: true });
      ctrlC.enqueue({ soundEnabled: true });
      ctrlC.scheduleFlush();
      await vi.advanceTimersByTimeAsync(150);
      expect(patch3).toHaveBeenCalledTimes(2);
      expect(patch3).toHaveBeenLastCalledWith({ soundEnabled: true });
      ctrlC.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round-2 P1 #6B: shouldReloadChainForHydratedRadius skips redundant cold-load ALL reload when curChain.strikeRadius >= hydratedRadius', () => {
    // Authoritative strikeRadius=50 (ALL) already loaded by server -> skip reload!
    expect(shouldReloadChainForHydratedRadius({ strikeRadius: 50, strikes: new Array(18) }, 50)).toBe(false);
    // Authoritative strikeRadius=20 already >= hydratedRadius=20 even on sparse 15-strike chain -> skip reload!
    expect(shouldReloadChainForHydratedRadius({ strikeRadius: 20, strikes: new Array(15) }, 20)).toBe(false);
    // Authoritative strikeRadius=20 already >= hydratedRadius=12 -> skip reload!
    expect(shouldReloadChainForHydratedRadius({ strikeRadius: 20, strikes: new Array(41) }, 12)).toBe(false);
    // Authoritative strikeRadius=12 < hydratedRadius=50 -> MUST reload!
    expect(shouldReloadChainForHydratedRadius({ strikeRadius: 12, strikes: new Array(25) }, 50)).toBe(true);
    // Legacy snapshot without strikeRadius falls back to strike count / ALL heuristic
    expect(shouldReloadChainForHydratedRadius({ strikes: new Array(150) }, 50)).toBe(true);
    expect(shouldReloadChainForHydratedRadius({ strikes: new Array(25) }, 12)).toBe(false);
    expect(shouldReloadChainForHydratedRadius({ strikes: new Array(13) }, 12)).toBe(true);
  });
});

describe('ChartBottomDock Flatten safety hardening', () => {
  it('getChartDockFlattenGuard enforces LIVE mode, tradable, live quotes, GTH freshness, in-flight & lock guards', () => {
    const clean = {
      isLiveMode: true,
      tradable: true,
      isFrozenQuotes: false,
      isStaleOvernightRth: false,
      isFlattening: false,
      lockedState: null,
    };
    expect(getChartDockFlattenGuard(clean)).toEqual({ disabled: false });

    expect(getChartDockFlattenGuard({ ...clean, isFlattening: true })).toEqual({
      disabled: true,
      disabledTitle: 'Flatten already in progress…',
    });
    expect(getChartDockFlattenGuard({ ...clean, tradable: false })).toEqual({
      disabled: true,
      disabledTitle: 'Position held in read-only Primary account',
    });
    expect(getChartDockFlattenGuard({ ...clean, isLiveMode: false })).toEqual({
      disabled: true,
      disabledTitle: 'Switch to LIVE mode to place exits',
    });
    expect(getChartDockFlattenGuard({ ...clean, isFrozenQuotes: true })).toEqual({
      disabled: true,
      disabledTitle: 'Quotes FROZEN — refresh before exiting',
    });
    expect(getChartDockFlattenGuard({ ...clean, isStaleOvernightRth: true })).toEqual({
      disabled: true,
      disabledTitle: 'Overnight GTH quote stale (awaiting live 24/5 mark)',
    });
    expect(getChartDockFlattenGuard({ ...clean, lockedState: 'SUBMITTING' })).toEqual({
      disabled: true,
      disabledTitle: 'Position locked (SUBMITTING)',
    });
    expect(getChartDockFlattenGuard({ ...clean, lockedState: 'PENDING_REPLACE' })).toEqual({
      disabled: true,
      disabledTitle: 'Position locked (PENDING REPLACE)',
    });
  });

  it('ChartBottomDock renders HoldConfirmButton with mandatory 220ms hold even in 1-Click mode and forwards safety props from App -> ChartWorkspace', () => {
    const dockSrc = readFileSync(resolve(srcDir, 'components/ChartBottomDock.tsx'), 'utf8');
    const workspaceSrc = readFileSync(resolve(srcDir, 'components/ChartWorkspace.tsx'), 'utf8');
    const appSrc = readFileSync(resolve(srcDir, 'App.tsx'), 'utf8');

    expect(dockSrc).toContain('<HoldConfirmButton');
    expect(dockSrc).toContain('mode={safetyMode}');
    expect(dockSrc).toContain('holdDurationMs={220}');
    expect(dockSrc).toContain('requireHoldEvenWhenOneClick={true}');
    expect(dockSrc).toContain("cockpitApi.warmQuote(pos.optionId, { source: 'intent' })");
    expect(dockSrc).toContain('dataTestId={`chart-dock-flatten-${pos.optionId}`}');
    expect(dockSrc).not.toMatch(/onClick=\{\(\)\s*=>\s*void\s+runRowAction\(flattenKey/);

    expect(workspaceSrc).toContain('safetyMode={safetyMode}');
    expect(workspaceSrc).toContain('isLiveMode={isLiveMode}');
    expect(workspaceSrc).toContain('isFrozenQuotes={isFrozenQuotes}');
    expect(workspaceSrc).toContain('isFlatteningAll={isFlatteningAll}');
    expect(workspaceSrc).toContain('flatteningOptionIds={flatteningOptionIds}');
    expect(workspaceSrc).toContain('flattenLockedOptionIds={flattenLockedOptionIds}');

    const chartWsBlock = appSrc.slice(appSrc.indexOf('<ChartWorkspace'), appSrc.indexOf('onArmTriggerAtPrice'));
    expect(chartWsBlock).toContain('safetyMode={safetyMode}');
    expect(chartWsBlock).toContain('isLiveMode={isLiveMode}');
    expect(chartWsBlock).toContain('isFrozenQuotes={isFrozenQuotes}');
    expect(chartWsBlock).toContain('isFlatteningAll={isFlatteningAll}');
    expect(chartWsBlock).toContain('flatteningOptionIds={flatteningOptionIds}');
    expect(chartWsBlock).toContain('flattenLockedOptionIds={flattenLockedOptionIds}');
  });
});
