import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_POLICY,
  PENNY_MIN_TICKS,
  type CockpitSnapshot,
  type OptionContractQuote,
  type OptionPosition,
  type QuoteDeltaPayload,
} from '@better-robinhood/shared';
import {
  applyQuoteDeltaToFallback,
  applyQuoteDeltaToSnapshot,
} from '../../packages/web/src/state/quoteDelta';

function makeQuote(overrides: Partial<OptionContractQuote> = {}): OptionContractQuote {
  return {
    optionId: 'opt-spy-700c',
    chainId: 'chain-spy',
    symbol: 'SPY',
    expirationDate: '2026-12-17',
    strikeSubCents: 7_000_000,
    optionType: 'call',
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 15_000,
    askSubCents: 15_200,
    markSubCents: 15_100,
    lastTradeSubCents: 15_100,
    priorCloseSubCents: 14_000,
    quoteAsOfMs: 2_000,
    ...overrides,
  };
}

function makeSnapshot(): CockpitSnapshot {
  const c700 = makeQuote({ optionId: 'opt-spy-700c', strikeSubCents: 7_000_000, quoteAsOfMs: 2_000 });
  const c701 = makeQuote({ optionId: 'opt-spy-701c', strikeSubCents: 7_010_000, quoteAsOfMs: 2_000 });
  return {
    serverNowMs: 2_000,
    transportState: 'READY',
    transportMessage: null,
    capabilities: { hasReplaceOptionOrder: true, hasReviewOptionOrder: false },
    marketSession: 'REGULAR_OPEN',
    marketSessionLabel: 'Regular Open',
    lastPollSuccessMs: 2_000,
    rateLimitedUntilMs: null,
    policy: { ...DEFAULT_RISK_POLICY },
    effectiveCaps: {
      maxOrderNotionalCents: 250_000,
      maxDailyOpenNotionalCents: 1_000_000,
      maxOpenPositions: 10,
      maxContractsPerOrder: 50,
    },
    accounts: [],
    activeAccountNumber: 'ACCT-B',
    portfolio: null,
    portfolioSparkline: [],
    optionPositions: [],
    equityPositions: [],
    brokerOrders: [],
    localOrders: [],
    activeChain: {
      symbol: 'SPY',
      chainId: 'chain-spy',
      underlyingPriceSubCents: 7_000_000,
      underlyingChangePct: 0.5,
      underlyingSparkline: [700],
      expirations: ['2026-12-17'],
      selectedExpiration: '2026-12-17',
      strikes: [
        { strikeSubCents: 7_000_000, call: c700, put: null, heldCallQty: 0, heldPutQty: 0 },
        { strikeSubCents: 7_010_000, call: c701, put: null, heldCallQty: 0, heldPutQty: 0 },
      ],
      asOfMs: 2_000,
    },
    dailyOpenNotionalUsedCents: 0,
    priceTriggers: [],
    underlyingQuotes: { SPY: 7_000_000 },
  };
}

