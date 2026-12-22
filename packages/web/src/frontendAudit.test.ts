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
import { describe, expect, it } from 'vitest';
import { mergeFresherQuotesIntoIncomingSnapshot } from './hooks/useCockpitWebSocket.js';
import { getFlattenFailureReason } from './hooks/useOrderActions.js';
import { getEffectiveWatchlistSymbols } from './components/WatchlistPane.js';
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

  it('resolves user watchlist order consistently for WatchlistPane, hotkeys 1-6, and CommandPalette', () => {
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], { sortMode: 'default' }),
    ).toEqual(['PLTR', 'AAPL', 'NVDA']);
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], { sortMode: 'asc' }),
    ).toEqual(['AAPL', 'NVDA', 'PLTR']);
    expect(
      getEffectiveWatchlistSymbols(['PLTR', 'AAPL', 'NVDA'], { sortMode: 'desc' }),
    ).toEqual(['PLTR', 'NVDA', 'AAPL']);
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
});
