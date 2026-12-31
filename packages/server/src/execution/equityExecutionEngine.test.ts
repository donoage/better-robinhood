import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RISK_POLICY,
  GUARD_CHECK_CODES,
  type Account,
  type EquityBrokerOrder,
  type EquityPosition,
  type PortfolioSummary,
} from '@better-robinhood/shared';
import { AbortError, FakeClock } from '../clock.js';
import { SqliteLedger } from '../ledger/sqliteLedger.js';
import type { OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import { EquityExecutionEngine } from './equityExecutionEngine.js';
import type { EquityQuoteSnapshot } from './equityGuardrails.js';
import { deriveDeterministicUuidV4 } from './executionEngine.js';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const TEST_ACCOUNT: Account = {
  accountNumber: 'ACCT-EQ-1',
  type: 'margin',
  brokerageAccountType: 'individual',
  agenticAllowed: true,
  optionLevel: 'option_level_3',
  state: 'active',
};

const TEST_PORTFOLIO: PortfolioSummary = {
  accountNumber: 'ACCT-EQ-1',
  totalValueCents: 10_000_000,
  equityValueCents: 5_000_000,
  optionsValueCents: 0,
  cashCents: 5_000_000,
  buyingPowerCents: 10_000_000,
  optionsBuyingPowerCents: 10_000_000,
  dayPnlCents: 0,
  dayPnlPct: 0,
  asOfMs: 1_700_000_000_000,
};

function makeBrokerOrder(overrides: Partial<EquityBrokerOrder> = {}): EquityBrokerOrder {
  return {
    brokerOrderId: 'eq-brk-1',
    refId: '11111111-1111-4111-8111-111111111111',
    accountNumber: TEST_ACCOUNT.accountNumber,
    symbol: 'AAPL',
    side: 'buy',
    orderType: 'limit',
    quantity: 10,
    processedQuantity: 0,
    remainingQuantity: 10,
    limitPriceSubCents: 2_000_000,
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    state: 'confirmed',
    isReplaceable: false,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function makeEquityPos(overrides: Partial<EquityPosition> = {}): EquityPosition {
  return {
    accountNumber: TEST_ACCOUNT.accountNumber,
    symbol: 'AAPL',
    quantity: 20,
    availableQty: 20,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingOptionsEventsQty: 0,
    averageCostSubCents: 1_900_000,
    lastPriceSubCents: 2_000_000,
    bidSubCents: 1_999_500,
    askSubCents: 2_000_500,
    dayPnlCents: 0,
    totalPnlCents: 20_000,
    totalPnlPct: 5,
    marketValueCents: 400_000,
    tradable: true,
    ...overrides,
  };
}

function createLiveLedger(nowMs: number): SqliteLedger {
  const ledger = new SqliteLedger(':memory:');
  ledger.saveRiskPolicy(
    {
      ...DEFAULT_RISK_POLICY,
      mode: 'LIVE',
      allowMarketOrders: true,
      maxNotionalPerOrderCents: 5_000_000,
    },
    nowMs,
  );
  return ledger;
}

describe('EquityExecutionEngine cancelEpochBySymbol cap', () => {
  it('bounds cancelEpochBySymbol to 1000 entries with LRU eviction while preserving active chase symbols', () => {
    const engine = new EquityExecutionEngine({
      mcpClient: {} as OfficialRobinhoodMcpClient,
      ledger: {} as SqliteLedger,
      getAccount: () => null,
      getPortfolio: () => null,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    const internal = engine as unknown as {
      bumpSymbolCancelEpoch: (symbol: string) => void;
      cancelEpochBySymbol: Map<string, number>;
      activeChaseControllers: Map<string, Set<AbortController>>;
    };

    // Pin SYM0 with an active chase controller so eviction skips it; empty set on SYM_EMPTY must NOT pin it
    internal.bumpSymbolCancelEpoch('SYM0');
    internal.activeChaseControllers.set('SYM0', new Set([new AbortController()]));
    internal.bumpSymbolCancelEpoch('SYM_EMPTY');
    internal.activeChaseControllers.set('SYM_EMPTY', new Set());

    for (let i = 1; i <= 1_200; i++) {
      internal.bumpSymbolCancelEpoch(`SYM${i}`);
    }

    expect(internal.cancelEpochBySymbol.size).toBeLessThanOrEqual(1_000);
    // Pinned active chase symbol and most recently bumped symbols are retained; oldest inactive & empty-set evicted
    expect(internal.cancelEpochBySymbol.has('SYM0')).toBe(true);
    expect(internal.cancelEpochBySymbol.has('SYM_EMPTY')).toBe(false);
    expect(internal.cancelEpochBySymbol.has('SYM1')).toBe(false);
    expect(internal.cancelEpochBySymbol.has('SYM1200')).toBe(true);

    engine.close();
  });
});

describe('EquityExecutionEngine Round-1 audit fixes', () => {
  it('blocks concurrent walkEquityOrder via atomic REPLACE saga, marks REPLACING, uses deterministic refId, and preempts on CancelEpoch', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };
    const origBroker = makeBrokerOrder({ brokerOrderId: 'eq-walk-1', limitPriceSubCents: 1_999_000 });
    let eqOrders: EquityBrokerOrder[] = [origBroker];
    ledger.insertOrder({
      id: 'local-walk-1',
      refId: origBroker.refId!,
      payloadHash: 'hash-1',
      brokerOrderId: origBroker.brokerOrderId,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 0,
      limitPriceSubCents: 1_999_000,
      multiplier: 1,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const cancelGate = createDeferred<EquityBrokerOrder>();
    let stateDuringCancel: string | undefined;
    const placeEquityOrder = vi.fn(async (params: { refId: string }): Promise<EquityBrokerOrder> =>
      makeBrokerOrder({
        brokerOrderId: 'eq-walk-2',
        refId: params.refId,
        limitPriceSubCents: 1_999_500,
      }),
    );
    const cancelEquityOrder = vi.fn(async (id: string) => {
      stateDuringCancel = ledger.findOrderById('local-walk-1')?.state;
      if (id === 'eq-walk-1') return cancelGate.promise;
      return makeBrokerOrder({ brokerOrderId: id, state: 'cancelled', remainingQuantity: 0 });
    });

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: false,
        hasGetEquityOrders: true,
      }),
      cancelEquityOrder,
      placeEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 10,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [],
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: () => {},
    });

    const walk1Promise = engine.walkEquityOrder(
      { brokerOrderId: 'eq-walk-1', newLimitPriceSubCents: 1_999_500, ackWideSpread: false, ackCollarOverride: false },
      TEST_ACCOUNT.accountNumber,
    );
    await Promise.resolve();
    await Promise.resolve();

    // Local order transitioned to REPLACING before cancel; active REPLACE saga blocks concurrent walk2
    expect(stateDuringCancel).toBe('REPLACING');
    const activeSagas = ledger.listActiveSagas();
    expect(activeSagas).toHaveLength(1);
    const activeSagaId = activeSagas[0]!.id;

    await expect(
      engine.walkEquityOrder(
        { brokerOrderId: 'eq-walk-1', newLimitPriceSubCents: 2_000_000, ackWideSpread: false, ackCollarOverride: false },
        TEST_ACCOUNT.accountNumber,
      ),
    ).rejects.toMatchObject({ code: 'CONTRACT_LOCKED', statusCode: 409 });

    // Complete walk1 cancel -> replacement uses deterministic refId derived from brokerOrderId + sagaId
    cancelGate.resolve(makeBrokerOrder({ brokerOrderId: 'eq-walk-1', state: 'cancelled', remainingQuantity: 0 }));
    const walk1Res = await walk1Promise;
    expect(walk1Res.aborted).toBe(false);
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    const placedRefId = (placeEquityOrder.mock.calls[0]![0] as { refId: string }).refId;
    expect(placedRefId).toBe(deriveDeterministicUuidV4(`eq-walk:eq-walk-1:${activeSagaId}`));
    expect(ledger.getSaga(activeSagaId)?.state).toBe('COMPLETED');
    expect(ledger.listActiveSagas()).toHaveLength(0);

    // Preemption during in-flight placeEquityOrder immediately cancels the newly placed open order
    const placeStarted = createDeferred<void>();
    const placeGate = createDeferred<EquityBrokerOrder>();
    const preemptCancel = vi.fn(async (id: string) =>
      makeBrokerOrder({ brokerOrderId: id, state: 'cancelled', remainingQuantity: 0 }),
    );
    (mcpClient as unknown as Record<string, unknown>)['cancelEquityOrder'] = preemptCancel;
    (mcpClient as unknown as Record<string, unknown>)['placeEquityOrder'] = vi.fn(() => {
      placeStarted.resolve();
      return placeGate.promise;
    });
    const walk2Promise = engine.walkEquityOrder(
      { brokerOrderId: 'eq-walk-2', newLimitPriceSubCents: 2_000_000, ackWideSpread: false, ackCollarOverride: false },
      TEST_ACCOUNT.accountNumber,
    );
    await placeStarted.promise;
    // Kill-switch fires while replacement placeEquityOrder is in flight
    await engine.cancelAllEquityOrders(TEST_ACCOUNT.accountNumber);
    placeGate.resolve(makeBrokerOrder({ brokerOrderId: 'eq-walk-3', state: 'confirmed', remainingQuantity: 10 }));
    const walk2Res = await walk2Promise;
    expect(walk2Res.aborted).toBe(true);
    expect(preemptCancel).toHaveBeenCalledWith('eq-walk-3', TEST_ACCOUNT.accountNumber);
    expect(ledger.listActiveSagas()).toHaveLength(0);

    engine.close();
    ledger.close();
  });

  it('keeps cached order pending_cancel (preserving remainingQuantity) and SQLite CANCEL_REQUESTED on unexpanded cancel ACK', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const openOrd = makeBrokerOrder({ brokerOrderId: 'eq-ack-1', remainingQuantity: 7, processedQuantity: 3 });
    let eqOrders: EquityBrokerOrder[] = [openOrd];
    ledger.insertOrder({
      id: 'local-ack-1',
      refId: openOrd.refId!,
      payloadHash: 'hash-ack',
      brokerOrderId: openOrd.brokerOrderId,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 3,
      limitPriceSubCents: 2_000_000,
      multiplier: 1,
      state: 'PARTIALLY_FILLED',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true }),
      cancelEquityOrder: vi.fn(async () => ({ cancelled: true, brokerOrderId: 'eq-ack-1' })),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: () => {},
    });

    const res = await engine.cancelEquityOrder('eq-ack-1', TEST_ACCOUNT.accountNumber);
    expect(res.cancelled).toBe(true);
    expect(res.brokerOrder?.state).toBe('pending_cancel');
    expect(res.brokerOrder?.remainingQuantity).toBe(7);
    expect(eqOrders[0]?.state).toBe('pending_cancel');
    expect(eqOrders[0]?.remainingQuantity).toBe(7);
    expect(ledger.findOrderById('local-ack-1')?.state).toBe('CANCEL_REQUESTED');

    // Stale broker poll reporting 'confirmed' must NOT regress CANCEL_REQUESTED to ACCEPTED_WORKING
    engine.syncBrokerOrdersToLedger([
      makeBrokerOrder({ brokerOrderId: 'eq-ack-1', state: 'confirmed', processedQuantity: 3 }),
    ]);
    expect(ledger.findOrderById('local-ack-1')?.state).toBe('CANCEL_REQUESTED');

    // 'pending_canceled' / 'pending_cancelled' map to CANCEL_REQUESTED; 'expired' / 'voided' map to CANCELLED
    engine.syncBrokerOrdersToLedger([
      makeBrokerOrder({ brokerOrderId: 'eq-ack-1', state: 'expired', processedQuantity: 3, remainingQuantity: 0 }),
    ]);
    expect(ledger.findOrderById('local-ack-1')?.state).toBe('CANCELLED');

    engine.close();
    ledger.close();
  });

  it('flattenEquityPosition fetches fresh open orders, cancels both sells and buys, halts on unconfirmed sell cancel, and refreshes positions', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };
    const openSell = makeBrokerOrder({ brokerOrderId: 'eq-sell-1', side: 'sell', quantity: 5, remainingQuantity: 5 });
    const openBuy = makeBrokerOrder({ brokerOrderId: 'eq-buy-1', side: 'buy', quantity: 5, remainingQuantity: 5 });
    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [makeEquityPos({ quantity: 20, collateralHeldQty: 5 })];

    // Case 1: Sell cancel fails -> halts for manual intervention (never submits duplicate sell)
    const placeSpy = vi.fn();
    const mcpClientFail = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
      getEquityOrders: vi.fn(async () => [openSell, openBuy]),
      cancelEquityOrder: vi.fn(async (id: string) => {
        if (id === 'eq-sell-1') throw new Error('broker cancel timeout');
        return { ...openBuy, state: 'cancelled', remainingQuantity: 0 };
      }),
      placeEquityOrder: placeSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const engineFail = new EquityExecutionEngine({
      mcpClient: mcpClientFail,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 10,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      refreshEquityPositions: vi.fn(async () => eqPositions),
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    await expect(
      engineFail.flattenEquityPosition({
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        aggressionTicks: 1,
      }),
    ).rejects.toMatchObject({ code: 'FLATTEN_CANCEL_UNCONFIRMED', statusCode: 409 });
    expect(placeSpy).not.toHaveBeenCalled();
    expect(ledger.listActiveSagas()).toHaveLength(0);

    // Case 2: Both sell & buy cancels confirm terminal, positions refresh shows 10 held (2 collateral -> sells 8)
    const cancelledIds: string[] = [];
    const refreshedPositions = [makeEquityPos({ quantity: 10, collateralHeldQty: 2, availableQty: 8 })];
    const placeSuccess = vi.fn(async (params: { quantity?: number; refId: string }) =>
      makeBrokerOrder({
        brokerOrderId: 'eq-flat-out',
        refId: params.refId,
        side: 'sell',
        orderType: 'market',
        state: 'filled',
        quantity: params.quantity ?? 0,
        processedQuantity: params.quantity ?? 0,
        remainingQuantity: 0,
      }),
    );
    const mcpClientOk = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
      getEquityOrders: vi.fn(async () => [openSell, openBuy]),
      cancelEquityOrder: vi.fn(async (id: string) => {
        cancelledIds.push(id);
        const orig = id === 'eq-sell-1' ? openSell : openBuy;
        return { ...orig, state: 'cancelled', remainingQuantity: 0 };
      }),
      placeEquityOrder: placeSuccess,
    } as unknown as OfficialRobinhoodMcpClient;

    const refreshPosSpy = vi.fn(async () => {
      eqPositions = refreshedPositions;
      return refreshedPositions;
    });
    const engineOk = new EquityExecutionEngine({
      mcpClient: mcpClientOk,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 10,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      refreshEquityPositions: refreshPosSpy,
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    const flatRes = await engineOk.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    expect(cancelledIds.sort()).toEqual(['eq-buy-1', 'eq-sell-1']);
    // Refreshed post-cancel (after discovering uncached broker orders) to observe final available qty
    expect(refreshPosSpy).toHaveBeenCalled();
    expect(flatRes.cancelledWorkingCount).toBe(2);
    expect(placeSuccess).toHaveBeenCalledTimes(1);
    expect((placeSuccess.mock.calls[0]![0] as { quantity: number }).quantity).toBe(8);

    engineFail.close();
    engineOk.close();
    ledger.close();
  });

  it('preempts submitEquityOrder on CancelEpoch during quote fetch or in-flight placeEquityOrder and isolates cross-account portfolio', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'MSFT',
      lastPriceSubCents: 4_000_000,
      bidSubCents: 3_999_000,
      askSubCents: 4_001_000,
      quoteAsOfMs: clock.now(),
    };
    let eqOrders: EquityBrokerOrder[] = [];

    // 1. Cross-account portfolio check: portfolio belongs to OTHER account -> PORTFOLIO_UNAVAILABLE
    const wrongAcctEngine = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true }),
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => ({ ...TEST_PORTFOLIO, accountNumber: 'ACCT-OTHER' }),
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    const preview = await wrongAcctEngine.previewEquityOrder({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'MSFT',
      side: 'buy',
      orderType: 'limit',
      quantity: 1,
      limitPriceSubCents: 4_000_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      skipBrokerReview: true,
      ackWideSpread: false,
      ackCollarOverride: false,
    });
    expect(preview.evaluation.allowed).toBe(false);
    expect(preview.evaluation.checks.some((c) => c.code === GUARD_CHECK_CODES.PORTFOLIO_UNAVAILABLE)).toBe(true);
    wrongAcctEngine.close();

    // 2. CancelEpoch bumped while fetching quote aborts before placing order
    const quoteGate = createDeferred<EquityQuoteSnapshot>();
    const placeSpy = vi.fn();
    const cancelSpy = vi.fn(async (id: string) =>
      makeBrokerOrder({ brokerOrderId: id, symbol: 'MSFT', state: 'cancelled', remainingQuantity: 0 }),
    );
    const engine = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true }),
        placeEquityOrder: placeSpy,
        cancelEquityOrder: cancelSpy,
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: () => quoteGate.promise,
      getEquityPositions: () => [],
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: () => {},
    });

    const abortedSubmit = engine.submitEquityOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'limit',
        quantity: 2,
        limitPriceSubCents: 4_000_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
    });
    await engine.cancelAllEquityOrders(TEST_ACCOUNT.accountNumber);
    quoteGate.resolve(quote);
    await expect(abortedSubmit).rejects.toBeInstanceOf(AbortError);
    expect(placeSpy).not.toHaveBeenCalled();

    // 3. CancelEpoch bumped while placeEquityOrder is in flight -> immediately cancels open ACKed order and skips SMART chase
    const placeGate = createDeferred<EquityBrokerOrder>();
    placeSpy.mockImplementationOnce(() => placeGate.promise);
    const engine2 = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true }),
        placeEquityOrder: placeSpy,
        cancelEquityOrder: cancelSpy,
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [],
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: () => {},
    });

    const inflightSubmit = engine2.submitEquityOrder({
      refId: '33333333-3333-4333-8333-333333333333',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 2,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
    });
    await Promise.resolve();
    await engine2.cancelAllEquityOrders(TEST_ACCOUNT.accountNumber);
    placeGate.resolve(
      makeBrokerOrder({
        brokerOrderId: 'eq-preempt-1',
        refId: '33333333-3333-4333-8333-333333333333',
        symbol: 'MSFT',
        state: 'confirmed',
        quantity: 2,
        remainingQuantity: 2,
        limitPriceSubCents: 4_000_000,
      }),
    );
    const res = await inflightSubmit;
    expect(cancelSpy).toHaveBeenCalledWith('eq-preempt-1', TEST_ACCOUNT.accountNumber);
    expect(res.order.state).toBe('CANCELLED');
    // Verify no SMART chase controller was spawned
    const activeChases = (
      engine2 as unknown as { activeChaseControllers: Map<string, Set<AbortController>> }
    ).activeChaseControllers;
    expect(activeChases.size).toBe(0);

    engine.close();
    engine2.close();
    ledger.close();
  });
});