describe('quoteDelta client reducers', () => {
  it('merges newer quotes while preserving referential identity of untouched strike rows and rejecting stale quoteAsOfMs', () => {
    const snap = makeSnapshot();
    const newer700 = makeQuote({
      optionId: 'opt-spy-700c',
      bidSubCents: 16_000,
      askSubCents: 16_200,
      markSubCents: 16_100,
      quoteAsOfMs: 3_000,
    });
    const stale701 = makeQuote({
      optionId: 'opt-spy-701c',
      bidSubCents: 9_000,
      askSubCents: 9_200,
      markSubCents: 9_100,
      quoteAsOfMs: 1_500, // older than 2_000!
    });

    const delta: QuoteDeltaPayload = {
      serverNowMs: 3_000,
      lastPollSuccessMs: 3_000,
      activeAccountNumber: 'ACCT-B',
      optionQuotes: [newer700, stale701],
      underlyingQuotes: { SPY: 7_010_000 },
      activeChainUpdate: {
        symbol: 'SPY',
        selectedExpiration: '2026-12-17',
        asOfMs: 3_000,
        underlyingPriceSubCents: 7_010_000,
      },
    };

    const next = applyQuoteDeltaToSnapshot(snap, delta)!;
    expect(next.activeChain!.strikes[0]!.call!.markSubCents).toBe(16_100);
    // Row 1 was stale -> rejected and kept exact same object reference!
    expect(next.activeChain!.strikes[1]).toBe(snap.activeChain!.strikes[1]);
    expect(next.activeChain!.underlyingPriceSubCents).toBe(7_010_000);
    expect(next.underlyingQuotes['SPY']).toBe(7_010_000);
  });

  it('ignores UNKNOWN placeholder quotes and guards positions/triggers when activeAccountNumber differs', () => {
    const snap = makeSnapshot();
    const unknownPlaceholder = makeQuote({
      optionId: 'opt-spy-700c',
      symbol: 'UNKNOWN',
      expirationDate: '2099-01-01',
      strikeSubCents: 10_000,
      markSubCents: 50_000,
      quoteAsOfMs: 5_000,
    });
    const wrongAcctPos = {
      optionId: 'opt-a',
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
    } as OptionPosition;

    const next = applyQuoteDeltaToSnapshot(snap, {
      serverNowMs: 5_000,
      lastPollSuccessMs: 5_000,
      activeAccountNumber: 'ACCT-A', // differs from snap.activeAccountNumber ('ACCT-B')!
      optionQuotes: [unknownPlaceholder],
      underlyingQuotes: {},
      optionPositions: [wrongAcctPos],
    })!;

    expect(next.activeChain!.strikes[0]!.call!.symbol).toBe('SPY');
    expect(next.activeChain!.strikes[0]!.call!.markSubCents).toBe(15_100);
    expect(next.optionPositions).toEqual([]);
  });

  it('refreshes existing fallback quote prices while preserving contract identity and never installing null -> placeholder', () => {
    const unknownPlaceholder = makeQuote({
      optionId: 'opt-spy-700c',
      symbol: 'UNKNOWN',
      expirationDate: '2099-01-01',
      strikeSubCents: 10_000,
      quoteAsOfMs: 5_000,
    });
    // Null fallback stays null
    expect(
      applyQuoteDeltaToFallback(null, 'opt-spy-700c', {
        serverNowMs: 5_000,
        lastPollSuccessMs: 5_000,
        optionQuotes: [unknownPlaceholder],
        underlyingQuotes: {},
      }),
    ).toBeNull();

    // Existing fallback updates price while locking identity fields
    const existing = makeQuote({
      optionId: 'opt-spy-700c',
      expirationDate: '2026-12-17',
      strikeSubCents: 7_000_000,
      markSubCents: 15_100,
      quoteAsOfMs: 2_000,
    });
    const refreshed = applyQuoteDeltaToFallback(existing, 'opt-spy-700c', {
      serverNowMs: 4_000,
      lastPollSuccessMs: 4_000,
      optionQuotes: [
        makeQuote({
          optionId: 'opt-spy-700c',
          expirationDate: '2026-12-24', // tampered/mismatched metadata in delta must NOT overwrite!
          markSubCents: 17_500,
          quoteAsOfMs: 4_000,
        }),
      ],
      underlyingQuotes: {},
    })!;
    expect(refreshed.markSubCents).toBe(17_500);
    expect(refreshed.expirationDate).toBe('2026-12-17');
    expect(refreshed.strikeSubCents).toBe(7_000_000);
  });

  it('preserves exact referential identity on no-op QUOTE_DELTA and applies same-quoteAsOfMs priorCloseSubCents / overnightMarkOnly / quoteUpdatedAtMs backfills on both reducers', () => {
    const snap = makeSnapshot();
    const origCall = snap.activeChain!.strikes[0]!.call!;

    // 1. True no-op QUOTE_DELTA (identical fields + same quoteAsOfMs + unchanged underlyingQuotes)
    const noopDelta: QuoteDeltaPayload = {
      serverNowMs: 2_500,
      lastPollSuccessMs: 2_500,
      activeAccountNumber: 'ACCT-B',
      optionQuotes: [{ ...origCall }],
      underlyingQuotes: { SPY: 7_000_000 },
    };

    const nextNoop = applyQuoteDeltaToSnapshot(snap, noopDelta)!;
    expect(nextNoop.activeChain).toBe(snap.activeChain);
    expect(nextNoop.activeChain!.strikes[0]).toBe(snap.activeChain!.strikes[0]);
    expect(nextNoop.activeChain!.strikes[0]!.call).toBe(origCall);
    expect(nextNoop.underlyingQuotes).toBe(snap.underlyingQuotes);
    expect(applyQuoteDeltaToFallback(origCall, origCall.optionId, noopDelta)).toBe(origCall);

    // 2. Same-quoteAsOfMs priorCloseSubCents backfill (0 -> 45_000) applies to BOTH snapshot and fallback
    const baseCall = makeQuote({
      optionId: 'opt-spy-700c',
      priorCloseSubCents: 0,
      overnightMarkOnly: false,
      quoteUpdatedAtMs: 1_900,
      quoteAsOfMs: 2_000,
    });
    const baseSnap: CockpitSnapshot = {
      ...snap,
      activeChain: {
        ...snap.activeChain!,
        strikes: [
          { ...snap.activeChain!.strikes[0]!, call: baseCall },
          snap.activeChain!.strikes[1]!,
        ],
      },
    };

    const priorCloseDelta: QuoteDeltaPayload = {
      serverNowMs: 2_500,
      lastPollSuccessMs: 2_500,
      activeAccountNumber: 'ACCT-B',
      optionQuotes: [{ ...baseCall, priorCloseSubCents: 45_000 }],
      underlyingQuotes: { SPY: 7_000_000 },
    };

    const snapWithPriorClose = applyQuoteDeltaToSnapshot(baseSnap, priorCloseDelta)!;
    const fallbackWithPriorClose = applyQuoteDeltaToFallback(baseCall, baseCall.optionId, priorCloseDelta)!;
    expect(snapWithPriorClose.activeChain!.strikes[0]!.call!.priorCloseSubCents).toBe(45_000);
    expect(fallbackWithPriorClose.priorCloseSubCents).toBe(45_000);

    // 3. Same-quoteAsOfMs overnightMarkOnly & quoteUpdatedAtMs changes apply to BOTH snapshot and fallback
    const metadataDelta: QuoteDeltaPayload = {
      serverNowMs: 2_600,
      lastPollSuccessMs: 2_600,
      activeAccountNumber: 'ACCT-B',
      optionQuotes: [
        {
          ...baseCall,
          priorCloseSubCents: 45_000,
          overnightMarkOnly: true,
          quoteUpdatedAtMs: 1_950,
        },
      ],
      underlyingQuotes: { SPY: 7_000_000 },
    };

    const snapWithMeta = applyQuoteDeltaToSnapshot(snapWithPriorClose, metadataDelta)!;
    const fallbackWithMeta = applyQuoteDeltaToFallback(
      fallbackWithPriorClose,
      baseCall.optionId,
      metadataDelta,
    )!;
    expect(snapWithMeta.activeChain!.strikes[0]!.call!.overnightMarkOnly).toBe(true);
    expect(snapWithMeta.activeChain!.strikes[0]!.call!.quoteUpdatedAtMs).toBe(1_950);
    expect(fallbackWithMeta.overnightMarkOnly).toBe(true);
    expect(fallbackWithMeta.quoteUpdatedAtMs).toBe(1_950);

    // 4. lastQuotePollSuccessMs & overnightStaleRth propagate cleanly via QUOTE_DELTA
    const quotePollDelta: QuoteDeltaPayload = {
      serverNowMs: 3_000,
      lastPollSuccessMs: 3_000,
      lastQuotePollSuccessMs: 2_950,
      activeAccountNumber: 'ACCT-B',
      optionQuotes: [
        {
          ...baseCall,
          priorCloseSubCents: 45_000,
          overnightMarkOnly: true,
          overnightStaleRth: true,
          bidSubCents: 0,
          askSubCents: 0,
          quoteUpdatedAtMs: 1_950,
          quoteAsOfMs: 2_950,
        },
      ],
      underlyingQuotes: { SPY: 7_000_000 },
    };
    const snapWithQuotePoll = applyQuoteDeltaToSnapshot(snapWithMeta, quotePollDelta)!;
    const fallbackWithStaleRth = applyQuoteDeltaToFallback(
      fallbackWithMeta,
      baseCall.optionId,
      quotePollDelta,
    )!;
    expect(snapWithQuotePoll.lastQuotePollSuccessMs).toBe(2_950);
    expect(snapWithQuotePoll.activeChain!.strikes[0]!.call!.overnightStaleRth).toBe(true);
    expect(fallbackWithStaleRth.overnightStaleRth).toBe(true);
  });

  it('preserves referential identity of optionPositions, equityPositions, and priceTriggers on unchanged QUOTE_DELTA and updates on change', () => {
    const pos = {
      optionId: 'opt-spy-700c',
      chainId: 'chain-spy',
      accountNumber: 'ACCT-B',
      symbol: 'SPY',
      strikeSubCents: 7_000_000,
      expirationDate: '2026-12-17',
      dte: 1,
      optionType: 'call' as const,
      positionType: 'long' as const,
      quantity: 2,
      availableQty: 2,
      workingCloseQty: 0,
      multiplier: 100,
      minTicks: PENNY_MIN_TICKS,
      averageCostPerShareSubCents: 15_000,
      bidSubCents: 15_000,
      askSubCents: 15_500,
      markSubCents: 15_250,
      lastTradeSubCents: 15_200,
      priorCloseSubCents: 14_000,
      marketValueCents: 30_500,
      unrealizedPnlCents: 500,
      unrealizedPnlPct: 1.67,
      delta: 0.48,
      gamma: 0.05,
      theta: -0.1,
      vega: 0.08,
      impliedVolatility: 0.2,
      openInterest: 500,
      volume: 100,
      quoteAsOfMs: 2_000,
      tradable: true,
    };
    const eqPos = {
      symbol: 'SPY',
      accountNumber: 'ACCT-B',
      quantity: 10,
      availableQty: 10,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      averageCostSubCents: 6_900_000,
      lastPriceSubCents: 7_000_000,
      bidSubCents: 6_999_900,
      askSubCents: 7_000_100,
      marketValueCents: 700_000,
      totalPnlCents: 10_000,
      totalPnlPct: 1.45,
      dayPnlCents: 2_000,
      quoteAsOfMs: 2_000,
      tradable: true,
    };
    const trig = {
      id: 'trig-1',
      ocoGroupId: null,
      accountNumber: 'ACCT-B',
      optionId: 'opt-spy-700c',
      contractLabel: 'SPY 12/17 $700C',
      underlyingSymbol: 'SPY',
      positionType: 'long' as const,
      priceBasis: 'UNDERLYING' as const,
      triggerRole: 'EXIT' as const,
      quantity: null,
      condition: 'GTE' as const,
      targetUnderlyingSubCents: 7_100_000,
      trailOffsetSubCents: null,
      trailPercentBps: null,
      trailWatermarkSubCents: null,
      exitPercent: 100,
      exitStyle: 'SMART' as const,
      confirmTicks: 1,
      consecutiveHits: 0,
      lastObservedUnderlyingSubCents: 7_000_000,
      status: 'ARMED' as const,
      firedOrderId: null,
      statusReason: null,
      createdAtMs: 1_000,
      updatedAtMs: 2_000,
    };

    const snap: CockpitSnapshot = {
      ...makeSnapshot(),
      optionPositions: [pos],
      equityPositions: [eqPos],
      priceTriggers: [trig],
    };

    const sameDelta: QuoteDeltaPayload = {
      serverNowMs: 2_500,
      lastPollSuccessMs: 2_500,
      activeAccountNumber: 'ACCT-B',
      optionQuotes: [],
      underlyingQuotes: { SPY: 7_000_000 },
      optionPositions: [{ ...pos }],
      equityPositions: [{ ...eqPos }],
      priceTriggers: [{ ...trig }],
    };

    const afterSame = applyQuoteDeltaToSnapshot(snap, sameDelta)!;
    expect(afterSame.optionPositions).toBe(snap.optionPositions);
    expect(afterSame.equityPositions).toBe(snap.equityPositions);
    expect(afterSame.priceTriggers).toBe(snap.priceTriggers);

    const changedDelta: QuoteDeltaPayload = {
      ...sameDelta,
      serverNowMs: 3_000,
      optionPositions: [{ ...pos, markSubCents: 16_000, unrealizedPnlCents: 2_000 }],
      equityPositions: [{ ...eqPos, lastPriceSubCents: 7_050_000 }],
      priceTriggers: [{ ...trig, lastObservedUnderlyingSubCents: 7_050_000, updatedAtMs: 3_000 }],
    };

    const afterChanged = applyQuoteDeltaToSnapshot(afterSame, changedDelta)!;
    expect(afterChanged.optionPositions).not.toBe(snap.optionPositions);
    expect(afterChanged.optionPositions[0]!.markSubCents).toBe(16_000);
    expect(afterChanged.equityPositions).not.toBe(snap.equityPositions);
    expect(afterChanged.equityPositions[0]!.lastPriceSubCents).toBe(7_050_000);
    expect(afterChanged.priceTriggers).not.toBe(snap.priceTriggers);
    expect(afterChanged.priceTriggers[0]!.lastObservedUnderlyingSubCents).toBe(7_050_000);
  });
});