describe('EquityExecutionEngine Round-2 audit fixes (C-1, H-1, H-4, H-6, M-2)', () => {
  it('C-1: flattenEquityPosition pre-validates mode, transport, account, locks, market session, quote, and position/fractional BEFORE cancelling any resting order', async () => {
    // Wed Dec 16 2026 10:00 ET (RTH)
    const RTH_MS = Date.UTC(2026, 11, 16, 15, 0, 0);
    // Sat Dec 19 2026 12:00 ET (CLOSED)
    const CLOSED_MS = Date.UTC(2026, 11, 19, 17, 0, 0);
    // Wed Dec 16 2026 17:30 ET (AFTER_HOURS)
    const AFTER_HOURS_MS = Date.UTC(2026, 11, 16, 22, 30, 0);

    const clock = new FakeClock(RTH_MS);
    const ledger = createLiveLedger(clock.now());
    const cancelSpy = vi.fn();
    const placeSpy = vi.fn();

    let transportState: 'READY' | 'DISCONNECTED' | 'SCHEMA_MISMATCH' = 'READY';
    let account: Account | null = TEST_ACCOUNT;
    let quote: EquityQuoteSnapshot | null = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: RTH_MS,
    };
    let positions: EquityPosition[] = [makeEquityPos({ quantity: 10, availableQty: 10 })];
    const restingOrder = makeBrokerOrder({
      brokerOrderId: 'eq-rest-1',
      side: 'sell',
      quantity: 5,
      remainingQuantity: 5,
    });

    const mcpClient = {
      getTransportState: () => transportState,
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
      getEquityOrders: vi.fn(async () => [restingOrder]),
      cancelEquityOrder: cancelSpy,
      placeEquityOrder: placeSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: false,
      getAccount: () => account,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => positions,
      getEquityOrders: () => [restingOrder],
      setEquityOrders: () => {},
      setEquityPositions: (p) => {
        positions = p;
      },
    });

    // (a) READ_ONLY_MODE
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'READ_ONLY' }, clock.now());
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_MODE' });

    // (b) SCHEMA_MISMATCH & DISCONNECTED
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true }, clock.now());
    transportState = 'SCHEMA_MISMATCH';
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'SCHEMA_MISMATCH' });
    transportState = 'DISCONNECTED';
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'TRANSPORT_NOT_READY' });
    transportState = 'READY';

    // (c) Non-agentic account
    account = { ...TEST_ACCOUNT, agenticAllowed: false };
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'AGENTIC_TRADING_DISABLED' });
    account = TEST_ACCOUNT;

    // (d) Active RECONCILING lock & running REPLACE saga
    ledger.insertOrder({
      id: 'eq-lock-rec',
      refId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      payloadHash: 'h-lock',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 5sh',
      action: 'STC',
      orderType: 'limit',
      side: 'sell',
      positionEffect: 'close',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 2_000_000,
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const recLockPromise = engine.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    recLockPromise.catch(() => {});
    await clock.advance(2_000);
    await expect(recLockPromise).rejects.toMatchObject({ code: 'CONTRACT_LOCKED' });
    ledger.updateOrder('eq-lock-rec', { state: 'CANCELLED', updatedAtMs: clock.now() });

    ledger.insertSaga({
      id: 'replace-saga-active',
      sagaType: 'REPLACE',
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: 'eq:AAPL',
      state: 'RUNNING',
      context: {},
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const repSagaPromise = engine.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    repSagaPromise.catch(() => {});
    await clock.advance(2_000);
    await expect(repSagaPromise).rejects.toMatchObject({ code: 'CONTRACT_LOCKED' });
    ledger.updateSaga('replace-saga-active', { state: 'COMPLETED', updatedAtMs: clock.now() });

    // (e) Closed market & disallowed extended hours
    clock.setNow(CLOSED_MS);
    quote = { ...quote!, quoteAsOfMs: CLOSED_MS };
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'EQUITY_MARKET_CLOSED' });

    clock.setNow(AFTER_HOURS_MS);
    quote = { ...quote!, quoteAsOfMs: AFTER_HOURS_MS };
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowEquityExtendedHours: false },
      clock.now(),
    );
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'EXTENDED_HOURS_DISABLED' });

    // (g) Fractional < 1 share outside RTH even when extended hours allowed
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowEquityExtendedHours: true },
      clock.now(),
    );
    positions = [makeEquityPos({ quantity: 0.5, availableQty: 0.5, collateralHeldQty: 0 })];
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'FRACTIONAL_EXTENDED_HOURS_BLOCKED' });

    // (g) Collateral-locked position
    clock.setNow(RTH_MS);
    quote = { ...quote!, quoteAsOfMs: RTH_MS };
    positions = [makeEquityPos({ quantity: 100, collateralHeldQty: 100, availableQty: 0 })];
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'SHARES_LOCKED_FOR_COLLATERAL' });

    // (f) Frozen & crossed quotes
    positions = [makeEquityPos({ quantity: 10, collateralHeldQty: 0, availableQty: 10 })];
    quote = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: RTH_MS - 30_000,
    };
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'QUOTE_FROZEN' });

    quote = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 2_001_000,
      askSubCents: 2_000_000,
      quoteAsOfMs: RTH_MS,
    };
    await expect(
      engine.flattenEquityPosition({ accountNumber: TEST_ACCOUNT.accountNumber, symbol: 'AAPL', aggressionTicks: 1 }),
    ).rejects.toMatchObject({ code: 'CROSSED_QUOTE' });

    // Crucial C-1 invariant: ZERO cancellations and ZERO sagas left behind!
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(placeSpy).not.toHaveBeenCalled();
    expect(ledger.listActiveSagas()).toHaveLength(0);

    engine.close();
    ledger.close();
  });

  it('H-1: reconcileEquityOrder respects capabilities, tries getEquityOrderById first, matches clock-skew tuple fallback, and enforces 15s grace window', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    let hasGetEquityOrders = false;
    const serverClockOffsetMs = 120_000; // +2 min broker skew

    const getEquityOrderById = vi.fn(async () => null as EquityBrokerOrder | null);
    const getEquityOrders = vi.fn(async () => [] as EquityBrokerOrder[]);

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders }),
      getServerClockOffsetMs: () => serverClockOffsetMs,
      getEquityOrderById,
      getEquityOrders,
    } as unknown as OfficialRobinhoodMcpClient;

    let eqOrders: EquityBrokerOrder[] = [];
    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      reconcilePollDelayMs: 50,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: () => {},
    });

    // 1. Capabilities unavailable -> stays RECONCILING (never silently expires!)
    ledger.insertOrder({
      id: 'rec-cap-1',
      refId: '11111111-1111-4111-8111-111111111101',
      payloadHash: 'h1',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 5sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 2_000_000,
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: null,
      createdAtMs: clock.now() - 60_000,
      updatedAtMs: clock.now() - 60_000,
    });
    await engine.reconcileEquityOrder('rec-cap-1', { maxAttempts: 1 });
    expect(ledger.findOrderById('rec-cap-1')?.state).toBe('RECONCILING');
    expect(getEquityOrders).not.toHaveBeenCalled();

    // 2. Known brokerOrderId -> tries getEquityOrderById first without paging getEquityOrders
    hasGetEquityOrders = true;
    ledger.insertOrder({
      id: 'rec-byid-1',
      refId: '11111111-1111-4111-8111-111111111102',
      payloadHash: 'h2',
      brokerOrderId: 'eq-known-99',
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 5sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 5,
      filledQuantity: 0,
      limitPriceSubCents: 2_000_000,
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    getEquityOrderById.mockResolvedValueOnce(
      makeBrokerOrder({
        brokerOrderId: 'eq-known-99',
        refId: undefined,
        state: 'filled',
        quantity: 5,
        processedQuantity: 5,
        remainingQuantity: 0,
      }),
    );
    await engine.reconcileEquityOrder('rec-byid-1', { maxAttempts: 1 });
    expect(getEquityOrderById).toHaveBeenCalledWith('eq-known-99', TEST_ACCOUNT.accountNumber, expect.anything());
    expect(getEquityOrders).not.toHaveBeenCalled();
    expect(ledger.findOrderById('rec-byid-1')?.state).toBe('FILLED');

    // 3. Clock-skew-calibrated tuple fallback when broker omits ref_id
    ledger.insertOrder({
      id: 'rec-tuple-1',
      refId: '11111111-1111-4111-8111-111111111103',
      payloadHash: 'h3',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'MSFT',
      optionId: 'eq:MSFT',
      contractLabel: 'MSFT 4sh',
      action: 'BTO',
      orderType: 'smart_chase',
      side: 'buy',
      positionEffect: 'open',
      quantity: 4,
      filledQuantity: 0,
      limitPriceSubCents: 4_000_000,
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    getEquityOrders.mockResolvedValueOnce([
      makeBrokerOrder({
        brokerOrderId: 'eq-skewed-1',
        refId: undefined,
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'limit',
        quantity: 4,
        processedQuantity: 0,
        remainingQuantity: 4,
        limitPriceSubCents: 4_000_000,
        state: 'confirmed',
        createdAtMs: clock.now() + serverClockOffsetMs + 500, // +2m0.5s skewed broker clock
      }),
    ]);
    await engine.reconcileEquityOrder('rec-tuple-1', { maxAttempts: 1 });
    expect(ledger.findOrderById('rec-tuple-1')?.state).toBe('ACCEPTED_WORKING');
    expect(ledger.findOrderById('rec-tuple-1')?.brokerOrderId).toBe('eq-skewed-1');

    // 4. Single miss within 15s grace window keeps RECONCILING; once 15s elapses expires cleanly
    ledger.insertOrder({
      id: 'rec-grace-1',
      refId: '11111111-1111-4111-8111-111111111104',
      payloadHash: 'h4',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'NVDA',
      optionId: 'eq:NVDA',
      contractLabel: 'NVDA 2sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 2,
      filledQuantity: 0,
      limitPriceSubCents: 1_400_000,
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    getEquityOrders.mockResolvedValueOnce([]);
    await clock.advance(5_000);
    await engine.reconcileEquityOrder('rec-grace-1', { maxAttempts: 1 });
    expect(ledger.findOrderById('rec-grace-1')?.state).toBe('RECONCILING');

    getEquityOrders.mockResolvedValueOnce([]);
    await clock.advance(11_000); // total 16_000ms >= 15_000ms grace window
    await engine.reconcileEquityOrder('rec-grace-1', { maxAttempts: 1 });
    expect(ledger.findOrderById('rec-grace-1')?.state).toBe('NOT_FOUND_EXPIRED');

    engine.close();
    ledger.close();
  });

  it('H-4: recoverEquityOrderAfterFailedReplace checks open orders when brk-old is cancelled, re-binding brk-new or escalating on open-orders failure', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };

    // Case 1: Native replace times out after broker already replaced brk-old -> brk-new
    const origBroker = makeBrokerOrder({
      brokerOrderId: 'eq-brk-old',
      isReplaceable: true,
      limitPriceSubCents: 1_999_000,
      quantity: 10,
      remainingQuantity: 10,
    });
    let eqOrders: EquityBrokerOrder[] = [origBroker];
    ledger.insertOrder({
      id: 'local-h4-1',
      refId: origBroker.refId!,
      payloadHash: 'h4-1',
      brokerOrderId: 'eq-brk-old',
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 0,
      limitPriceSubCents: 1_999_000,
      multiplier: 1,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const getEquityOrderById = vi.fn(async (id: string) =>
      id === 'eq-brk-old'
        ? makeBrokerOrder({ brokerOrderId: 'eq-brk-old', state: 'cancelled', remainingQuantity: 0 })
        : null,
    );
    const getEquityOrders = vi.fn(async () => [
      makeBrokerOrder({
        brokerOrderId: 'eq-brk-new',
        refId: undefined,
        state: 'confirmed',
        limitPriceSubCents: 1_999_500,
        quantity: 10,
        processedQuantity: 0,
        remainingQuantity: 10,
        createdAtMs: clock.now() + 100,
      }),
    ]);

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      getServerClockOffsetMs: () => 0,
      replaceEquityOrder: vi.fn(async () => {
        throw new Error('504 Gateway Timeout');
      }),
      getEquityOrderById,
      getEquityOrders,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [],
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: () => {},
    });

    await expect(
      engine.walkEquityOrder(
        { brokerOrderId: 'eq-brk-old', newLimitPriceSubCents: 1_999_500, ackWideSpread: false, ackCollarOverride: false },
        TEST_ACCOUNT.accountNumber,
      ),
    ).rejects.toThrow(/504 Gateway Timeout/);

    const rebound = ledger.findOrderById('local-h4-1');
    expect(rebound?.state).toBe('ACCEPTED_WORKING');
    expect(rebound?.brokerOrderId).toBe('eq-brk-new');
    expect(rebound?.limitPriceSubCents).toBe(1_999_500);

    // Case 2: Open-orders verification fails -> escalates to NEEDS_MANUAL_INTERVENTION (never unlocks as CANCELLED)
    getEquityOrderById.mockResolvedValueOnce(
      makeBrokerOrder({ brokerOrderId: 'eq-brk-new', state: 'cancelled', remainingQuantity: 0 }),
    );
    getEquityOrders.mockRejectedValueOnce(new Error('network down'));
    eqOrders = [
      makeBrokerOrder({
        brokerOrderId: 'eq-brk-new',
        isReplaceable: true,
        limitPriceSubCents: 1_999_500,
        quantity: 10,
        remainingQuantity: 10,
      }),
    ];

    await expect(
      engine.walkEquityOrder(
        { brokerOrderId: 'eq-brk-new', newLimitPriceSubCents: 2_000_000, ackWideSpread: false, ackCollarOverride: false },
        TEST_ACCOUNT.accountNumber,
      ),
    ).rejects.toThrow(/504 Gateway Timeout/);
    expect(ledger.findOrderById('local-h4-1')?.state).toBe('NEEDS_MANUAL_INTERVENTION');

    engine.close();
    ledger.close();
  });

  it('H-6: remaining-only native replaceEquityOrder preserves prior fills & applies accurate delta in walkEquityOrderInternal and runEquitySmartChaseLoop, with REPLACE saga lock', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };

    // Part A: walkEquityOrderInternal native replace with 3 already filled + remaining-only (7sh, 2 filled on replace -> 5 total, +2 delta)
    let eqPositions: EquityPosition[] = [makeEquityPos({ quantity: 3, availableQty: 3 })];
    const partialOrig = makeBrokerOrder({
      brokerOrderId: 'eq-rem-1',
      isReplaceable: true,
      quantity: 10,
      processedQuantity: 3,
      remainingQuantity: 7,
      state: 'partially_filled',
      limitPriceSubCents: 1_999_000,
    });
    let eqOrders: EquityBrokerOrder[] = [partialOrig];
    ledger.insertOrder({
      id: 'local-rem-1',
      refId: partialOrig.refId!,
      payloadHash: 'h-rem-1',
      brokerOrderId: 'eq-rem-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 3,
      limitPriceSubCents: 1_999_000,
      multiplier: 1,
      state: 'PARTIALLY_FILLED',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const replaceEquityOrder = vi.fn(async (): Promise<EquityBrokerOrder> =>
      makeBrokerOrder({
        brokerOrderId: 'eq-rem-2',
        isReplaceable: true,
        quantity: 7, // remaining-only quantity!
        processedQuantity: 2, // 2 more filled on replacement!
        remainingQuantity: 5,
        state: 'partially_filled',
        limitPriceSubCents: 1_999_500,
        averageFillPriceSubCents: 1_999_500,
      }),
    );

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      replaceEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    await engine.walkEquityOrder(
      { brokerOrderId: 'eq-rem-1', newLimitPriceSubCents: 1_999_500, ackWideSpread: false, ackCollarOverride: false },
      TEST_ACCOUNT.accountNumber,
    );
    expect(ledger.findOrderById('local-rem-1')?.filledQuantity).toBe(5);
    expect(eqPositions[0]?.quantity).toBe(5); // 3 prior + 2 incremental delta!

    // Part B: runEquitySmartChaseLoop acquires REPLACE saga + REPLACING state and handles remaining-only replace
    let stateDuringChaseReplace: string | undefined;
    let activeSagasDuringChaseReplace = 0;
    const chaseReplaceGate = createDeferred<EquityBrokerOrder>();
    const chaseReplaceStarted = createDeferred<void>();
    const wideQuote: EquityQuoteSnapshot = {
      symbol: 'MSFT',
      lastPriceSubCents: 4_000_500,
      bidSubCents: 4_000_000,
      askSubCents: 4_001_000, // 10 ticks wide
      quoteAsOfMs: clock.now(),
    };
    let msftPositions: EquityPosition[] = [];
    let msftOrders: EquityBrokerOrder[] = [];
    let chaseLocalId = '';

    const chaseMcp = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      placeEquityOrder: vi.fn(async (params: { refId: string }) =>
        makeBrokerOrder({
          brokerOrderId: 'eq-chase-1',
          refId: params.refId,
          symbol: 'MSFT',
          isReplaceable: true,
          quantity: 10,
          processedQuantity: 3,
          remainingQuantity: 7,
          state: 'partially_filled',
          limitPriceSubCents: 4_000_500,
          averageFillPriceSubCents: 4_000_500,
        }),
      ),
      getEquityOrderById: vi.fn(async () =>
        makeBrokerOrder({
          brokerOrderId: 'eq-chase-1',
          symbol: 'MSFT',
          isReplaceable: true,
          quantity: 10,
          processedQuantity: 3,
          remainingQuantity: 7,
          state: 'partially_filled',
          limitPriceSubCents: 4_000_500,
        }),
      ),
      replaceEquityOrder: vi.fn(() => {
        stateDuringChaseReplace = ledger.findOrderById(chaseLocalId)?.state;
        activeSagasDuringChaseReplace = ledger
          .listActiveSagasForOption('eq:MSFT', TEST_ACCOUNT.accountNumber)
          .filter((s) => s.sagaType === 'REPLACE').length;
        chaseReplaceStarted.resolve();
        return chaseReplaceGate.promise;
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const chaseEngine = new EquityExecutionEngine({
      mcpClient: chaseMcp,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => ({ ...wideQuote, quoteAsOfMs: clock.now() }),
      fetchFreshEquityQuote: async () => ({ ...wideQuote, quoteAsOfMs: clock.now() }),
      getEquityPositions: () => msftPositions,
      getEquityOrders: () => msftOrders,
      setEquityOrders: (o) => {
        msftOrders = o;
      },
      setEquityPositions: (p) => {
        msftPositions = p;
      },
    });

    const chaseRes = await chaseEngine.submitEquityOrder({
      refId: '44444444-4444-4444-8444-444444444444',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 10,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
        smartStepIntervalMs: 150,
        smartMaxSteps: 2,
      },
    });
    chaseLocalId = chaseRes.order.id;
    expect(msftPositions[0]?.quantity).toBe(3);

    // Advance FakeClock deterministically to trigger step 1 dwell -> Path A replace
    await clock.advance(200);
    await chaseReplaceStarted.promise;

    expect(stateDuringChaseReplace).toBe('REPLACING');
    expect(activeSagasDuringChaseReplace).toBe(1);

    // Resolve remaining-only replace (7sh, 7 filled -> total 10sh filled, +7 delta -> 10sh position)
    chaseReplaceGate.resolve(
      makeBrokerOrder({
        brokerOrderId: 'eq-chase-2',
        symbol: 'MSFT',
        isReplaceable: false,
        quantity: 7,
        processedQuantity: 7,
        remainingQuantity: 0,
        state: 'filled',
        limitPriceSubCents: 4_001_000,
        averageFillPriceSubCents: 4_001_000,
      }),
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(ledger.findOrderById(chaseLocalId)?.state).toBe('FILLED');
    expect(ledger.findOrderById(chaseLocalId)?.filledQuantity).toBe(10);
    expect(msftPositions[0]?.quantity).toBe(10);
    expect(ledger.listActiveSagasForOption('eq:MSFT', TEST_ACCOUNT.accountNumber)).toHaveLength(0);

    engine.close();
    chaseEngine.close();
    ledger.close();
  });

  it('M-2: flattenEquityPosition halts on unconfirmed BUY cancel, and cancelEquityOrder falls back to ledger & handles already-terminal errors', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };
    const openBuy = makeBrokerOrder({
      brokerOrderId: 'eq-buy-stuck',
      side: 'buy',
      quantity: 5,
      remainingQuantity: 5,
    });
    const placeSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
      getEquityOrders: vi.fn(async () => [openBuy]),
      cancelEquityOrder: vi.fn(async (id: string) => {
        if (id === 'eq-buy-stuck') throw new Error('broker timeout on buy cancel');
        throw new Error('Order has already been filled');
      }),
      getEquityOrderById: vi.fn(async (id: string) =>
        makeBrokerOrder({
          brokerOrderId: id,
          state: 'filled',
          quantity: 10,
          processedQuantity: 10,
          remainingQuantity: 0,
        }),
      ),
      placeEquityOrder: placeSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 10,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [makeEquityPos({ quantity: 10, availableQty: 10 })],
      getEquityOrders: () => [], // empty in-memory cache tests ledger fallback in cancelEquityOrder!
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    // 1. Unconfirmed open BUY cancel blocks flatten with FLATTEN_CANCEL_UNCONFIRMED
    await expect(
      engine.flattenEquityPosition({
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        aggressionTicks: 1,
      }),
    ).rejects.toMatchObject({ code: 'FLATTEN_CANCEL_UNCONFIRMED', statusCode: 409 });
    expect(placeSpy).not.toHaveBeenCalled();

    // 2. cancelEquityOrder falls back to SQLite ledger for account-match check, epoch bump, and already-terminal error handling
    ledger.insertOrder({
      id: 'local-cancel-fb',
      refId: '55555555-5555-4555-8555-555555555555',
      payloadHash: 'h-fb',
      brokerOrderId: 'eq-not-in-cache',
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-OTHER',
      assetClass: 'equity',
      symbol: 'TSLA',
      optionId: 'eq:TSLA',
      contractLabel: 'TSLA 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 0,
      limitPriceSubCents: 2_500_000,
      multiplier: 1,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    await expect(
      engine.cancelEquityOrder('eq-not-in-cache', TEST_ACCOUNT.accountNumber, true),
    ).rejects.toMatchObject({ code: 'ACCOUNT_MISMATCH', statusCode: 409 });

    // Matching account + broker throws "already been filled" -> resolves cleanly to FILLED without throwing
    const epochBefore = (
      engine as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('TSLA');
    const termRes = await engine.cancelEquityOrder('eq-not-in-cache', 'ACCT-OTHER', true);
    const epochAfter = (
      engine as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('TSLA');
    expect(epochAfter).toBeGreaterThan(epochBefore);
    expect(termRes.cancelled).toBe(false);
    expect(termRes.brokerOrder?.state).toBe('filled');
    expect(ledger.findOrderById('local-cancel-fb')?.state).toBe('FILLED');

    engine.close();
    ledger.close();
  });

  it('Round-3 HIGH-1/HIGH-2/MEDIUM: flatten builds cancel list after epoch bump & saga, preempt-waits for REPLACE sagas, preserves READ_ONLY safety, and recovery requires qty match', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const freshQuote = (): EquityQuoteSnapshot => ({
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    });

    // (a) HIGH-1: Chase hop replaces X -> Y while flatten awaits its pre-validation quote -> flatten cancels Y too!
    const orderX = makeBrokerOrder({
      brokerOrderId: 'eq-chase-x',
      side: 'buy',
      state: 'confirmed',
      quantity: 4,
      remainingQuantity: 4,
    });
    const orderY = makeBrokerOrder({
      brokerOrderId: 'eq-chase-y',
      side: 'buy',
      state: 'confirmed',
      quantity: 4,
      remainingQuantity: 4,
    });
    let eqOrdersA: EquityBrokerOrder[] = [orderX];
    const quoteGateA = createDeferred<EquityQuoteSnapshot>();
    const cancelledA: string[] = [];
    const placeSpyA = vi.fn(async (params: { quantity?: number; refId: string }) =>
      makeBrokerOrder({
        brokerOrderId: 'eq-flat-a',
        refId: params.refId,
        side: 'sell',
        orderType: 'market',
        state: 'filled',
        quantity: params.quantity ?? 0,
        processedQuantity: params.quantity ?? 0,
        remainingQuantity: 0,
      }),
    );

    const engineA = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        getEquityOrders: vi.fn(async () => eqOrdersA),
        cancelEquityOrder: vi.fn(async (id: string) => {
          cancelledA.push(id);
          const orig = eqOrdersA.find((o) => o.brokerOrderId === id) ?? orderY;
          return { ...orig, state: 'cancelled', remainingQuantity: 0 };
        }),
        placeEquityOrder: placeSpyA,
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 10,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: () => quoteGateA.promise,
      getEquityPositions: () => [makeEquityPos({ quantity: 10, availableQty: 10 })],
      getEquityOrders: () => eqOrdersA,
      setEquityOrders: (o) => {
        eqOrdersA = o;
      },
      setEquityPositions: () => {},
    });

    const flatPromiseA = engineA.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    // While flatten awaits its quote, chase hop cancels X and lands Y (ACCEPTED_WORKING)
    eqOrdersA = [{ ...orderX, state: 'cancelled', remainingQuantity: 0 }, orderY];
    quoteGateA.resolve(freshQuote());
    const resA = await flatPromiseA;
    expect(cancelledA).toEqual(['eq-chase-y']);
    expect(resA.cancelledWorkingCount).toBe(1);
    expect(placeSpyA).toHaveBeenCalledTimes(1);
    engineA.close();

    // (b) HIGH-2: Active RUNNING REPLACE saga + REPLACING lock that clears within wait budget -> epoch bumped FIRST, then flatten succeeds
    const replaceSagaId = 'saga-rep-clear-1';
    ledger.insertSaga({
      id: replaceSagaId,
      sagaType: 'REPLACE',
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: 'eq:AAPL',
      state: 'RUNNING',
      context: {},
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    ledger.insertOrder({
      id: 'local-rep-clear-1',
      refId: '66666666-6666-4666-8666-666666666601',
      payloadHash: 'h-rep-1',
      brokerOrderId: 'eq-rep-1',
      parentOrderId: null,
      sagaId: replaceSagaId,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 3sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 3,
      filledQuantity: 0,
      limitPriceSubCents: 2_000_000,
      multiplier: 1,
      state: 'REPLACING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const placeSpyB = vi.fn(async (params: { quantity?: number; refId: string }) =>
      makeBrokerOrder({
        brokerOrderId: 'eq-flat-b',
        refId: params.refId,
        side: 'sell',
        orderType: 'market',
        state: 'filled',
        quantity: params.quantity ?? 0,
        processedQuantity: params.quantity ?? 0,
        remainingQuantity: 0,
      }),
    );
    const engineB = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        getEquityOrders: vi.fn(async () => []),
        cancelEquityOrder: vi.fn(),
        placeEquityOrder: placeSpyB,
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 50,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: freshQuote,
      fetchFreshEquityQuote: async () => freshQuote(),
      getEquityPositions: () => [makeEquityPos({ quantity: 10, availableQty: 10 })],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    const epochBeforeB = (
      engineB as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('AAPL');
    const flatPromiseB = engineB.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    // Yield microtasks so flatten completes pre-checks, bumps epoch, and enters bounded wait loop
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const epochDuringWaitB = (
      engineB as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('AAPL');
    expect(epochDuringWaitB).toBeGreaterThan(epochBeforeB);

    // Clear the REPLACE saga & REPLACING lock while flatten is waiting
    ledger.updateOrder('local-rep-clear-1', { state: 'CANCELLED', updatedAtMs: clock.now() });
    ledger.updateSaga(replaceSagaId, { state: 'ABORTED', updatedAtMs: clock.now() });
    await clock.advance(60);

    const resB = await flatPromiseB;
    expect(resB.order.state).toBe('FILLED');
    expect(placeSpyB).toHaveBeenCalledTimes(1);
    engineB.close();

    // (c) HIGH-2 stuck lock: REPLACE saga never clears -> throws CONTRACT_LOCKED AFTER epoch bump
    const stuckSagaId = 'saga-rep-stuck-2';
    ledger.insertSaga({
      id: stuckSagaId,
      sagaType: 'REPLACE',
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: 'eq:AAPL',
      state: 'RUNNING',
      context: {},
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const engineC = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        getEquityOrders: vi.fn(async () => []),
        cancelEquityOrder: vi.fn(),
        placeEquityOrder: vi.fn(),
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      sagaPollDelayMs: 50,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: freshQuote,
      fetchFreshEquityQuote: async () => freshQuote(),
      getEquityPositions: () => [makeEquityPos({ quantity: 10, availableQty: 10 })],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    const epochBeforeC = (
      engineC as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('AAPL');
    const flatPromiseC = engineC.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    flatPromiseC.catch(() => {});
    await clock.advance(500);
    await expect(flatPromiseC).rejects.toMatchObject({ code: 'CONTRACT_LOCKED', statusCode: 409 });
    const epochAfterC = (
      engineC as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('AAPL');
    expect(epochAfterC).toBeGreaterThan(epochBeforeC);
    ledger.updateSaga(stuckSagaId, { state: 'ABORTED', updatedAtMs: clock.now() });
    engineC.close();

    // (d) READ_ONLY still rejects with zero cancels and zero epoch bump
    const cancelReadOnlySpy = vi.fn();
    ledger.saveRiskPolicy({ ...ledger.getRiskPolicy(), mode: 'READ_ONLY' }, clock.now());
    const engineD = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        getEquityOrders: vi.fn(async () => [orderY]),
        cancelEquityOrder: cancelReadOnlySpy,
        placeEquityOrder: vi.fn(),
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: freshQuote,
      fetchFreshEquityQuote: async () => freshQuote(),
      getEquityPositions: () => [makeEquityPos({ quantity: 10, availableQty: 10 })],
      getEquityOrders: () => [orderY],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    const epochBeforeD = (
      engineD as unknown as { getSymbolCancelEpoch: (s: string) => number }
    ).getSymbolCancelEpoch('AAPL');
    await expect(
      engineD.flattenEquityPosition({
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        aggressionTicks: 1,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_MODE', statusCode: 422 });
    expect(cancelReadOnlySpy).not.toHaveBeenCalled();
    expect(
      (engineD as unknown as { getSymbolCancelEpoch: (s: string) => number }).getSymbolCancelEpoch('AAPL'),
    ).toBe(epochBeforeD);
    engineD.close();

    // (e) MEDIUM: recoverEquityOrderAfterFailedReplace ignores an unrelated open order with mismatched quantity
    ledger.saveRiskPolicy({ ...ledger.getRiskPolicy(), mode: 'LIVE' }, clock.now());
    ledger.insertOrder({
      id: 'local-qty-mismatch',
      refId: '66666666-6666-4666-8666-666666666609',
      payloadHash: 'h-qty-mm',
      brokerOrderId: 'eq-old-qty10',
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'NVDA',
      optionId: 'eq:NVDA',
      contractLabel: 'NVDA 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 0,
      limitPriceSubCents: 1_400_000,
      multiplier: 1,
      state: 'REPLACING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const unrelatedOpenOrder = makeBrokerOrder({
      brokerOrderId: 'eq-phone-qty25',
      symbol: 'NVDA',
      side: 'buy',
      state: 'confirmed',
      quantity: 25, // mismatched qty (expected 10)
      remainingQuantity: 25,
      createdAtMs: clock.now() + 1_000,
    });
    const engineE = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        getEquityOrderById: vi.fn(async () =>
          makeBrokerOrder({
            brokerOrderId: 'eq-old-qty10',
            symbol: 'NVDA',
            side: 'buy',
            state: 'cancelled',
            quantity: 10,
            processedQuantity: 0,
            remainingQuantity: 0,
          }),
        ),
        getEquityOrders: vi.fn(async () => [unrelatedOpenOrder]),
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: freshQuote,
      fetchFreshEquityQuote: async () => freshQuote(),
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    const recovered = await (
      engineE as unknown as {
        recoverEquityOrderAfterFailedReplace: (
          localOrderId: string,
          brokerOrderId: string,
          accountNumber: string,
          symbol: string,
          errMsg: string,
        ) => Promise<LocalOrderRecord | null>;
      }
    ).recoverEquityOrderAfterFailedReplace(
      'local-qty-mismatch',
      'eq-old-qty10',
      TEST_ACCOUNT.accountNumber,
      'NVDA',
      'timeout',
    );
    expect(recovered?.brokerOrderId).toBe('eq-old-qty10');
    expect(recovered?.state).toBe('CANCELLED');
    engineE.close();

    // (f) Round-4 HIGH: concurrent double-flatten -> second caller sees FLATTEN_IN_PROGRESS synchronously before bumpSymbolCancelEpoch and does NOT cancel the winner's exit order
    const quoteGate1 = createDeferred<EquityQuoteSnapshot>();
    const quoteGate2 = createDeferred<EquityQuoteSnapshot>();
    const placeGateF = createDeferred<EquityBrokerOrder>();
    let fetchCountF = 0;
    const cancelSpyF = vi.fn();
    const engineF = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        getEquityOrders: vi.fn(async () => []),
        cancelEquityOrder: cancelSpyF,
        placeEquityOrder: vi.fn(() => placeGateF.promise),
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: () => {
        fetchCountF += 1;
        return fetchCountF === 1 ? quoteGate1.promise : quoteGate2.promise;
      },
      getEquityPositions: () => [makeEquityPos({ quantity: 10, availableQty: 10 })],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });
    const flat1 = engineF.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    const flat2 = engineF.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      aggressionTicks: 1,
    });
    // Call 1 finishes quote first, starts FLATTEN saga and sends placeEquityOrder
    quoteGate1.resolve(freshQuote());
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    // Call 2 finishes quote while Call 1's placeEquityOrder is in flight -> must reject FLATTEN_IN_PROGRESS without bumping epoch
    quoteGate2.resolve(freshQuote());
    await expect(flat2).rejects.toMatchObject({ code: 'FLATTEN_IN_PROGRESS', statusCode: 409 });
    // Call 1's open sell order resolves -> must NOT be self-cancelled!
    placeGateF.resolve(
      makeBrokerOrder({
        brokerOrderId: 'eq-flat-winner',
        side: 'sell',
        orderType: 'limit',
        state: 'confirmed',
        quantity: 10,
        remainingQuantity: 10,
      }),
    );
    const resF = await flat1;
    expect(resF.order.state).toBe('ACCEPTED_WORKING');
    expect(cancelSpyF).not.toHaveBeenCalled();
    engineF.close();
    ledger.close();
  });
});

describe('EquityExecutionEngine Round-2 P1 fixes', () => {
  it('recalculates workingCloseQty and availableQty on EVERY order upsert including ACCEPTED_WORKING (deltaFill === 0) and cancel', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };
    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [
      makeEquityPos({
        symbol: 'AAPL',
        quantity: 100,
        availableQty: 100,
        workingCloseQty: 0,
        collateralHeldQty: 10,
      }),
    ];

    const placeEquityOrder = vi.fn(async (params: { refId: string }) =>
      makeBrokerOrder({
        brokerOrderId: 'eq-sell-working-1',
        refId: params.refId,
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 40,
        processedQuantity: 0,
        remainingQuantity: 40,
        limitPriceSubCents: 2_050_000,
        state: 'confirmed',
      }),
    );
    const cancelEquityOrder = vi.fn(async () =>
      makeBrokerOrder({
        brokerOrderId: 'eq-sell-working-1',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 40,
        processedQuantity: 0,
        remainingQuantity: 0,
        limitPriceSubCents: 2_050_000,
        state: 'cancelled',
      }),
    );

    const engine = new EquityExecutionEngine({
      mcpClient: {
        getTransportState: () => 'READY',
        getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
        placeEquityOrder,
        cancelEquityOrder,
        getEquityOrders: vi.fn(async () => eqOrders),
      } as unknown as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    // 1. Submit working sell limit of 40sh (deltaFill === 0, ACCEPTED_WORKING)
    const submitRes = await engine.submitEquityOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 40,
        limitPriceSubCents: 2_050_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: true,
        ackCollarOverride: true,
      },
    });
    expect(submitRes.order.state).toBe('ACCEPTED_WORKING');
    // Immediately reflected in cached EquityPosition even with deltaFill === 0!
    expect(eqPositions[0]!.workingCloseQty).toBe(40);
    expect(eqPositions[0]!.availableQty).toBe(50); // 100 - 40 working - 10 collateral

    // 2. Cancel working sell limit (deltaFill === 0, cancelled) -> workingCloseQty returns to 0 immediately
    await engine.cancelEquityOrder('eq-sell-working-1', TEST_ACCOUNT.accountNumber);
    expect(eqPositions[0]!.workingCloseQty).toBe(0);
    expect(eqPositions[0]!.availableQty).toBe(90); // 100 - 0 working - 10 collateral

    engine.close();
    ledger.close();
  });

  it('unlockSymbol supports optional reason and specificOrderId without unlocking unrelated orders', () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const engine = new EquityExecutionEngine({
      mcpClient: {} as OfficialRobinhoodMcpClient,
      ledger,
      clock,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    for (const id of ['eq-lock-1', 'eq-lock-2']) {
      ledger.insertOrder({
        id,
        refId: deriveDeterministicUuidV4(`test:${id}`),
        payloadHash: `hash-${id}`,
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: TEST_ACCOUNT.accountNumber,
        assetClass: 'equity',
        symbol: 'AAPL',
        optionId: 'eq:AAPL',
        contractLabel: 'AAPL 10sh',
        action: 'BTO',
        orderType: 'limit',
        side: 'buy',
        positionEffect: 'open',
        quantity: 10,
        filledQuantity: 0,
        limitPriceSubCents: 2_000_000,
        multiplier: 1,
        state: 'RECONCILING',
        rejectReason: '504 timeout',
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      });
    }

    ledger.insertSaga({
      id: 'eq-saga-active-1',
      sagaType: 'FLATTEN',
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: 'eq:AAPL',
      state: 'RUNNING',
      context: { symbol: 'AAPL' },
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    // Unlocking only eq-lock-1 while eq-lock-2 is still locking MUST NOT abort active sagas on the symbol!
    const unlocked1 = engine.unlockSymbol('aapl', TEST_ACCOUNT.accountNumber, 'Verified flat in RH', 'eq-lock-1');
    expect(unlocked1).toBe(1);
    expect(ledger.findOrderById('eq-lock-1')?.state).toBe('NOT_FOUND_EXPIRED');
    expect(ledger.findOrderById('eq-lock-1')?.rejectReason).toBe('Verified flat in RH');
    expect(ledger.findOrderById('eq-lock-2')?.state).toBe('RECONCILING');
    expect(ledger.listActiveSagasForOption('eq:AAPL', TEST_ACCOUNT.accountNumber)).toHaveLength(1);

    // Unlocking the last remaining locking order (eq-lock-2) DOES abort stuck sagas on that symbol!
    const unlocked2 = engine.unlockSymbol('aapl', TEST_ACCOUNT.accountNumber, 'Verified flat #2', 'eq-lock-2');
    expect(unlocked2).toBe(2); // 1 order + 1 saga
    expect(ledger.findOrderById('eq-lock-2')?.state).toBe('NOT_FOUND_EXPIRED');
    expect(ledger.listActiveSagasForOption('eq:AAPL', TEST_ACCOUNT.accountNumber)).toHaveLength(0);

    engine.close();
    ledger.close();
  });

  it('Round-3 P1 #1: blocks flattenEquityPosition and walkEquityOrder with 503 STARTUP_RECONCILING before any saga, disarm, or broker cancel', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const openSell = makeBrokerOrder({
      brokerOrderId: 'eq-r3-open-sell',
      side: 'sell',
      quantity: 10,
      remainingQuantity: 10,
      limitPriceSubCents: 2_050_000,
      state: 'confirmed',
      isReplaceable: true,
    });
    const eqPos = makeEquityPos({
      quantity: 10,
      availableQty: 0,
      workingCloseQty: 10,
    });

    const cancelSpy = vi.fn(async () => ({ ...openSell, state: 'cancelled', remainingQuantity: 0 }));
    const replaceSpy = vi.fn(async () => ({ ...openSell, limitPriceSubCents: 2_040_000 }));
    const placeSpy = vi.fn(async () => ({
      ...openSell,
      brokerOrderId: 'eq-r3-flat-fill',
      state: 'filled',
      processedQuantity: 10,
      remainingQuantity: 0,
    }));

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      cancelEquityOrder: cancelSpy,
      replaceEquityOrder: replaceSpy,
      placeEquityOrder: placeSpy,
      getEquityOrders: vi.fn(async () => [openSell]),
    } as unknown as OfficialRobinhoodMcpClient;

    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => [eqPos],
      getEquityOrders: () => [openSell],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    const onBeforeCancelOrders = vi.fn(() => 1);
    engine.beginStartupReconciling();

    await expect(
      engine.flattenEquityPosition(
        {
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'AAPL',
          aggressionTicks: 1,
        },
        { onBeforeCancelOrders },
      ),
    ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });

    await expect(
      engine.walkEquityOrder({
        brokerOrderId: openSell.brokerOrderId,
        newLimitPriceSubCents: 2_040_000,
        ackCollarOverride: true,
      }),
    ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });

    expect(onBeforeCancelOrders).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(placeSpy).not.toHaveBeenCalled();
    expect(ledger.listActiveSagasForOption('eq:AAPL', TEST_ACCOUNT.accountNumber)).toHaveLength(0);

    engine.endStartupReconciling();
    const walkRes = await engine.walkEquityOrder({
      brokerOrderId: openSell.brokerOrderId,
      newLimitPriceSubCents: 2_040_000,
      ackCollarOverride: true,
    });
    expect(walkRes.aborted).toBe(false);
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    engine.close();
    ledger.close();
  });

  it('Round-3 P1 #2: executes non-active account equity buy/sell/flatten using account-scoped getters/setters and onStateMutated(accountNumber)', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());

    const acctA: Account = { ...TEST_ACCOUNT, accountNumber: 'ACCT-A' };
    const acctB: Account = { ...TEST_ACCOUNT, accountNumber: 'ACCT-B' };
    const portfolios = new Map<string, PortfolioSummary>([
      ['ACCT-A', { ...TEST_PORTFOLIO, accountNumber: 'ACCT-A', buyingPowerCents: 10_000_000 }],
      ['ACCT-B', { ...TEST_PORTFOLIO, accountNumber: 'ACCT-B', buyingPowerCents: 1_000 }],
    ]);
    const positionsByAcct = new Map<string, EquityPosition[]>([
      ['ACCT-A', [makeEquityPos({ accountNumber: 'ACCT-A', symbol: 'NVDA', quantity: 25, availableQty: 25 })]],
      ['ACCT-B', [makeEquityPos({ accountNumber: 'ACCT-B', symbol: 'TSLA', quantity: 5, availableQty: 5 })]],
    ]);
    const ordersByAcct = new Map<string, EquityBrokerOrder[]>([
      ['ACCT-A', []],
      ['ACCT-B', [makeBrokerOrder({ accountNumber: 'ACCT-B', brokerOrderId: 'brk-b-keep', symbol: 'TSLA' })]],
    ]);

    const onStateMutatedSpy = vi.fn();
    let orderSeq = 0;
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
        hasReplaceEquityOrder: false,
        hasGetEquityOrders: true,
      }),
      getEquityOrders: vi.fn(async (acct: string) => ordersByAcct.get(acct) ?? []),
      placeEquityOrder: vi.fn(
        async (req: { accountNumber: string; refId: string; symbol: string; side: 'buy' | 'sell'; quantity?: number }) => {
          orderSeq += 1;
          const qty = req.quantity ?? 1;
          return makeBrokerOrder({
            brokerOrderId: `brk-multi-${orderSeq}`,
            refId: req.refId,
            accountNumber: req.accountNumber,
            symbol: req.symbol,
            side: req.side,
            quantity: qty,
            processedQuantity: qty,
            remainingQuantity: 0,
            state: 'filled',
          });
        },
      ),
    } as unknown as OfficialRobinhoodMcpClient;

    const quoteMap: Record<string, EquityQuoteSnapshot> = {
      NVDA: {
        symbol: 'NVDA',
        lastPriceSubCents: 1_200_000,
        bidSubCents: 1_199_500,
        askSubCents: 1_200_500,
        quoteAsOfMs: clock.now(),
      },
      MSFT: {
        symbol: 'MSFT',
        lastPriceSubCents: 4_000_000,
        bidSubCents: 3_999_500,
        askSubCents: 4_000_500,
        quoteAsOfMs: clock.now(),
      },
    };

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: (num) => (num === 'ACCT-A' ? acctA : num === 'ACCT-B' ? acctB : null),
      getPortfolio: (acct) => portfolios.get(acct ?? 'ACCT-B') ?? null,
      getEquityQuote: (sym) => quoteMap[sym] ?? null,
      fetchFreshEquityQuote: async (sym) => quoteMap[sym] ?? null,
      getEquityPositions: (acct) => positionsByAcct.get(acct ?? 'ACCT-B') ?? [],
      getEquityOrders: (acct) => ordersByAcct.get(acct ?? 'ACCT-B') ?? [],
      setEquityOrders: (next, acct) => {
        ordersByAcct.set(acct ?? 'ACCT-B', next);
      },
      setEquityPositions: (next, acct) => {
        positionsByAcct.set(acct ?? 'ACCT-B', next);
      },
      onStateMutated: onStateMutatedSpy,
    });

    // 1. Non-active ACCT-A buy entry succeeds using ACCT-A's $100k BP (not ACCT-B's $10 BP)
    const buyRes = await engine.submitEquityOrder({
      refId: '33333333-3333-4333-8333-333333333331',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'limit',
        quantity: 2,
        limitPriceSubCents: 4_000_500,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: true,
        ackCollarOverride: true,
      },
    });
    expect(buyRes.order.state).toBe('FILLED');
    expect(onStateMutatedSpy).toHaveBeenLastCalledWith('ACCT-A');

    // 2. Non-active ACCT-A sell exit succeeds using ACCT-A's NVDA position without touching ACCT-B's TSLA!
    const sellRes = await engine.submitEquityOrder({
      refId: '33333333-3333-4333-8333-333333333332',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'NVDA',
        side: 'sell',
        orderType: 'limit',
        quantity: 10,
        limitPriceSubCents: 1_199_500,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: true,
        ackCollarOverride: true,
      },
    });
    expect(sellRes.order.state).toBe('FILLED');
    expect(onStateMutatedSpy).toHaveBeenLastCalledWith('ACCT-A');
    expect(positionsByAcct.get('ACCT-A')?.find((p) => p.symbol === 'NVDA')?.quantity).toBe(15);
    // Active ACCT-B state was NEVER touched or wiped!
    expect(positionsByAcct.get('ACCT-B')).toHaveLength(1);
    expect(positionsByAcct.get('ACCT-B')?.[0]?.symbol).toBe('TSLA');
    expect(ordersByAcct.get('ACCT-B')).toHaveLength(1);
    expect(ordersByAcct.get('ACCT-B')?.[0]?.brokerOrderId).toBe('brk-b-keep');

    engine.close();
    ledger.close();
  });

  it('isolates equity daily opening notional cap from filled option BTO exposure', async () => {
    const rthMs = Date.UTC(2026, 11, 16, 15, 30, 0);
    const clock = new FakeClock(rthMs);
    const ledger = createLiveLedger(clock.now());
    ledger.saveRiskPolicy(
      {
        ...DEFAULT_RISK_POLICY,
        mode: 'LIVE',
        capSizingMode: 'FIXED',
        maxNotionalPerOrderCents: 1_000_000, // $10,000 per order
        maxDailyGrossNotionalCents: 1_000_000, // $10,000 daily equity cap
      },
      clock.now(),
    );

    // Seed a filled $100,000 option BTO order today in the same account
    ledger.insertOrder({
      id: 'opt-bto-100k',
      refId: '44444444-4444-4444-8444-444444444401',
      payloadHash: 'opt-hash-1',
      brokerOrderId: 'brk-opt-100k',
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'option',
      symbol: 'SPX',
      optionId: 'opt-spx-6000c',
      contractLabel: 'SPX 6000C',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 10,
      limitPriceSubCents: 1_000_000, // $100 * 10 * 100 = $100,000
      openingExposureCents: 10_000_000, // $100,000
      timeInForce: 'gfd',
      multiplier: 100,
      state: 'FILLED',
      rejectReason: null,
      createdAtMs: rthMs - 60_000,
      updatedAtMs: rthMs - 60_000,
    });

    const aaplQuote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000, // $200
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: rthMs,
    };

    let brokerSeq = 0;
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
      placeEquityOrder: vi.fn(async (params: { symbol: string; side: 'buy' | 'sell'; quantity: number; limitPriceSubCents?: number }) => {
        brokerSeq += 1;
        return {
          brokerOrderId: `brk-eq-cap-${brokerSeq}`,
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: params.symbol,
          side: params.side,
          orderType: 'limit' as const,
          quantity: params.quantity,
          processedQuantity: params.quantity,
          remainingQuantity: 0,
          limitPriceSubCents: params.limitPriceSubCents ?? 2_000_500,
          timeInForce: 'gfd' as const,
          marketHours: 'regular_hours' as const,
          state: 'filled',
          isReplaceable: false,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => ({ ...TEST_PORTFOLIO, buyingPowerCents: 5_000_000 }),
      getEquityQuote: () => aaplQuote,
      fetchFreshEquityQuote: async () => aaplQuote,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    // 1. $6,000 equity buy (30 shares @ $200) succeeds despite $100k option BTO today
    const okBuy = await engine.submitEquityOrder({
      refId: '44444444-4444-4444-8444-444444444402',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'limit',
        quantity: 30,
        limitPriceSubCents: 2_000_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: true,
        ackCollarOverride: false,
      },
    });
    expect(okBuy.order.state).toBe('FILLED');

    // 2. Another $6,000 equity buy brings equity daily total to $12,000 > $10,000 cap -> BLOCKED!
    await expect(
      engine.submitEquityOrder({
        refId: '44444444-4444-4444-8444-444444444403',
        intent: {
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'limit',
          quantity: 30,
          limitPriceSubCents: 2_000_000,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          skipBrokerReview: true,
          ackWideSpread: true,
          ackCollarOverride: false,
        },
      }),
    ).rejects.toMatchObject({
      evaluation: {
        allowed: false,
        checks: expect.arrayContaining([
          expect.objectContaining({ code: 'MAX_DAILY_OPEN_NOTIONAL_EXCEEDED', allowed: false }),
        ]),
      },
    });

    engine.close();
    ledger.close();
  });

  it('excludes the replayed order id from both lockingLocalOrders and localClosingOrders on idempotent equity sell replay', async () => {
    const rthMs = Date.UTC(2026, 11, 16, 15, 30, 0);
    const clock = new FakeClock(rthMs);
    const ledger = createLiveLedger(clock.now());
    const aaplQuote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: rthMs,
    };
    const pos = makeEquityPos({ symbol: 'AAPL', quantity: 50, availableQty: 50, workingCloseQty: 0 });
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceEquityOrder: true, hasGetEquityOrders: true }),
      placeEquityOrder: vi.fn(async () => ({
        brokerOrderId: 'brk-eq-sell-working-1',
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        side: 'sell' as const,
        orderType: 'limit' as const,
        quantity: 50,
        processedQuantity: 0,
        remainingQuantity: 50,
        limitPriceSubCents: 2_000_000,
        timeInForce: 'gfd' as const,
        marketHours: 'regular_hours' as const,
        state: 'confirmed',
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => aaplQuote,
      fetchFreshEquityQuote: async () => aaplQuote,
      getEquityPositions: () => [pos],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    const refId = '55555555-5555-4555-8555-555555555501';
    const req = {
      refId,
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        side: 'sell' as const,
        orderType: 'limit' as const,
        quantity: 50,
        limitPriceSubCents: 2_000_000,
        timeInForce: 'gfd' as const,
        marketHours: 'regular_hours' as const,
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
    };

    const first = await engine.submitEquityOrder(req);
    expect(first.idempotentReplay).toBe(false);
    expect(first.order.state).toBe('ACCEPTED_WORKING');

    // Replay the exact same refId while the local sell order is still non-terminal:
    // excluding existing.id prevents self-blocking via EXCEEDS_AVAILABLE_SHARES or CONTRACT_LOCKED.
    const replay = await engine.submitEquityOrder(req);
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.order.id).toBe(first.order.id);
    expect(replay.evaluation.allowed).toBe(true);
    expect(replay.evaluation.checks.some((c) => c.code === 'EXCEEDS_AVAILABLE_SHARES')).toBe(false);
    expect(replay.evaluation.checks.some((c) => c.code === 'CONTRACT_LOCKED')).toBe(false);

    engine.close();
    ledger.close();
  });

  it('SMART chase Path-B aborts inside BEGIN IMMEDIATE and places no replacement when mode flips to READ_ONLY during cancel', async () => {
    const clock = new FakeClock(Date.UTC(2026, 5, 10, 15, 0, 0)); // Wed 11:00 ET (RTH)
    const ledger = createLiveLedger(clock.now());
    const wideQuote: EquityQuoteSnapshot = {
      symbol: 'MSFT',
      lastPriceSubCents: 4_000_000,
      bidSubCents: 3_999_000,
      askSubCents: 4_002_000,
      quoteAsOfMs: clock.now(),
    };
    const initialBroker = makeBrokerOrder({
      brokerOrderId: 'eq-chase-ro-1',
      symbol: 'MSFT',
      side: 'buy',
      orderType: 'limit',
      quantity: 5,
      processedQuantity: 0,
      remainingQuantity: 5,
      limitPriceSubCents: 3_999_000,
      state: 'confirmed',
      isReplaceable: false,
    });
    let orders: EquityBrokerOrder[] = [];
    const cancelStarted = createDeferred<void>();

    const placeEquityOrder = vi.fn(async () => {
      orders = [initialBroker];
      return initialBroker;
    });
    const cancelEquityOrder = vi.fn(async (brokerOrderId: string) => {
      cancelStarted.resolve();
      // Flip cockpit to READ_ONLY mid-cancel RTT before cancel returns
      ledger.saveRiskPolicy({ ...ledger.getRiskPolicy(), mode: 'READ_ONLY' }, clock.now());
      const cancelledOrder = makeBrokerOrder({
        ...initialBroker,
        brokerOrderId,
        state: 'cancelled',
        remainingQuantity: 0,
      });
      orders = [cancelledOrder];
      return cancelledOrder;
    });

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasGetEquityOrders: true,
        hasCancelEquityOrder: true,
        hasReplaceEquityOrder: false,
      }),
      placeEquityOrder,
      cancelEquityOrder,
      getEquityOrders: vi.fn(async () => orders),
      getEquityOrderById: vi.fn(async () => orders[0] ?? null),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: false,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => ({ ...wideQuote, quoteAsOfMs: clock.now() }),
      fetchFreshEquityQuote: async () => ({ ...wideQuote, quoteAsOfMs: clock.now() }),
      getEquityPositions: () => [],
      getEquityOrders: () => orders,
      setEquityOrders: (o) => {
        orders = o;
      },
      setEquityPositions: () => {},
    });

    const res = await engine.submitEquityOrder({
      refId: '55555555-5555-4555-8555-555555555502',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'MSFT',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 5,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
        smartStepIntervalMs: 150,
        smartMaxSteps: 2,
      },
    });
    expect(placeEquityOrder).toHaveBeenCalledTimes(1);

    // Advance FakeClock to trigger step 1 dwell -> Path-B cancel
    await clock.advance(200);
    await cancelStarted.promise;
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }

    expect(cancelEquityOrder).toHaveBeenCalledTimes(1);
    expect(placeEquityOrder).toHaveBeenCalledTimes(1); // NO replacement order placed!
    expect(ledger.findOrderById(res.order.id)?.state).toBe('CANCELLED');
    expect(ledger.listActiveSagasForOption('eq:MSFT', TEST_ACCOUNT.accountNumber)).toHaveLength(0);

    engine.close();
    ledger.close();
  });

  it('P0-2: walkEquityOrder rejects stop_limit, stop, and market orders with ORDER_NOT_WALKABLE (422) before any cancel or replace call', async () => {
    const clock = new FakeClock(Date.UTC(2026, 5, 10, 15, 0, 0));
    const ledger = createLiveLedger(clock.now());
    const aaplQuote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };
    const nonLimitOrders: EquityBrokerOrder[] = [
      makeBrokerOrder({
        brokerOrderId: 'eq-stop-limit-1',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'stop_limit',
        quantity: 10,
        processedQuantity: 0,
        remainingQuantity: 10,
        stopPriceSubCents: 1_930_000,
        limitPriceSubCents: 1_925_000,
        state: 'confirmed',
        isReplaceable: false,
      }),
      makeBrokerOrder({
        brokerOrderId: 'eq-stop-1',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'stop',
        quantity: 10,
        processedQuantity: 0,
        remainingQuantity: 10,
        stopPriceSubCents: 1_930_000,
        limitPriceSubCents: null,
        state: 'confirmed',
        isReplaceable: false,
      }),
      makeBrokerOrder({
        brokerOrderId: 'eq-market-1',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        quantity: 10,
        processedQuantity: 0,
        remainingQuantity: 10,
        limitPriceSubCents: null,
        state: 'queued',
        isReplaceable: false,
      }),
    ];

    const cancelEquityOrder = vi.fn();
    const replaceEquityOrder = vi.fn();
    const placeEquityOrder = vi.fn();
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      cancelEquityOrder,
      replaceEquityOrder,
      placeEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => aaplQuote,
      fetchFreshEquityQuote: async () => aaplQuote,
      getEquityPositions: () => [makeEquityPos({ symbol: 'AAPL', quantity: 10, availableQty: 0, workingCloseQty: 10 })],
      getEquityOrders: () => nonLimitOrders,
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    for (const ord of nonLimitOrders) {
      await expect(
        engine.walkEquityOrder({
          brokerOrderId: ord.brokerOrderId,
          newLimitPriceSubCents: 1_925_500,
          ackWideSpread: false,
          ackCollarOverride: false,
        }),
      ).rejects.toMatchObject({
        code: 'ORDER_NOT_WALKABLE',
        statusCode: 422,
      });
    }

    expect(cancelEquityOrder).not.toHaveBeenCalled();
    expect(replaceEquityOrder).not.toHaveBeenCalled();
    expect(placeEquityOrder).not.toHaveBeenCalled();
    expect(ledger.listActiveSagasForOption('eq:AAPL', TEST_ACCOUNT.accountNumber)).toHaveLength(0);

    engine.close();
    ledger.close();
  });

  it('P1-S4: submitEquityOrder blocks concurrent submits with CONTRACT_LOCKED (409) while an equity REPLACE saga is active', async () => {
    const clock = new FakeClock(Date.UTC(2026, 5, 10, 15, 0, 0));
    const ledger = createLiveLedger(clock.now());
    const aaplQuote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };

    // Case A: externally placed resting limit sell (no local orders row) paused mid-walk on fetchFreshEquityQuote
    const extOrder = makeBrokerOrder({
      brokerOrderId: 'brk-ext-walk-1',
      symbol: 'AAPL',
      side: 'sell',
      orderType: 'limit',
      quantity: 10,
      processedQuantity: 0,
      remainingQuantity: 10,
      limitPriceSubCents: 2_010_000,
      state: 'confirmed',
      isReplaceable: true,
    });
    let orders: EquityBrokerOrder[] = [extOrder];
    const quoteGate = createDeferred<EquityQuoteSnapshot>();
    const quoteRequested = createDeferred<void>();

    const placeEquityOrder = vi.fn();
    const replaceEquityOrder = vi.fn(async (req: { brokerOrderId: string; limitPriceDecimal: string }) => ({
      ...extOrder,
      brokerOrderId: 'brk-ext-walk-2',
      limitPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
      updatedAtMs: clock.now(),
    }));

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasCancelEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      placeEquityOrder,
      replaceEquityOrder,
      getEquityOrders: vi.fn(async () => orders),
    } as unknown as OfficialRobinhoodMcpClient;

    let fetchCallCount = 0;
    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      // Return a stale quote initially so walkEquityOrder invokes fetchFreshEquityQuote and pauses
      // inside the active REPLACE saga before any order row transitions to REPLACING.
      getEquityQuote: () => ({ ...aaplQuote, quoteAsOfMs: clock.now() - 60_000 }),
      fetchFreshEquityQuote: async () => {
        fetchCallCount += 1;
        if (fetchCallCount === 1) {
          quoteRequested.resolve();
          return quoteGate.promise;
        }
        return aaplQuote;
      },
      getEquityPositions: () => [makeEquityPos({ symbol: 'AAPL', quantity: 20, availableQty: 10, workingCloseQty: 10 })],
      getEquityOrders: () => orders,
      setEquityOrders: (next) => {
        orders = next;
      },
      setEquityPositions: () => {},
    });

    const walkPromise = engine.walkEquityOrder({
      brokerOrderId: 'brk-ext-walk-1',
      newLimitPriceSubCents: 2_005_000,
      ackWideSpread: false,
      ackCollarOverride: false,
    });
    await quoteRequested.promise;

    // While walk's REPLACE saga is RUNNING, concurrent submitEquityOrder MUST reject with CONTRACT_LOCKED (409)
    await expect(
      engine.submitEquityOrder({
        refId: '66666666-6666-4666-8666-666666666601',
        intent: {
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'AAPL',
          side: 'sell',
          orderType: 'limit',
          quantity: 5,
          limitPriceSubCents: 2_000_000,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          skipBrokerReview: true,
          ackWideSpread: false,
          ackCollarOverride: false,
        },
      }),
    ).rejects.toMatchObject({
      code: 'CONTRACT_LOCKED',
      statusCode: 409,
    });
    expect(placeEquityOrder).not.toHaveBeenCalled();

    // Release walk and verify it completes cleanly
    quoteGate.resolve(aaplQuote);
    const walkRes = await walkPromise;
    expect(walkRes.aborted).toBe(false);
    expect(walkRes.order.brokerOrderId).toBe('brk-ext-walk-2');

    engine.close();
    ledger.close();
  });

  it('P1-S7: reconcileEquityOrder tuple fallback rejects contradicting broker refId and mismatched stopPriceSubCents', async () => {
    const clock = new FakeClock(Date.UTC(2026, 5, 10, 15, 0, 0));
    const ledger = createLiveLedger(clock.now());

    // 1. Contradicting non-null refId must NEVER match (nor be cancelled on CancelEpoch bump)
    const localLimitId = 'loc-reconcile-ref-mismatch';
    ledger.insertOrder({
      id: localLimitId,
      refId: '11111111-1111-4111-8111-111111111111',
      payloadHash: 'h-limit-1',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 10sh',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 10,
      filledQuantity: 0,
      limitPriceSubCents: 2_000_000,
      stopPriceSubCents: null,
      timeInForce: 'gfd',
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: 'Timeout',
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    // 2. Stop order with stopPrice=$185 must NOT match unbound broker stop order with refId=null and stopPrice=$195
    const localStopId = 'loc-reconcile-stop-mismatch';
    ledger.insertOrder({
      id: localStopId,
      refId: '11111111-1111-4111-8111-111111111112',
      payloadHash: 'h-stop-1',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'MSFT',
      optionId: 'eq:MSFT',
      contractLabel: 'MSFT 10sh',
      action: 'STC',
      orderType: 'stop',
      side: 'sell',
      positionEffect: 'close',
      quantity: 10,
      filledQuantity: 0,
      limitPriceSubCents: 0,
      stopPriceSubCents: 1_850_000,
      timeInForce: 'gfd',
      multiplier: 1,
      state: 'RECONCILING',
      rejectReason: 'Timeout',
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const mobileLimitOrder = makeBrokerOrder({
      brokerOrderId: 'brk-mobile-aapl-1',
      refId: '22222222-2222-4222-8222-222222222222', // contradicts local refId!
      symbol: 'AAPL',
      side: 'buy',
      orderType: 'limit',
      quantity: 10,
      processedQuantity: 0,
      remainingQuantity: 10,
      limitPriceSubCents: 2_000_000,
      state: 'confirmed',
      createdAtMs: clock.now() - 5_000,
      updatedAtMs: clock.now() - 5_000,
    });
    const wrongStopOrder = makeBrokerOrder({
      brokerOrderId: 'brk-msft-stop-195',
      refId: undefined,
      symbol: 'MSFT',
      side: 'sell',
      orderType: 'stop',
      quantity: 10,
      processedQuantity: 0,
      remainingQuantity: 10,
      limitPriceSubCents: null,
      stopPriceSubCents: 1_950_000, // $195 != $185!
      state: 'confirmed',
      createdAtMs: clock.now() - 5_000,
      updatedAtMs: clock.now() - 5_000,
    });

    const cancelEquityOrder = vi.fn();
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasGetEquityOrders: true, hasCancelEquityOrder: true }),
      getServerClockOffsetMs: () => 0,
      getEquityOrders: vi.fn(async (_acct: string, _lane: unknown, opts?: { symbol?: string }) => {
        if (opts?.symbol === 'AAPL') return [mobileLimitOrder];
        if (opts?.symbol === 'MSFT') return [wrongStopOrder];
        return [mobileLimitOrder, wrongStopOrder];
      }),
      cancelEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => null,
      fetchFreshEquityQuote: async () => null,
      getEquityPositions: () => [],
      getEquityOrders: () => [],
      setEquityOrders: () => {},
      setEquityPositions: () => {},
    });

    // Advance 5s (still within 15s grace window) and bump cancel epoch
    await clock.advance(5_000);
    engine.bumpSymbolCancelEpoch('AAPL');

    const resLimit = await engine.reconcileEquityOrder(localLimitId, { maxAttempts: 1 });
    expect(resLimit?.state).toBe('RECONCILING');
    expect(resLimit?.brokerOrderId).toBeNull();
    expect(cancelEquityOrder).not.toHaveBeenCalled();

    const resStop = await engine.reconcileEquityOrder(localStopId, { maxAttempts: 1 });
    expect(resStop?.state).toBe('RECONCILING');
    expect(resStop?.brokerOrderId).toBeNull();

    engine.close();
    ledger.close();
  });

  it('evicts replaced brokerOrderId atomically inside upsertBrokerOrderAndPositionCache during native replace so workingCloseQty and availableQty stay accurate', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const ledger = createLiveLedger(clock.now());
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_000,
      bidSubCents: 1_999_500,
      askSubCents: 2_000_500,
      quoteAsOfMs: clock.now(),
    };

    // Hold 100 shares with a 60-share open sell limit order (workingCloseQty=60, availableQty=40)
    let eqPositions: EquityPosition[] = [
      makeEquityPos({
        symbol: 'AAPL',
        quantity: 100,
        workingCloseQty: 60,
        availableQty: 40,
      }),
    ];
    const origSell = makeBrokerOrder({
      brokerOrderId: 'eq-sell-old-1',
      symbol: 'AAPL',
      side: 'sell',
      orderType: 'limit',
      isReplaceable: true,
      quantity: 60,
      processedQuantity: 0,
      remainingQuantity: 60,
      state: 'confirmed',
      limitPriceSubCents: 2_010_000,
    });
    let eqOrders: EquityBrokerOrder[] = [origSell];

    ledger.insertOrder({
      id: 'local-sell-walk-1',
      refId: origSell.refId!,
      payloadHash: 'h-sell-walk-1',
      brokerOrderId: 'eq-sell-old-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: TEST_ACCOUNT.accountNumber,
      assetClass: 'equity',
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL 60sh',
      action: 'STC',
      orderType: 'limit',
      side: 'sell',
      positionEffect: 'close',
      quantity: 60,
      filledQuantity: 0,
      limitPriceSubCents: 2_010_000,
      multiplier: 1,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    // Native replace returns a NEW brokerOrderId ('eq-sell-new-2')
    const replaceEquityOrder = vi.fn(async (): Promise<EquityBrokerOrder> =>
      makeBrokerOrder({
        brokerOrderId: 'eq-sell-new-2',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        isReplaceable: true,
        quantity: 60,
        processedQuantity: 0,
        remainingQuantity: 60,
        state: 'confirmed',
        limitPriceSubCents: 2_005_000,
      }),
    );

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      replaceEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => quote,
      fetchFreshEquityQuote: async () => quote,
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    await engine.walkEquityOrder(
      {
        brokerOrderId: 'eq-sell-old-1',
        newLimitPriceSubCents: 2_005_000,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      TEST_ACCOUNT.accountNumber,
    );

    // Ghost order 'eq-sell-old-1' must be evicted; only 'eq-sell-new-2' remains
    expect(eqOrders.map((o) => o.brokerOrderId)).toEqual(['eq-sell-new-2']);
    // workingCloseQty must stay 60 (not 120!) and availableQty must stay 40 (not 0!)
    expect(eqPositions[0]?.workingCloseQty).toBe(60);
    expect(eqPositions[0]?.availableQty).toBe(40);

    engine.close();
    ledger.close();
  });
});
