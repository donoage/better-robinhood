import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RISK_POLICY,
  GUARD_CHECK_CODES,
  PENNY_MIN_TICKS,
  STANDARD_MIN_TICKS,
  type Account,
  type BrokerOrder,
  type OptionContractQuote,
  type OptionPosition,
  type PortfolioSummary,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import { AbortError, FakeClock, type Clock } from '../clock.js';
import { SqliteLedger, sanitizeAuditPayload, sanitizeSensitiveText } from '../ledger/sqliteLedger.js';
import { McpToolError, type OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import { RateGovernor, RequestLane } from '../mcp/rateGovernor.js';
import {
  ExecutionEngine,
  ExecutionError,
  GuardRejectedError,
  OrderFSM,
  buildSmartChaseLadder,
  computeAdaptiveSmartDwellMs,
  computeIntentPayloadHash,
  computeLiveSmartChaseTarget,
  computeQuoteSpreadTicks,
  isCancelAlreadyTerminalError,
  type BrokerStateProvider,
  type ToastPayload,
} from './executionEngine.js';
import { reconcileOptionPositionsWorkingClose } from './guardrails.js';
import { countSpreadTicks } from './smartChasePricing.js';

// Tuesday, 2026-06-16 11:00:00 AM ET (regular US options market open)
const OPEN_MARKET_NOW_MS = Date.UTC(2026, 5, 16, 15, 0, 0);
// Sunday, 2026-06-14 11:00:00 AM ET (market closed)
const CLOSED_MARKET_NOW_MS = Date.UTC(2026, 5, 14, 15, 0, 0);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeQuote(overrides: Partial<OptionContractQuote> = {}): OptionContractQuote {
  return {
    optionId: 'opt-spy-550c',
    chainId: 'chain-spy',
    symbol: 'SPY',
    expirationDate: '2026-06-26',
    strikeSubCents: 5_500_000,
    optionType: 'call',
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 20_000, // $2.00
    askSubCents: 22_000, // $2.20
    markSubCents: 21_000,
    lastTradeSubCents: 21_000,
    priorCloseSubCents: 20_000,
    quoteAsOfMs: OPEN_MARKET_NOW_MS,
    ...overrides,
  };
}

function makePosition(overrides: Partial<OptionPosition> = {}): OptionPosition {
  return {
    optionId: 'opt-spy-550c',
    chainId: 'chain-spy',
    accountNumber: 'ACCT-A',
    symbol: 'SPY',
    strikeSubCents: 5_500_000,
    expirationDate: '2026-06-26',
    optionType: 'call',
    positionType: 'long',
    quantity: 3,
    availableQty: 3,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    averageCostPerShareSubCents: 20_000,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 20_000,
    askSubCents: 22_000,
    markSubCents: 21_000,
    lastTradeSubCents: 21_000,
    priorCloseSubCents: 20_000,
    unrealizedPnlCents: 3_000,
    unrealizedPnlPct: 5,
    marketValueCents: 63_000,
    quoteAsOfMs: OPEN_MARKET_NOW_MS,
    dte: 10,
    tradable: true,
    ...overrides,
  };
}

function makeIntent(overrides: Partial<SingleLegOrderIntent> = {}): SingleLegOrderIntent {
  return {
    accountNumber: 'ACCT-A',
    optionId: 'opt-spy-550c',
    symbol: 'SPY',
    strikeSubCents: 5_500_000,
    expirationDate: '2026-06-26',
    optionType: 'call',
    action: 'BTO',
    orderType: 'limit',
    quantity: 1,
    limitPriceSubCents: 21_000,
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    skipBrokerReview: true,
    ack0dte: false,
    ackWideSpread: true,
    ackCollarOverride: false,
    ...overrides,
  };
}

describe('ExecutionEngine & SqliteLedger Pass-1 Hardening + Best-Price SMART Chase', () => {
  it('excludes limitPriceSubCents from payload hash for smart_chase/market while preserving it for limit', () => {
    const limitA = computeIntentPayloadHash(makeIntent({ orderType: 'limit', limitPriceSubCents: 21_000 }));
    const limitB = computeIntentPayloadHash(makeIntent({ orderType: 'limit', limitPriceSubCents: 21_100 }));
    expect(limitA).not.toBe(limitB);

    const smartA = computeIntentPayloadHash(makeIntent({ orderType: 'smart_chase', limitPriceSubCents: 21_000 }));
    const smartB = computeIntentPayloadHash(makeIntent({ orderType: 'smart_chase', limitPriceSubCents: 21_500 }));
    expect(smartA).toBe(smartB);

    const mktA = computeIntentPayloadHash(makeIntent({ orderType: 'market', limitPriceSubCents: 21_000 }));
    const mktB = computeIntentPayloadHash(makeIntent({ orderType: 'market', limitPriceSubCents: 0 }));
    expect(mktA).toBe(mktB);
  });

  it('builds spread-aware SMART chase ladders: direct [touch] on 1-tick, [passiveMid, touch] on 2-3 ticks, <=3 levels on wide spreads', () => {
    // 1-tick tight spread ($2.00 / $2.01) -> direct touch (fast 1-RTT fill, no passive queue wait)
    expect(buildSmartChaseLadder('buy', 20_000, 20_100, PENNY_MIN_TICKS, 3)).toEqual([20_100]);
    expect(buildSmartChaseLadder('sell', 20_000, 20_100, PENNY_MIN_TICKS, 3)).toEqual([20_000]);

    // 3-tick odd spread ($2.00 / $2.03) -> [passiveMid, touch]
    expect(buildSmartChaseLadder('buy', 20_000, 20_300, PENNY_MIN_TICKS, 3)).toEqual([20_100, 20_300]);
    expect(buildSmartChaseLadder('sell', 20_000, 20_300, PENNY_MIN_TICKS, 3)).toEqual([20_200, 20_000]);

    // Wide 20-tick spread ($2.00 / $2.20), even with maxSteps=5 -> capped at 3 levels [passiveMid, intermediate, touch]
    expect(buildSmartChaseLadder('buy', 20_000, 22_000, PENNY_MIN_TICKS, 5)).toEqual([21_000, 21_500, 22_000]);
    expect(buildSmartChaseLadder('sell', 20_000, 22_000, PENNY_MIN_TICKS, 5)).toEqual([21_000, 20_500, 20_000]);
  });

  it('computes dynamic live-NBBO SMART chase targets with asymmetric open vs close slippage collars', () => {
    // Entry BUY (open): initialTouch $2.00 -> 3% collar = $0.06 -> cap $2.06 even if Ask spikes to $2.50
    expect(
      computeLiveSmartChaseTarget({
        side: 'buy',
        positionEffect: 'open',
        liveBidSubCents: 24_000,
        liveAskSubCents: 25_000,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_000,
        stepIndex: 1,
        totalSteps: 2,
      }),
    ).toBe(20_600);

    // Exit SELL (close): initialTouch $2.00 -> 15% collar = $0.30 -> floor $1.70 lets fast-falling exit chase to $1.75
    expect(
      computeLiveSmartChaseTarget({
        side: 'sell',
        positionEffect: 'close',
        liveBidSubCents: 17_500,
        liveAskSubCents: 18_500,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_000,
        stepIndex: 1,
        totalSteps: 2,
      }),
    ).toBe(17_500);

    // Exit SELL stub quote protection: Bid crashes to $0.01 -> floored at 15% collar ($1.70)
    expect(
      computeLiveSmartChaseTarget({
        side: 'sell',
        positionEffect: 'close',
        liveBidSubCents: 100,
        liveAskSubCents: 500,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_000,
        stepIndex: 1,
        totalSteps: 2,
      }),
    ).toBe(17_000);
  });

  it('SMART chase walk never cancel-replaces backwards when NBBO moves favorably and emits honest telemetry', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quoteRef = { current: makeQuote({ bidSubCents: 20_000, askSubCents: 22_000, quoteAsOfMs: clock.now() }) };
    const brokerOrdersByAcct = new Map<string, BrokerOrder[]>();
    const positionsByAcct = new Map<string, OptionPosition[]>();
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    const placedPrices: string[] = [];
    const cancelCalls: string[] = [];
    let currentOrder: BrokerOrder = {
      brokerOrderId: 'brk-smart-1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 21_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quoteRef.current.optionId, quoteRef.current]])),
      placeOptionOrder: vi.fn(async (req: { limitPriceDecimal?: string; refId: string }) => {
        placedPrices.push(req.limitPriceDecimal ?? 'MKT');
        currentOrder = { ...currentOrder, refId: req.refId };
        return currentOrder;
      }),
      getOptionOrders: vi.fn(async () => [currentOrder]),
      getOptionPositions: vi.fn(async () => positionsByAcct.get('ACCT-A') ?? []),
      cancelOptionOrder: vi.fn(async (id: string) => {
        cancelCalls.push(id);
        return { cancelled: true as const, brokerOrderId: id };
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const toasts: ToastPayload[] = [];
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: (acct) => positionsByAcct.get(acct ?? 'ACCT-A') ?? [],
      getBrokerOrders: (acct) => brokerOrdersByAcct.get(acct ?? 'ACCT-A') ?? [],
      getQuote: () => quoteRef.current,
      upsertQuote: (q) => {
        quoteRef.current = q;
      },
      updateBrokerOrders: (orders, acct) => {
        brokerOrdersByAcct.set(acct ?? 'ACCT-A', orders);
      },
      updateOptionPositions: (positions, acct) => {
        positionsByAcct.set(acct ?? 'ACCT-A', positions);
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onToast: (t) => toasts.push(t),
    });

    await engine.submitOrder({
      refId: '11111111-1111-4111-8111-111111111111',
      intent: makeIntent({
        orderType: 'smart_chase',
        quantity: 2,
        smartMaxSteps: 3,
        smartStepIntervalMs: 300,
      }),
    });

    // Initial passive mid = $2.10, toast honestly says "Resting ... inside Touch" (NOT "Saved")
    expect(placedPrices).toEqual(['2.10']);
    expect(toasts.some((t) => /Resting \$0\.10 inside Touch/.test(t.detail ?? ''))).toBe(true);
    expect(toasts.some((t) => /Saved/.test(t.detail ?? ''))).toBe(false);

    // Live NBBO drops favorably to $1.95 / $2.05 while resting at $2.10:
    // Must HOLD resting order (no backwards cancel-replace!)
    quoteRef.current = makeQuote({ bidSubCents: 19_500, askSubCents: 20_500, quoteAsOfMs: clock.now() + 300 });
    await clock.advance(300);
    expect(cancelCalls).toHaveLength(0);

    // Order fills at $2.05 (Reg NMS price improvement) -> emits honest "Saved $15.00/ct ($30.00 total) vs Touch"
    currentOrder = {
      ...currentOrder,
      state: 'filled',
      processedQuantity: 2,
      remainingQuantity: 0,
      limitPriceSubCents: 20_500,
    };
    await clock.advance(300);
    expect(cancelCalls).toHaveLength(0);
    expect(toasts.some((t) => /Saved \$15\.00\/ct \(\$30\.00 total\) vs Touch/.test(t.detail ?? ''))).toBe(true);

    ledger.close();
  });

  it('flattenPosition pre-validates read-only account, closed market, expired contract, and frozen quote BEFORE cancelling resting orders', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const restingCloseOrder: BrokerOrder = {
      brokerOrderId: 'brk-protective-1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 3,
      processedQuantity: 0,
      remainingQuantity: 3,
      limitPriceSubCents: 25_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    let acctAllowed = false;
    let currentPos = makePosition();
    let currentQuote: OptionContractQuote | null = makeQuote({ quoteAsOfMs: clock.now() });

    const cancelOptionOrder = vi.fn(async () => ({ cancelled: true as const, brokerOrderId: 'brk-protective-1' }));
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionPositions: vi.fn(async () => [currentPos]),
      getOptionOrders: vi.fn(async () => [restingCloseOrder]),
      getOptionQuotes: vi.fn(async () =>
        currentQuote ? new Map([[currentQuote.optionId, currentQuote]]) : new Map(),
      ),
      cancelOptionOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: acctAllowed,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => [currentPos],
      getBrokerOrders: () => [restingCloseOrder],
      getQuote: () => currentQuote,
      upsertQuote: (q) => {
        currentQuote = q;
      },
      updateBrokerOrders: vi.fn(),
      updateOptionPositions: vi.fn(),
    };

    const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });

    // 1. Read-only account -> rejects before cancel
    await expect(
      engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-spy-550c', aggressionTicks: 0 }),
    ).rejects.toThrow(/read-only/i);
    expect(cancelOptionOrder).not.toHaveBeenCalled();

    // 2. Market closed -> rejects before cancel
    acctAllowed = true;
    clock.setNow(CLOSED_MARKET_NOW_MS);
    await expect(
      engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-spy-550c', aggressionTicks: 0 }),
    ).rejects.toThrow(/market is closed/i);
    expect(cancelOptionOrder).not.toHaveBeenCalled();

    // 3. Expired contract -> rejects before cancel
    clock.setNow(OPEN_MARKET_NOW_MS);
    currentPos = makePosition({ expirationDate: '2026-06-01' });
    await expect(
      engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-spy-550c', aggressionTicks: 0 }),
    ).rejects.toThrow(/expired contract/i);
    expect(cancelOptionOrder).not.toHaveBeenCalled();

    // 4. Frozen quote -> rejects before cancel
    currentPos = makePosition({ expirationDate: '2026-06-26' });
    currentQuote = makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 30_000 });
    await expect(
      engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-spy-550c', aggressionTicks: 0 }),
    ).rejects.toThrow(/frozen quote/i);
    expect(cancelOptionOrder).not.toHaveBeenCalled();

    ledger.close();
  });

  it('scopes SqliteLedger locks/sagas/recentOrders & forceUnlockContract per account, enforces 0600 file perms, and normalizes cancelAllOrders', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rh-ledger-test-'));
    tempDirs.push(dir);
    const dbPath = join(dir, 'cockpit.sqlite');
    const ledger = new SqliteLedger(dbPath);
    try {
      const dbStat = statSync(dbPath);
      expect(dbStat.size).toBeGreaterThan(0);
      if (process.platform !== 'win32') {
        expect(dbStat.mode & 0o777).toBe(0o600);
      }

      const now = OPEN_MARKET_NOW_MS;
      ledger.insertOrder({
        id: 'ord-a',
        refId: '22222222-2222-4222-8222-222222222222',
        payloadHash: 'h1',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'ACCT-A',
        optionId: 'opt-shared',
        contractLabel: 'SPY $550C',
        action: 'BTO',
        side: 'buy',
        positionEffect: 'open',
        quantity: 1,
        filledQuantity: 0,
        limitPriceSubCents: 20_000,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: now,
        updatedAtMs: now,
      });
      ledger.insertSaga({
        id: 'saga-a',
        sagaType: 'REPLACE',
        accountNumber: 'ACCT-A',
        optionId: 'opt-shared',
        state: 'RUNNING',
        context: {},
        createdAtMs: now,
        updatedAtMs: now,
      });

      // Account A is locked; Account B on the exact same optionId is NOT blocked!
      expect(ledger.findLockingOrdersByOptionId('opt-shared', undefined, 'ACCT-A')).toHaveLength(1);
      expect(ledger.findLockingOrdersByOptionId('opt-shared', undefined, 'ACCT-B')).toHaveLength(0);
      expect(ledger.hasRunningSaga('opt-shared', undefined, 'ACCT-A')).toBe(true);
      expect(ledger.hasRunningSaga('opt-shared', undefined, 'ACCT-B')).toBe(false);
      expect(ledger.listRecentOrders(10, 'ACCT-A')).toHaveLength(1);
      expect(ledger.listRecentOrders(10, 'ACCT-B')).toHaveLength(0);

      // Account-scoped forceUnlockContract on ACCT-B leaves ACCT-A untouched
      const getOrdersSpy = vi.fn(async () => []);
      const mcpClient = {
        getTransportState: () => 'READY' as const,
        getOptionOrders: getOrdersSpy,
      } as unknown as OfficialRobinhoodMcpClient;
      const stateProvider: BrokerStateProvider = {
        getAccounts: () => [],
        getActiveAccountNumber: () => 'ACCT-A',
        getPortfolio: () => null,
        getOptionPositions: () => [],
        getBrokerOrders: () => [],
        getQuote: () => null,
        upsertQuote: () => {},
        updateBrokerOrders: vi.fn(),
        updateOptionPositions: vi.fn(),
      };
      const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider });

      expect(engine.forceUnlockContract('opt-shared', 'wrong acct', undefined, 'ACCT-B')).toHaveLength(0);
      expect(ledger.hasRunningSaga('opt-shared', undefined, 'ACCT-A')).toBe(true);

      expect(engine.forceUnlockContract('opt-shared', 'verified', undefined, 'ACCT-A')).toHaveLength(1);
      expect(ledger.hasRunningSaga('opt-shared', undefined, 'ACCT-A')).toBe(false);

      // cancelAllOrders("   ") normalizes whitespace to active account ACCT-A and bounds open-order scan
      await engine.cancelAllOrders('   ');
      expect(getOrdersSpy).toHaveBeenCalledWith('ACCT-A', expect.anything(), {
        stateGroup: 'open',
        maxPages: 3,
      });
    } finally {
      ledger.close();
    }
  });

  it('Pass-2: maps voided/pending_cancelled in OrderFSM and protects cheap close-sells from $0.01 stub quotes', () => {
    const baseOrder: BrokerOrder = {
      brokerOrderId: 'brk-fsm',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'voided',
      isReplaceable: false,
      createdAtMs: OPEN_MARKET_NOW_MS,
      updatedAtMs: OPEN_MARKET_NOW_MS,
    };
    expect(OrderFSM.mapBrokerOrderState({ ...baseOrder, state: 'voided' })).toBe('CANCELLED');
    expect(OrderFSM.mapBrokerOrderState({ ...baseOrder, state: 'pending_cancelled' })).toBe('CANCEL_REQUESTED');
    expect(OrderFSM.mapBrokerOrderState({ ...baseOrder, state: 'pending_canceled' })).toBe('CANCEL_REQUESTED');

    // Cheap $0.05 penny contract close-sell must NOT dump at $0.01 stub quote (floored at $0.03)
    expect(
      computeLiveSmartChaseTarget({
        side: 'sell',
        positionEffect: 'close',
        liveBidSubCents: 100,
        liveAskSubCents: 500,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 500,
        stepIndex: 1,
        totalSteps: 2,
      }),
    ).toBe(300);

    // Cheap $0.25 nickel contract close-sell must NOT dump at $0.05 stub quote (floored at $0.15)
    expect(
      computeLiveSmartChaseTarget({
        side: 'sell',
        positionEffect: 'close',
        liveBidSubCents: 500,
        liveAskSubCents: 2_500,
        minTicks: STANDARD_MIN_TICKS,
        initialTouchSubCents: 2_500,
        stepIndex: 1,
        totalSteps: 2,
      }),
    ).toBe(1_500);
  });

  it('Pass-2 + Opus #3/#4/#5/#6/#12: kill-switch in-flight cancel, flatten preempts REPLACE & rejects cleanly, Path B convergence + getOptionOrderById, SMART fallback pre-guard, retryStuckReconcilingOrders', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true }, clock.now());

    let quote = makeQuote({ bidSubCents: 20_000, askSubCents: 22_000, quoteAsOfMs: clock.now() });
    let positions: OptionPosition[] = [makePosition({ quantity: 4, availableQty: 4, workingCloseQty: 0 })];
    let brokerOrders: BrokerOrder[] = [];
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };
    const toasts: ToastPayload[] = [];
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: (q) => {
        quote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (pos) => {
        positions = pos;
      },
    };

    // --- Opus #3: Kill-Switch (cancelAllOrders) during in-flight placeOptionOrder ---
    let resolveInFlightPlace!: (order: BrokerOrder) => void;
    const cancelOptionOrderSpy = vi.fn(async (id: string) => ({ cancelled: true as const, brokerOrderId: id }));
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionPositionsSpy = vi.fn(async () => positions);
    const placeOptionOrderSpy = vi.fn(async (): Promise<BrokerOrder> => {
      throw new Error('Unexpected default placeOptionOrder call');
    });
    placeOptionOrderSpy.mockImplementationOnce(
      () =>
        new Promise<BrokerOrder>((resolve) => {
          resolveInFlightPlace = resolve;
        }),
    );
    const getOptionOrderByIdSpy = vi.fn(async (): Promise<BrokerOrder | null> => null);
    const replaceOptionOrderSpy = vi.fn(async (): Promise<BrokerOrder> => {
      throw new Error('Unexpected replaceOptionOrder call');
    });

    let hasNativeReplace = false;
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: hasNativeReplace, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, quote]])),
      placeOptionOrder: placeOptionOrderSpy,
      replaceOptionOrder: replaceOptionOrderSpy,
      getOptionOrders: getOptionOrdersSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      getOptionPositions: getOptionPositionsSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      sagaPollDelayMs: 50,
      onToast: (t) => toasts.push(t),
    });

    const submitPromise = engine.submitOrder({
      refId: '33333333-3333-4333-8333-333333333333',
      intent: makeIntent({ orderType: 'smart_chase', smartMaxSteps: 3, smartStepIntervalMs: 200 }),
    });
    await clock.advance(0);

    // User hits CANCEL ALL while placeOptionOrder is in flight!
    await engine.cancelAllOrders('ACCT-A');

    // Broker ACKs the in-flight order as confirmed -> must immediately cancel it & NOT start SMART chase!
    resolveInFlightPlace({
      brokerOrderId: 'brk-inflight-1',
      refId: '33333333-3333-4333-8333-333333333333',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 21_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const inflightRes = await submitPromise;
    expect(cancelOptionOrderSpy).toHaveBeenCalledWith('brk-inflight-1', 'ACCT-A');
    expect(inflightRes.order.state).toBe('CANCEL_REQUESTED');

    // Mark it cancelled so contract lock clears for next checks
    ledger.updateOrder(inflightRes.order.id, { state: 'CANCELLED', updatedAtMs: clock.now() });

    // --- Pass-2 Path B: getOptionOrderById fallback + closing position convergence loop ---
    const restingClose: BrokerOrder = {
      brokerOrderId: 'brk-close-old',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 4,
      processedQuantity: 0,
      remainingQuantity: 4,
      limitPriceSubCents: 21_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    brokerOrders = [restingClose];
    positions = [makePosition({ quantity: 4, availableQty: 0, workingCloseQty: 4 })];

    // After cancel, pollCancelledOrderTerminal uses getOptionOrderById directly (skipping full getOptionOrders!)
    getOptionOrdersSpy.mockClear();
    getOptionOrderByIdSpy.mockResolvedValueOnce({ ...restingClose, state: 'cancelled', remainingQuantity: 0 });
    // Broker positions initially lag (availableQty=0), then converge on 2nd poll (availableQty=4)!
    getOptionPositionsSpy
      .mockResolvedValueOnce([makePosition({ quantity: 4, availableQty: 0, workingCloseQty: 4 })])
      .mockResolvedValueOnce([makePosition({ quantity: 4, availableQty: 4, workingCloseQty: 0 })]);
    placeOptionOrderSpy.mockResolvedValueOnce({
      ...restingClose,
      brokerOrderId: 'brk-close-new',
      limitPriceSubCents: 20_500,
      state: 'confirmed',
    });

    const walkPromise = engine.walkOrder({
      brokerOrderId: 'brk-close-old',
      newLimitPriceSubCents: 20_500,
      ackCollarOverride: false,
    });
    await clock.advance(50);
    const walkResult = await walkPromise;
    expect(walkResult.aborted).toBe(false);
    expect(walkResult.order?.brokerOrderId).toBe('brk-close-new');
    expect(getOptionOrderByIdSpy).toHaveBeenCalledWith('brk-close-old', 'ACCT-A');
    expect(getOptionOrdersSpy).not.toHaveBeenCalled();

    // --- Pass-2 Path A: native replace preserves filledQuantity & synchronously upserts brokerOrders ---
    hasNativeReplace = true;
    ledger.updateOrder(walkResult.order!.id, {
      filledQuantity: 2,
      state: 'PARTIALLY_FILLED',
      updatedAtMs: clock.now(),
    });
    brokerOrders = [
      {
        ...restingClose,
        brokerOrderId: 'brk-close-new',
        limitPriceSubCents: 20_500,
        processedQuantity: 2,
        remainingQuantity: 2,
        state: 'partially_filled',
        isReplaceable: true,
      },
    ];
    replaceOptionOrderSpy.mockResolvedValueOnce({
      ...restingClose,
      brokerOrderId: 'brk-close-native-2',
      limitPriceSubCents: 20_400,
      quantity: 2,
      processedQuantity: 0, // broker resets processedQuantity on replacement leg
      remainingQuantity: 2,
      state: 'confirmed',
      isReplaceable: true,
    });
    const nativeWalk = await engine.walkOrder({
      brokerOrderId: 'brk-close-new',
      newLimitPriceSubCents: 20_400,
      ackCollarOverride: false,
    });
    expect(nativeWalk.aborted).toBe(false);
    expect(nativeWalk.order?.filledQuantity).toBe(2);
    expect(nativeWalk.order?.state).toBe('PARTIALLY_FILLED');
    expect(brokerOrders.some((o) => o.brokerOrderId === 'brk-close-native-2')).toBe(true);
    expect(brokerOrders.some((o) => o.brokerOrderId === 'brk-close-new')).toBe(false);
    hasNativeReplace = false;

    // --- Opus #5 & #4: flattenPosition preempts running REPLACE saga & returns qtyClosed=0 on deterministic reject ---
    brokerOrders = [
      {
        ...restingClose,
        brokerOrderId: 'brk-close-native-2',
        limitPriceSubCents: 20_400,
        quantity: 4,
        processedQuantity: 0,
        remainingQuantity: 4,
        state: 'confirmed',
        isReplaceable: false,
      },
    ];
    positions = [makePosition({ quantity: 4, availableQty: 0, workingCloseQty: 4 })];
    getOptionOrdersSpy.mockResolvedValue(brokerOrders);
    getOptionPositionsSpy.mockResolvedValue([makePosition({ quantity: 4, availableQty: 4, workingCloseQty: 0 })]);

    const slowWalk = engine.walkOrder({
      brokerOrderId: 'brk-close-native-2',
      newLimitPriceSubCents: 20_200,
      ackCollarOverride: false,
    });
    // Flush microtasks so slowWalk reaches its cancel-poll sleep with REPLACE saga RUNNING
    await clock.advance(0);

    // Trigger Panic Flatten while REPLACE saga is RUNNING; broker rejects exit order deterministically -> qtyClosed=0!
    getOptionOrdersSpy.mockResolvedValue([
      { ...restingClose, brokerOrderId: 'brk-close-native-2', state: 'cancelled', remainingQuantity: 0 },
    ]);
    placeOptionOrderSpy.mockRejectedValueOnce(
      new McpToolError('place_option_order', 'Rejected by broker', { isDeterministicReject: true }),
    );

    const flatPromise = engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-spy-550c',
      aggressionTicks: 0,
      refId: '44444444-4444-4444-8444-444444444444',
    });
    await clock.advance(100);
    const [slowWalkRes, flatRes] = await Promise.all([slowWalk, flatPromise]);
    expect(slowWalkRes.aborted).toBe(true);
    expect(flatRes.qtyClosed).toBe(0);
    expect(flatRes.order?.state).toBe('REJECTED');
    expect(flatRes.order?.refId).toBe('44444444-4444-4444-8444-444444444444');

    // --- Opus #6: SMART Market Fallback skips cancel when market order would be blocked (MARKET_SELL_ZERO_BID) ---
    quote = makeQuote({ bidSubCents: 20_000, askSubCents: 20_100, quoteAsOfMs: clock.now() });
    positions = [makePosition({ quantity: 2, availableQty: 2, workingCloseQty: 0 })];
    brokerOrders = [];
    const restingSmartSell: BrokerOrder = {
      brokerOrderId: 'brk-smart-sell-1',
      refId: '55555555-5555-4555-8555-555555555555',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 20_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    placeOptionOrderSpy.mockResolvedValueOnce(restingSmartSell);
    getOptionOrdersSpy.mockResolvedValue([restingSmartSell]);
    cancelOptionOrderSpy.mockClear();

    await engine.submitOrder({
      refId: '55555555-5555-4555-8555-555555555555',
      intent: makeIntent({
        action: 'STC',
        orderType: 'smart_chase',
        quantity: 2,
        smartMaxSteps: 1,
        smartStepIntervalMs: 200,
        smartFallbackToMarket: true,
      }),
    });

    // Bid drops to $0.00 before market fallback fires -> MUST NOT cancel resting order!
    quote = makeQuote({ bidSubCents: 0, askSubCents: 20_100, markSubCents: 10_000, quoteAsOfMs: clock.now() + 200 });
    await clock.advance(200);
    expect(cancelOptionOrderSpy).not.toHaveBeenCalled();
    expect(toasts.some((t) => /SMART Market Fallback Skipped/i.test(t.title))).toBe(true);

    // --- Opus #12: retryStuckReconcilingOrders sweeps orders >= 10s old ---
    ledger.insertOrder({
      id: 'ord-stuck-rec',
      refId: '66666666-6666-4666-8666-666666666666',
      payloadHash: 'h-rec',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      optionId: 'opt-other',
      contractLabel: 'SPY $560C',
      action: 'BTO',
      side: 'buy',
      positionEffect: 'open',
      quantity: 1,
      filledQuantity: 0,
      limitPriceSubCents: 15_000,
      multiplier: 100,
      state: 'RECONCILING',
      rejectReason: 'network timeout',
      createdAtMs: clock.now() - 15_000,
      updatedAtMs: clock.now() - 15_000,
    });
    getOptionOrdersSpy.mockResolvedValueOnce([
      {
        brokerOrderId: 'brk-rec-found',
        refId: '66666666-6666-4666-8666-666666666666',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-other', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 1,
        processedQuantity: 1,
        remainingQuantity: 0,
        limitPriceSubCents: 15_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'filled',
        isReplaceable: false,
        createdAtMs: clock.now() - 15_000,
        updatedAtMs: clock.now(),
      },
    ]);
    await engine.retryStuckReconcilingOrders();
    expect(ledger.findOrderById('ord-stuck-rec')?.state).toBe('FILLED');

    // abortAllActiveChases helper exists and bumps epoch safely
    engine.abortAllActiveChases();

    ledger.close();
  });

  it('Pass-3 #1/#2/#3/#6: cancel-all aborts quote-fetch submit, cancels reconciled timeout order, aborts concurrent native replace, and lets flatten settle CANCEL_REQUESTED', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let quote: OptionContractQuote | null = makeQuote({
      bidSubCents: 20_000,
      askSubCents: 21_000,
      markSubCents: 20_500,
      quoteAsOfMs: clock.now() - 10_000, // stale so ensureFreshQuote fetches via MCP
    });
    let brokerOrders: BrokerOrder[] = [];
    let positions: OptionPosition[] = [makePosition({ quantity: 2, availableQty: 2, workingCloseQty: 0 })];
    let hasNativeReplace = false;

    const getOptionQuotesSpy = vi.fn<
      (optionIds: string[], accountNumber?: string) => Promise<Map<string, OptionContractQuote>>
    >();
    const placeOptionOrderSpy = vi.fn();
    const cancelOptionOrderSpy = vi.fn(async (id: string) => ({
      cancelled: true as const,
      brokerOrderId: id,
    }));
    const replaceOptionOrderSpy = vi.fn();
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionPositionsSpy = vi.fn(async () => positions);

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: hasNativeReplace, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: getOptionQuotesSpy,
      placeOptionOrder: placeOptionOrderSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
      replaceOptionOrder: replaceOptionOrderSpy,
      getOptionOrders: getOptionOrdersSpy,
      getOptionPositions: getOptionPositionsSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: (q) => {
        quote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (pos) => {
        positions = pos;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      reconcilePollDelayMs: 25,
      sagaPollDelayMs: 25,
    });

    // --- Finding #1: Cancel-All fires while submitOrder awaits ensureFreshQuote -> must abort cleanly ---
    let resolveQuoteFetch!: (m: Map<string, OptionContractQuote>) => void;
    getOptionQuotesSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuoteFetch = resolve;
        }),
    );
    const quoteRaceRefId = 'aaaaaaaa-1111-4111-8111-111111111111';
    const submitDuringQuote = engine.submitOrder({
      refId: quoteRaceRefId,
      intent: makeIntent({ limitPriceSubCents: 20_500 }),
    });
    await Promise.resolve();
    await engine.cancelAllOrders('ACCT-A');
    resolveQuoteFetch(
      new Map([['opt-spy-550c', makeQuote({ bidSubCents: 20_000, askSubCents: 21_000, quoteAsOfMs: clock.now() })]]),
    );
    await expect(submitDuringQuote).rejects.toBeInstanceOf(AbortError);
    expect(placeOptionOrderSpy).not.toHaveBeenCalled();
    expect(ledger.findOrderByRefId(quoteRaceRefId)).toBeNull();

    // --- Finding #2: Timeout submit -> RECONCILING + concurrent Cancel-All -> reconcileOrder cancels matched open order ---
    quote = makeQuote({ bidSubCents: 20_000, askSubCents: 21_000, quoteAsOfMs: clock.now() });
    const timeoutRefId = 'bbbbbbbb-2222-4222-8222-222222222222';
    let rejectPlace!: (err: Error) => void;
    placeOptionOrderSpy.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectPlace = reject;
        }),
    );
    const brokerTimedOutOpen: BrokerOrder = {
      brokerOrderId: 'brk-timeout-open-1',
      refId: timeoutRefId,
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    const submitTimeoutPromise = engine.submitOrder({
      refId: timeoutRefId,
      intent: makeIntent({ limitPriceSubCents: 20_500 }),
    });
    await Promise.resolve();
    // Cancel-All runs while placeOptionOrder is in flight and unknown to broker cache
    await engine.cancelAllOrders('ACCT-A');
    cancelOptionOrderSpy.mockClear();
    // Now broker order appears on getOptionOrders and placeOptionOrder times out
    brokerOrders = [brokerTimedOutOpen];
    getOptionOrdersSpy.mockResolvedValue([brokerTimedOutOpen]);
    rejectPlace(new Error('network timeout'));
    const timeoutRes = await submitTimeoutPromise;
    expect(timeoutRes.order.state).toBe('CANCEL_REQUESTED');
    expect(timeoutRes.order.brokerOrderId).toBe('brk-timeout-open-1');
    expect(cancelOptionOrderSpy).toHaveBeenCalledWith('brk-timeout-open-1', 'ACCT-A');

    // Sync terminal cancelled state so contract unlocks for next scenarios
    engine.syncBrokerOrdersToLedger([{ ...brokerTimedOutOpen, state: 'cancelled', remainingQuantity: 0 }]);
    expect(ledger.findOrderById(timeoutRes.order.id)?.state).toBe('CANCELLED');

    // --- Finding #3: Native replaceOptionOrder preempted by Cancel-All while in flight ---
    hasNativeReplace = true;
    const restingRefId = 'cccccccc-3333-4333-8333-333333333333';
    const restingOrder: BrokerOrder = {
      brokerOrderId: 'brk-native-orig',
      refId: restingRefId,
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 21_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    placeOptionOrderSpy.mockResolvedValueOnce(restingOrder);
    const submitResting = await engine.submitOrder({
      refId: restingRefId,
      intent: makeIntent({ action: 'STC', quantity: 2, limitPriceSubCents: 21_000 }),
    });
    brokerOrders = [restingOrder];
    positions = [makePosition({ quantity: 2, availableQty: 0, workingCloseQty: 2 })];
    cancelOptionOrderSpy.mockClear();

    let resolveNativeReplace!: (bo: BrokerOrder) => void;
    replaceOptionOrderSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNativeReplace = resolve;
        }),
    );
    const nativeWalkPromise = engine.walkOrder({
      brokerOrderId: 'brk-native-orig',
      newLimitPriceSubCents: 20_800,
      ackCollarOverride: false,
    });
    await Promise.resolve();
    await engine.cancelAllOrders('ACCT-A');
    cancelOptionOrderSpy.mockClear();

    const replacedBrokerOrder: BrokerOrder = {
      ...restingOrder,
      brokerOrderId: 'brk-native-replaced-1',
      limitPriceSubCents: 20_800,
      state: 'confirmed',
    };
    resolveNativeReplace(replacedBrokerOrder);
    const nativeWalkRes = await nativeWalkPromise;
    expect(nativeWalkRes.aborted).toBe(true);
    expect(nativeWalkRes.reason).toBe('CancelEpoch bumped during native replace');
    expect(cancelOptionOrderSpy).toHaveBeenCalledWith('brk-native-replaced-1', 'ACCT-A');
    expect(ledger.findOrderById(submitResting.order.id)?.state).toBe('CANCEL_REQUESTED');
    expect(ledger.findOrderById(submitResting.order.id)?.brokerOrderId).toBe('brk-native-replaced-1');
    expect(ledger.listActiveSagasForOption('opt-spy-550c', 'ACCT-A')).toHaveLength(0);

    // --- Finding #6: flattenPosition waits & syncs CANCEL_REQUESTED order from preempted native replace instead of 409 CONTRACT_LOCKED ---
    // Simulate another native replace in flight when Panic Flatten fires:
    engine.syncBrokerOrdersToLedger([{ ...replacedBrokerOrder, state: 'cancelled', remainingQuantity: 0 }]);
    const restingRefId2 = 'dddddddd-4444-4444-8444-444444444444';
    const restingOrder2: BrokerOrder = {
      ...restingOrder,
      brokerOrderId: 'brk-native-orig-2',
      refId: restingRefId2,
    };
    positions = [makePosition({ quantity: 2, availableQty: 2, workingCloseQty: 0 })];
    brokerOrders = [];
    placeOptionOrderSpy.mockResolvedValueOnce(restingOrder2);
    const submitResting2 = await engine.submitOrder({
      refId: restingRefId2,
      intent: makeIntent({ action: 'STC', quantity: 2, limitPriceSubCents: 21_000 }),
    });
    brokerOrders = [restingOrder2];
    positions = [makePosition({ quantity: 2, availableQty: 0, workingCloseQty: 2 })];

    let resolveNativeReplace2!: (bo: BrokerOrder) => void;
    replaceOptionOrderSpy.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveNativeReplace2 = resolve;
        }),
    );
    const walkInFlight = engine.walkOrder({
      brokerOrderId: 'brk-native-orig-2',
      newLimitPriceSubCents: 20_700,
      ackCollarOverride: false,
    });
    await Promise.resolve();

    const replacedBrokerOrder2: BrokerOrder = {
      ...restingOrder2,
      brokerOrderId: 'brk-native-replaced-2',
      limitPriceSubCents: 20_700,
      state: 'confirmed',
    };
    // First poll during flatten wait sees pending_cancel, second poll sees cancelled!
    getOptionOrdersSpy
      .mockResolvedValueOnce([{ ...replacedBrokerOrder2, state: 'pending_cancel' }])
      .mockResolvedValueOnce([{ ...replacedBrokerOrder2, state: 'cancelled', remainingQuantity: 0 }])
      .mockResolvedValue([{ ...replacedBrokerOrder2, state: 'cancelled', remainingQuantity: 0 }]);
    getOptionPositionsSpy.mockResolvedValue([makePosition({ quantity: 2, availableQty: 2, workingCloseQty: 0 })]);
    placeOptionOrderSpy.mockResolvedValueOnce({
      ...restingOrder2,
      brokerOrderId: 'brk-flatten-exit-1',
      refId: 'eeeeeeee-5555-4555-8555-555555555555',
      limitPriceSubCents: 19_900,
      state: 'filled',
      processedQuantity: 2,
      remainingQuantity: 0,
    });

    // Trigger flatten while native replace is in flight; native replace completes and marks CANCEL_REQUESTED
    const flattenPromise = engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-spy-550c',
      aggressionTicks: 1,
      refId: 'eeeeeeee-5555-4555-8555-555555555555',
    });
    await Promise.resolve();
    resolveNativeReplace2(replacedBrokerOrder2);
    await clock.advance(100);

    const [walkInFlightRes, flattenRes] = await Promise.all([walkInFlight, flattenPromise]);
    expect(walkInFlightRes.aborted).toBe(true);
    expect(ledger.findOrderById(submitResting2.order.id)?.state).toBe('CANCELLED');
    expect(flattenRes.haltedForManual).toBe(false);
    expect(flattenRes.qtyClosed).toBe(2);
    expect(flattenRes.order?.state).toBe('FILLED');

    ledger.close();
  });

  it('P0/P1/P2 speed & fill-quality: microstructure ladder, refresh suppression + urgent saga pause, terminal cancel fast-path, open-leg skip, preview INTERACTIVE lane, flatten fast-path, fill telemetry, and atomic SQLite batching', async () => {
    // 1. Microstructure-calibrated SMART chase ladder:
    // Narrow 4-tick ($2.00/$2.04) and 5-tick ($2.00/$2.05) -> 2-step [start, touch]
    expect(buildSmartChaseLadder('buy', 20_000, 20_400, PENNY_MIN_TICKS, 3)).toEqual([20_200, 20_400]);
    expect(buildSmartChaseLadder('buy', 20_000, 20_500, PENNY_MIN_TICKS, 3)).toEqual([20_200, 20_500]);
    // Wide 6-tick ($2.00/$2.06) -> 3-step [start, intermediate, touch]
    expect(buildSmartChaseLadder('buy', 20_000, 20_600, PENNY_MIN_TICKS, 3)).toEqual([20_300, 20_400, 20_600]);
    // High-fill-rate hint clamped inside [bid, ask] and tick-aligned (even if raw HFR exceeds ask!)
    expect(
      buildSmartChaseLadder('buy', 20_000, 22_000, PENNY_MIN_TICKS, 3, {
        highFillRateBuySubCents: 21_400,
      }),
    ).toEqual([21_400, 21_700, 22_000]);
    expect(
      buildSmartChaseLadder('buy', 20_000, 22_000, PENNY_MIN_TICKS, 3, {
        highFillRateBuySubCents: 25_000, // above ask -> clamped 1 tick inside touch for step 1
      }),
    ).toEqual([21_900, 22_000]);
    // Order-book imbalance (bidSize >> askSize on BUY) nudges start 1 tick closer to ask
    expect(
      buildSmartChaseLadder('buy', 20_000, 20_500, PENNY_MIN_TICKS, 3, {
        bidSize: 500,
        askSize: 20,
      }),
    ).toEqual([20_300, 20_500]);
    // Closing urgency (STC) on odd 3-tick spread ($2.00/$2.03) leans toward touch ($2.01 vs passive $2.02)
    expect(
      buildSmartChaseLadder('sell', 20_000, 20_300, PENNY_MIN_TICKS, 3, {
        positionEffect: 'close',
      }),
    ).toEqual([20_100, 20_000]);
    // smartFastPace leans toward touch on wide spreads
    expect(
      buildSmartChaseLadder('sell', 20_000, 22_000, PENNY_MIN_TICKS, 2, {
        positionEffect: 'close',
        smartFastPace: true,
      }),
    ).toEqual([20_900, 20_000]);

    // 2. Engine runtime optimizations
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 6, totalRatePerSec: 3.6 });

    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let quote = makeQuote({
      bidSubCents: 20_000,
      askSubCents: 22_000,
      markSubCents: 21_000,
      quoteAsOfMs: clock.now() - 10_000, // stale initially
    });
    const unrelatedPos = makePosition({ optionId: 'opt-other-keep', symbol: 'QQQ', quantity: 2, availableQty: 2 });
    let positions: OptionPosition[] = [
      makePosition({ optionId: 'opt-spy-550c', quantity: 3, availableQty: 3, workingCloseQty: 0 }),
      unrelatedPos,
    ];
    let brokerOrders: BrokerOrder[] = [];
    const quoteLanes: RequestLane[] = [];
    const stateMutatedSpy = vi.fn();

    const getOptionQuotesSpy = vi.fn(async (_ids: string[], lane: RequestLane) => {
      quoteLanes.push(lane);
      quote = { ...quote, quoteAsOfMs: clock.now() };
      return new Map([[quote.optionId, quote]]);
    });
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionOrderByIdSpy = vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null);
    const getOptionPositionsSpy = vi.fn(
      async (_acct: string, _lane: RequestLane, _q?: unknown, optionIds?: string[]) =>
        optionIds && optionIds.length > 0
          ? positions.filter((p) => optionIds.includes(p.optionId))
          : positions,
    );
    const cancelOptionOrderSpy = vi.fn(async (id: string): Promise<BrokerOrder> => {
      const existing = brokerOrders.find((o) => o.brokerOrderId === id)!;
      const cancelled: BrokerOrder = { ...existing, state: 'cancelled', remainingQuantity: 0 };
      brokerOrders = brokerOrders.map((o) => (o.brokerOrderId === id ? cancelled : o));
      return cancelled;
    });
    const placeOptionOrderSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: getOptionQuotesSpy,
      getOptionOrders: getOptionOrdersSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      getOptionPositions: getOptionPositionsSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: (q) => {
        quote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (pos) => {
        positions = pos;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 25,
      onStateMutated: stateMutatedSpy,
    });

    // 2a. previewOrder uses RequestLane.INTERACTIVE (never contends with Lane 0!)
    await engine.previewOrder(makeIntent({ limitPriceSubCents: 21_000 }));
    expect(quoteLanes).toEqual([RequestLane.INTERACTIVE]);

    // 2b. SMART chase suppresses onStateMutated on initial resting submit & intermediate walk hop,
    //     pauses Lane-2 BACKGROUND tasks during active chase, skips getOptionPositions on open leg,
    //     skips pollCancelledOrderTerminal when cancelOptionOrder returns terminal BrokerOrder,
    //     and records real fill telemetry in audit_events on terminal FILLED!
    const hop1Order: BrokerOrder = {
      brokerOrderId: 'brk-chase-1',
      refId: '77777777-7777-4777-8777-777777777777',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 21_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    const hop2Order: BrokerOrder = {
      ...hop1Order,
      brokerOrderId: 'brk-chase-2',
      limitPriceSubCents: 21_500,
      averageFillPriceSubCents: 21_400, // filled $0.01 inside $2.15 limit!
      state: 'filled',
      processedQuantity: 1,
      remainingQuantity: 0,
    };
    placeOptionOrderSpy
      .mockResolvedValueOnce(hop1Order)
      .mockResolvedValueOnce(hop2Order);

    getOptionQuotesSpy.mockClear();
    getOptionOrdersSpy.mockClear();
    getOptionOrderByIdSpy.mockClear();
    getOptionPositionsSpy.mockClear();
    stateMutatedSpy.mockClear();

    await engine.submitOrder({
      refId: '77777777-7777-4777-8777-777777777777',
      intent: makeIntent({
        action: 'BTO',
        orderType: 'smart_chase',
        smartMaxSteps: 3,
        smartStepIntervalMs: 300,
      }),
    });

    // Initial resting SMART submit suppressed onStateMutated & activated urgent saga!
    expect(stateMutatedSpy).toHaveBeenCalledTimes(0);
    expect(rateGovernor.isUrgentSagaActive()).toBe(true);

    // Queue a Lane-2 BACKGROUND task while chase is active -> must stay deferred!
    let bgRan = false;
    const bgTask = rateGovernor.schedule({ lane: RequestLane.BACKGROUND }, async () => {
      bgRan = true;
      return 'bg-ok';
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(bgRan).toBe(false);

    // Advance 300ms -> chase wakes up, walks via Path B (open leg!), cancel returns terminal BrokerOrder,
    // hop 2 fills immediately at averageFillPriceSubCents=21_400!
    await clock.advance(300);
    await Promise.resolve();
    await Promise.resolve();

    // Urgent saga ended -> queued BACKGROUND task drained immediately!
    expect(rateGovernor.isUrgentSagaActive()).toBe(false);
    expect(await bgTask).toBe('bg-ok');
    expect(bgRan).toBe(true);

    // onStateMutated fired ONCE on terminal fill (NOT on initial submit or intermediate hops)
    expect(stateMutatedSpy).toHaveBeenCalledTimes(1);
    // Open-leg Path B walk skipped getOptionPositions completely, and terminal cancel skipped full getOptionOrders!
    expect(getOptionPositionsSpy).not.toHaveBeenCalled();
    expect(getOptionOrdersSpy).not.toHaveBeenCalled();
    expect(getOptionOrderByIdSpy).toHaveBeenCalledTimes(1);

    // Verify real fill telemetry recorded in audit_events
    const filledAudit = ledger
      .listAuditEvents(20)
      .find((e) => e.eventType === 'ORDER_FILLED' && e.payload['brokerOrderId'] === 'brk-chase-2');
    expect(filledAudit).toBeDefined();
    expect(filledAudit!.payload['chaseSteps']).toBe(1);
    expect(filledAudit!.payload['nbboMidAtSubmitSubCents']).toBe(21_000);
    expect(filledAudit!.payload['averageFillPriceSubCents']).toBe(21_400);
    expect(filledAudit!.payload['slippageVsMidSubCents']).toBe(400);
    expect(typeof filledAudit!.payload['timeToFirstAckMs']).toBe('number');
    expect(typeof filledAudit!.payload['timeToFillMs']).toBe('number');
    expect((filledAudit!.payload['timeToFillMs'] as number) >= 300).toBe(true);

    // 2c. Close-leg Path-B walk passes optionIds filter and preserves unrelated held positions!
    const closeOrder: BrokerOrder = {
      brokerOrderId: 'brk-close-filter',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 3,
      processedQuantity: 0,
      remainingQuantity: 3,
      limitPriceSubCents: 21_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    brokerOrders = [closeOrder];
    positions = [
      makePosition({ optionId: 'opt-spy-550c', quantity: 3, availableQty: 3, workingCloseQty: 0 }),
      unrelatedPos,
    ];
    placeOptionOrderSpy.mockResolvedValueOnce({
      ...closeOrder,
      brokerOrderId: 'brk-close-filter-2',
      limitPriceSubCents: 21_000,
    });
    getOptionPositionsSpy.mockClear();
    await engine.walkOrder({
      brokerOrderId: 'brk-close-filter',
      newLimitPriceSubCents: 21_000,
      ackCollarOverride: false,
    });
    expect(getOptionPositionsSpy).toHaveBeenCalledWith(
      'ACCT-A',
      RequestLane.URGENT_TRADING,
      undefined,
      ['opt-spy-550c'],
    );
    // Unrelated QQQ position MUST still exist in stateProvider after filtered refresh!
    expect(positions.some((p) => p.optionId === 'opt-other-keep')).toBe(true);

    // 2d. flattenPosition skips Step 5 position unlock-polling when openTouchingOrders.length === 0!
    brokerOrders = [];
    positions = [
      makePosition({ optionId: 'opt-spy-550c', quantity: 3, availableQty: 3, workingCloseQty: 0 }),
      unrelatedPos,
    ];
    // Clear the simulated working close order from local ledger as if previously cancelled on broker
    for (const lo of ledger.listRecentOrders(50, 'ACCT-A')) {
      if (lo.optionId === 'opt-spy-550c' && !['FILLED', 'CANCELLED', 'REJECTED', 'FAILED'].includes(lo.state)) {
        ledger.updateOrder(lo.id, { state: 'CANCELLED', updatedAtMs: clock.now() });
      }
    }
    getOptionPositionsSpy.mockClear();
    placeOptionOrderSpy.mockResolvedValueOnce({
      ...closeOrder,
      brokerOrderId: 'brk-flat-fast',
      limitPriceSubCents: 20_000,
      state: 'filled',
      processedQuantity: 3,
      remainingQuantity: 0,
    });
    const fastFlat = await engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-spy-550c',
      aggressionTicks: 0,
    });
    expect(fastFlat.qtyClosed).toBe(3);
    // Only 1 getOptionPositions call (Step 1 snapshot) — Step 5 skipped!
    expect(getOptionPositionsSpy).toHaveBeenCalledTimes(1);

    // 2e. SqliteLedger.updateOrderWithAudit rolls back atomically on error
    expect(() =>
      ledger.runInTransaction(() => {
        ledger.appendAuditEvent({
          tsMs: clock.now(),
          eventType: 'SHOULD_ROLLBACK',
          correlationId: 'rb-1',
          payload: {},
        });
        throw new Error('simulated tx failure');
      }),
    ).toThrow('simulated tx failure');
    expect(ledger.listAuditEvents(50).some((e) => e.eventType === 'SHOULD_ROLLBACK')).toBe(false);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round-1 audit: nested SAVEPOINT rollback, secret redaction, expired FSM + monotonic sync, SMART exit onStateMutated & zero-touch guard, Path A/B partial-fill accuracy, walk quote freshness, and flatten local-order + availableQty convergence', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true }, clock.now());

    // 1. SqliteLedger nested SAVEPOINT transaction: inner rollback leaves outer writes intact
    ledger.runImmediateTransaction(() => {
      ledger.appendAuditEvent({
        tsMs: clock.now(),
        eventType: 'OUTER_KEEP',
        correlationId: 'tx-outer',
        payload: { ok: true },
      });
      expect(() =>
        ledger.runInTransaction(() => {
          ledger.appendAuditEvent({
            tsMs: clock.now(),
            eventType: 'INNER_ROLLBACK',
            correlationId: 'tx-inner',
            payload: { ok: false },
          });
          throw new Error('inner boom');
        }),
      ).toThrow('inner boom');
    });
    const eventsAfterTx = ledger.listAuditEvents(20);
    expect(eventsAfterTx.some((e) => e.eventType === 'OUTER_KEEP')).toBe(true);
    expect(eventsAfterTx.some((e) => e.eventType === 'INNER_ROLLBACK')).toBe(false);

    // 2. Secret redaction scrubs embedded Bearer tokens, JWTs, and access_token in strings & reject_reason
    const jwtSample = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const sanitized = sanitizeAuditPayload({
      error: `HTTP 401 Authorization: Bearer super_secret_tok_999 jwt=${jwtSample} access_token=tok_abc123`,
      private_key: 'raw-key',
    }) as Record<string, unknown>;
    expect(sanitized['private_key']).toBe('[REDACTED]');
    expect(String(sanitized['error'])).not.toContain('super_secret_tok_999');
    expect(String(sanitized['error'])).not.toContain(jwtSample);
    expect(String(sanitized['error'])).not.toContain('tok_abc123');

    // 3. OrderFSM maps 'expired' -> 'CANCELLED', and computeLiveSmartChaseTarget returns null on missing touch
    const baseBo: BrokerOrder = {
      brokerOrderId: 'brk-exp-1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 3,
      processedQuantity: 0,
      remainingQuantity: 0,
      limitPriceSubCents: 20_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'expired',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    expect(OrderFSM.mapBrokerOrderState(baseBo)).toBe('CANCELLED');
    expect(
      computeLiveSmartChaseTarget({
        side: 'sell',
        positionEffect: 'close',
        liveBidSubCents: 0,
        liveAskSubCents: 5_000,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_000,
        stepIndex: 0,
        totalSteps: 2,
      }),
    ).toBeNull();
    expect(
      computeLiveSmartChaseTarget({
        side: 'buy',
        positionEffect: 'open',
        liveBidSubCents: 5_000,
        liveAskSubCents: 0,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_000,
        stepIndex: 0,
        totalSteps: 2,
      }),
    ).toBeNull();

    // Shared harness for runtime checks
    const rateGovernor = new RateGovernor({ clock, totalBurst: 6, totalRatePerSec: 3.6 });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let quote = makeQuote({ bidSubCents: 20_000, askSubCents: 20_400, markSubCents: 20_200, quoteAsOfMs: clock.now() });
    let positions: OptionPosition[] = [makePosition({ quantity: 4, availableQty: 4, workingCloseQty: 0 })];
    let brokerOrders: BrokerOrder[] = [];
    const stateMutatedSpy = vi.fn();
    const toasts: ToastPayload[] = [];
    let hasNativeReplace = false;

    const getOptionQuotesSpy = vi.fn(async () => {
      quote = { ...quote, quoteAsOfMs: clock.now() };
      return new Map([[quote.optionId, quote]]);
    });
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionOrderByIdSpy = vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null);
    const getOptionPositionsSpy = vi.fn(async () => positions);
    const cancelOptionOrderSpy = vi.fn(async (id: string): Promise<BrokerOrder> => {
      const existing = brokerOrders.find((o) => o.brokerOrderId === id) ?? { ...baseBo, brokerOrderId: id };
      const cancelled: BrokerOrder = { ...existing, state: 'cancelled', remainingQuantity: 0 };
      brokerOrders = brokerOrders.map((o) => (o.brokerOrderId === id ? cancelled : o));
      return cancelled;
    });
    const placeOptionOrderSpy = vi.fn();
    const replaceOptionOrderSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: hasNativeReplace, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: getOptionQuotesSpy,
      getOptionOrders: getOptionOrdersSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      getOptionPositions: getOptionPositionsSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
      replaceOptionOrder: replaceOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: (q) => {
        quote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (pos) => {
        positions = pos;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 25,
      onStateMutated: stateMutatedSpy,
      onToast: (t) => toasts.push(t),
    });

    // 4. SMART chase finishes resting (unfilled, smartFallbackToMarket=false):
    //    MUST still fire onStateMutated ONCE on exit and release urgentSaga!
    const restStep1: BrokerOrder = {
      brokerOrderId: 'brk-rest-1',
      refId: '91111111-1111-4111-8111-111111111111',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    const restStep2: BrokerOrder = {
      ...restStep1,
      brokerOrderId: 'brk-rest-2',
      limitPriceSubCents: 20_400,
      state: 'confirmed',
    };
    placeOptionOrderSpy
      .mockResolvedValueOnce(restStep1)
      .mockResolvedValueOnce(restStep2);

    stateMutatedSpy.mockClear();
    await engine.submitOrder({
      refId: '91111111-1111-4111-8111-111111111111',
      intent: makeIntent({
        action: 'BTO',
        orderType: 'smart_chase',
        smartMaxSteps: 2,
        smartStepIntervalMs: 200,
        smartFallbackToMarket: false,
      }),
    });
    expect(stateMutatedSpy).toHaveBeenCalledTimes(0);
    expect(rateGovernor.isUrgentSagaActive()).toBe(true);

    await clock.advance(200);
    await Promise.resolve();
    expect(stateMutatedSpy).toHaveBeenCalledTimes(1);
    expect(rateGovernor.isUrgentSagaActive()).toBe(false);

    // 5. walkOrder enforces urgent quote staleness (1000ms non-0DTE) instead of 5000ms default,
    //    and Path B NEVER submits duplicate order when terminalOld.state === 'filled' even if processedQuantity lagged at 0!
    quote = makeQuote({ bidSubCents: 20_000, askSubCents: 20_400, quoteAsOfMs: clock.now() - 2_000 }); // 2s old (> 1s urgent!)
    getOptionQuotesSpy.mockClear();
    placeOptionOrderSpy.mockClear();
    cancelOptionOrderSpy.mockResolvedValueOnce({
      ...restStep2,
      state: 'filled',
      processedQuantity: 0, // lagging processedQuantity on filled order!
      remainingQuantity: 0,
    });
    const walkFilledRes = await engine.walkOrder({
      brokerOrderId: 'brk-rest-2',
      newLimitPriceSubCents: 20_300,
      ackCollarOverride: false,
    });
    expect(getOptionQuotesSpy).toHaveBeenCalledTimes(1); // refreshed 2s-old quote!
    expect(walkFilledRes.aborted).toBe(true);
    expect(placeOptionOrderSpy).not.toHaveBeenCalled(); // ZERO duplicate order!

    // 6. Path A remaining-only native replace accumulates prior fills + new replacement fills accurately
    hasNativeReplace = true;
    const origPartialOrder: BrokerOrder = {
      brokerOrderId: 'brk-part-1',
      refId: '92222222-2222-4222-8222-222222222222',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 10,
      processedQuantity: 4,
      remainingQuantity: 6,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'partially_filled',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    placeOptionOrderSpy.mockResolvedValueOnce(origPartialOrder);
    const subPart = await engine.submitOrder({
      refId: '92222222-2222-4222-8222-222222222222',
      intent: makeIntent({ action: 'BTO', quantity: 10, limitPriceSubCents: 20_200 }),
    });
    expect(subPart.order.filledQuantity).toBe(4);
    replaceOptionOrderSpy.mockResolvedValueOnce({
      ...origPartialOrder,
      brokerOrderId: 'brk-part-2',
      quantity: 6, // broker scoped replacement to remaining 6 contracts
      processedQuantity: 2, // 2 of those 6 filled immediately!
      remainingQuantity: 4,
      limitPriceSubCents: 20_300,
      state: 'partially_filled',
    });
    const partWalk = await engine.walkOrder({
      brokerOrderId: 'brk-part-1',
      newLimitPriceSubCents: 20_300,
      ackCollarOverride: false,
    });
    expect(partWalk.order?.filledQuantity).toBe(6); // 4 prior + 2 on replacement leg = 6!
    // syncBrokerOrdersToLedger never regresses filledQuantity backwards on stale poll
    engine.syncBrokerOrdersToLedger([{ ...origPartialOrder, brokerOrderId: 'brk-part-2', processedQuantity: 2 }]);
    expect(ledger.findOrderById(subPart.order.id)?.filledQuantity).toBe(6);
    ledger.updateOrder(subPart.order.id, { state: 'CANCELLED', updatedAtMs: clock.now() });
    hasNativeReplace = false;

    // 7. flattenPosition cancels locally-tracked non-terminal order missing from preOrders (eventual consistency)
    //    AND waits in Step 5 until availableQty unlocks before submitting STC!
    const unseenLocalCloseId = 'ord-unseen-local-1';
    ledger.insertOrder({
      id: unseenLocalCloseId,
      refId: '93333333-3333-4333-8333-333333333333',
      payloadHash: 'h-unseen',
      brokerOrderId: 'brk-unseen-close-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      optionId: 'opt-spy-550c',
      contractLabel: 'SPY $550C',
      action: 'STC',
      orderType: 'limit',
      side: 'sell',
      positionEffect: 'close',
      quantity: 4,
      filledQuantity: 0,
      limitPriceSubCents: 21_000,
      multiplier: 100,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    brokerOrders = []; // broker getOptionOrders has NOT surfaced brk-unseen-close-1 yet!
    positions = [makePosition({ quantity: 4, availableQty: 0, workingCloseQty: 4 })];
    cancelOptionOrderSpy.mockClear();
    cancelOptionOrderSpy.mockResolvedValueOnce({
      ...baseBo,
      brokerOrderId: 'brk-unseen-close-1',
      quantity: 4,
      processedQuantity: 0,
      remainingQuantity: 0,
      state: 'cancelled',
    });
    getOptionOrdersSpy.mockResolvedValue([]);
    // Step 1 snapshot: availableQty=0; Step 5 poll 0: still availableQty=0 (must NOT break early!);
    // Step 5 poll 1: availableQty=4 unlocked -> flatten succeeds!
    getOptionPositionsSpy
      .mockResolvedValueOnce([makePosition({ quantity: 4, availableQty: 0, workingCloseQty: 4 })])
      .mockResolvedValueOnce([makePosition({ quantity: 4, availableQty: 0, workingCloseQty: 4 })])
      .mockResolvedValueOnce([makePosition({ quantity: 4, availableQty: 4, workingCloseQty: 0 })]);
    placeOptionOrderSpy.mockResolvedValueOnce({
      ...baseBo,
      brokerOrderId: 'brk-flat-ok',
      quantity: 4,
      processedQuantity: 4,
      remainingQuantity: 0,
      limitPriceSubCents: 20_000,
      state: 'filled',
    });

    const flatPromise = engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-spy-550c',
      aggressionTicks: 0,
    });
    await clock.advance(50);
    const flatRes = await flatPromise;
    expect(cancelOptionOrderSpy).toHaveBeenCalledWith('brk-unseen-close-1', 'ACCT-A');
    expect(flatRes.qtyClosed).toBe(4);
    expect(flatRes.order?.state).toBe('FILLED');

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round-2 audit: concurrent Flatten-All cache isolation, unmatched local order cancel/failure edge cases, remaining-only native replace fill accounting, SAVEPOINT outer rollback/constraint, and JSON/Basic redaction (zero ReDoS)', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true }, clock.now());

    // 1. SAVEPOINT outer rollback after inner release + SQLite UNIQUE constraint inside savepoint
    expect(() =>
      ledger.runImmediateTransaction(() => {
        ledger.appendAuditEvent({
          tsMs: clock.now(),
          eventType: 'OUTER_WILL_ROLLBACK',
          correlationId: 'r2-outer',
          payload: {},
        });
        ledger.runInTransaction(() => {
          ledger.appendAuditEvent({
            tsMs: clock.now(),
            eventType: 'INNER_RELEASED_BUT_OUTER_ROLLS_BACK',
            correlationId: 'r2-inner',
            payload: {},
          });
        });
        throw new Error('outer boom');
      }),
    ).toThrow('outer boom');
    const afterOuterRb = ledger.listAuditEvents(50);
    expect(afterOuterRb.some((e) => e.eventType === 'OUTER_WILL_ROLLBACK')).toBe(false);
    expect(afterOuterRb.some((e) => e.eventType === 'INNER_RELEASED_BUT_OUTER_ROLLS_BACK')).toBe(false);

    // Inner UNIQUE constraint violation rolls back only inner savepoint; outer transaction commits cleanly
    const dupRefId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const baseLocalOrder = {
      id: 'ord-uniq-1',
      refId: dupRefId,
      payloadHash: 'h-u1',
      brokerOrderId: null,
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      optionId: 'opt-uniq',
      contractLabel: 'SPY $550C',
      action: 'BTO' as const,
      orderType: 'limit' as const,
      side: 'buy' as const,
      positionEffect: 'open' as const,
      quantity: 1,
      filledQuantity: 0,
      limitPriceSubCents: 20_000,
      multiplier: 100,
      state: 'CANCELLED' as const,
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    ledger.insertOrder(baseLocalOrder);
    ledger.runImmediateTransaction(() => {
      ledger.appendAuditEvent({
        tsMs: clock.now(),
        eventType: 'OUTER_SURVIVES_CONSTRAINT',
        correlationId: 'r2-c1',
        payload: {},
      });
      expect(() =>
        ledger.runInTransaction(() => {
          ledger.appendAuditEvent({
            tsMs: clock.now(),
            eventType: 'INNER_CONSTRAINT_ROLLBACK',
            correlationId: 'r2-c2',
            payload: {},
          });
          ledger.insertOrder({ ...baseLocalOrder, id: 'ord-uniq-2' }); // duplicate ref_id -> SQLITE_CONSTRAINT
        }),
      ).toThrow();
    });
    const afterConstraint = ledger.listAuditEvents(50);
    expect(afterConstraint.some((e) => e.eventType === 'OUTER_SURVIVES_CONSTRAINT')).toBe(true);
    expect(afterConstraint.some((e) => e.eventType === 'INNER_CONSTRAINT_ROLLBACK')).toBe(false);

    // 2. Secret redaction catches JSON-serialized secrets + Authorization: Basic + linear-time ReDoS safety
    const jsonErr =
      'HTTP 401 {"access_token": "tok_json_secret_1", "refresh_token": "ref_json_secret_2"} Authorization: Basic dXNlcjpwYXNzMTIz';
    const redactedJson = sanitizeSensitiveText(jsonErr);
    expect(redactedJson).not.toContain('tok_json_secret_1');
    expect(redactedJson).not.toContain('ref_json_secret_2');
    expect(redactedJson).not.toContain('dXNlcjpwYXNzMTIz');

    const redosStart = performance.now();
    const hugeAdversarial = `${'access_token '.repeat(3000)}Authorization: ${' '.repeat(2000)}eyJ${'a'.repeat(5000)}`;
    sanitizeSensitiveText(hugeAdversarial);
    expect(performance.now() - redosStart).toBeLessThan(100);

    // 3. Concurrent Flatten-All position cache isolation:
    //    opt-A finishes first and removes opt-A from cache; opt-B's slower Step 1 returns BOTH [posA, posB]
    //    (simulating broker ignoring option_ids) -> opt-A MUST NOT be resurrected, opt-C stays untouched!
    const rateGovernor = new RateGovernor({ clock, totalBurst: 10, totalRatePerSec: 10 });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    const posA = makePosition({ optionId: 'opt-A', symbol: 'SPY', quantity: 2, availableQty: 2 });
    const posB = makePosition({ optionId: 'opt-B', symbol: 'QQQ', quantity: 3, availableQty: 3 });
    const posC = makePosition({ optionId: 'opt-C', symbol: 'IWM', quantity: 4, availableQty: 4 });
    const posGone = makePosition({ optionId: 'opt-GONE', symbol: 'NVDA', quantity: 1, availableQty: 1 });
    let positions: OptionPosition[] = [posA, posB, posC, posGone];
    let brokerOrders: BrokerOrder[] = [];
    const quotesById = new Map<string, OptionContractQuote>([
      ['opt-A', makeQuote({ optionId: 'opt-A', symbol: 'SPY', bidSubCents: 20_000, askSubCents: 20_400, quoteAsOfMs: clock.now() })],
      ['opt-B', makeQuote({ optionId: 'opt-B', symbol: 'QQQ', bidSubCents: 15_000, askSubCents: 15_400, quoteAsOfMs: clock.now() })],
      ['opt-C', makeQuote({ optionId: 'opt-C', symbol: 'IWM', bidSubCents: 10_000, askSubCents: 10_400, quoteAsOfMs: clock.now() })],
      ['opt-GONE', makeQuote({ optionId: 'opt-GONE', symbol: 'NVDA', bidSubCents: 12_000, askSubCents: 12_400, quoteAsOfMs: clock.now() })],
    ]);

    let resolvePosBStep1!: (rows: OptionPosition[]) => void;
    const posBStep1Promise = new Promise<OptionPosition[]>((r) => {
      resolvePosBStep1 = r;
    });
    const getOptionPositionsSpy = vi.fn(
      async (_acct: string, _lane?: RequestLane, _q?: unknown, optionIds?: string[]): Promise<OptionPosition[]> => {
        if (optionIds?.includes('opt-A')) {
          return [posA];
        }
        if (optionIds?.includes('opt-B')) {
          return posBStep1Promise;
        }
        if (optionIds?.includes('opt-GONE')) {
          return []; // broker already flat on opt-GONE
        }
        return positions;
      },
    );
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionOrderByIdSpy = vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null);
    const cancelOptionOrderSpy = vi.fn();
    const placeOptionOrderSpy = vi.fn(
      async (req: { optionId: string; symbol: string; quantity: number; refId: string }): Promise<BrokerOrder> => ({
        brokerOrderId: `brk-flat-${req.optionId}`,
        refId: req.refId,
        accountNumber: 'ACCT-A',
        chainSymbol: req.symbol,
        legs: [{ optionId: req.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: req.quantity,
        processedQuantity: req.quantity,
        remainingQuantity: 0,
        limitPriceSubCents: 20_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'filled',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      }),
    );
    const replaceOptionOrderSpy = vi.fn();
    let hasNativeReplace = false;
    const toasts: ToastPayload[] = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: hasNativeReplace, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async (ids: string[]) => {
        const m = new Map<string, OptionContractQuote>();
        for (const id of ids) {
          const q = quotesById.get(id);
          if (q) m.set(id, { ...q, quoteAsOfMs: clock.now() });
        }
        return m;
      }),
      getOptionOrders: getOptionOrdersSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      getOptionPositions: getOptionPositionsSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
      replaceOptionOrder: replaceOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: (id) => quotesById.get(id) ?? null,
      upsertQuote: (q) => {
        quotesById.set(q.optionId, q);
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (pos) => {
        positions = pos;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 25,
      onToast: (t) => toasts.push(t),
    });

    const flatAPromise = engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-A', aggressionTicks: 0 });
    const flatBPromise = engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-B', aggressionTicks: 0 });

    // Flatten A completes FIRST and removes opt-A from stateProvider
    const flatARes = await flatAPromise;
    expect(flatARes.qtyClosed).toBe(2);
    expect(positions.some((p) => p.optionId === 'opt-A')).toBe(false);
    expect(positions.some((p) => p.optionId === 'opt-B')).toBe(true);
    expect(positions.some((p) => p.optionId === 'opt-C')).toBe(true);

    // Now Flatten B's slow Step 1 returns STALE full array [posA, posB, posC] (as if MCP ignored option_ids!)
    resolvePosBStep1([posA, posB, posC]);
    const flatBRes = await flatBPromise;
    expect(flatBRes.qtyClosed).toBe(3);

    // opt-A MUST NEVER have been resurrected; opt-B is removed; opt-C remains intact!
    expect(positions.some((p) => p.optionId === 'opt-A')).toBe(false);
    expect(positions.some((p) => p.optionId === 'opt-B')).toBe(false);
    expect(positions.some((p) => p.optionId === 'opt-C')).toBe(true);
    expect(getOptionPositionsSpy).toHaveBeenCalledWith('ACCT-A', RequestLane.URGENT_TRADING, undefined, ['opt-A']);
    expect(getOptionPositionsSpy).toHaveBeenCalledWith('ACCT-A', RequestLane.URGENT_TRADING, undefined, ['opt-B']);

    // Flatten on opt-GONE (broker returns []) removes ONLY opt-GONE while preserving opt-C!
    const flatGoneRes = await engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-GONE', aggressionTicks: 0 });
    expect(flatGoneRes.alreadyFlat).toBe(true);
    expect(positions.some((p) => p.optionId === 'opt-GONE')).toBe(false);
    expect(positions.some((p) => p.optionId === 'opt-C')).toBe(true);

    // 4. flattenPosition with unmatched local orders:
    //    (a) SUBMITTING order (no brokerOrderId) rejects cleanly with CONTRACT_LOCKED (no crash/stuck saga)
    const submittingLocalId = 'ord-submitting-lock';
    ledger.insertOrder({
      ...baseLocalOrder,
      id: submittingLocalId,
      refId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      optionId: 'opt-C',
      action: 'STC',
      side: 'sell',
      positionEffect: 'close',
      quantity: 4,
      state: 'SUBMITTING',
    });
    await expect(
      engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-C', aggressionTicks: 0 }),
    ).rejects.toThrow(/locked/i);
    expect(ledger.hasRunningSaga('opt-C', undefined, 'ACCT-A')).toBe(false);
    ledger.updateOrder(submittingLocalId, { state: 'CANCELLED', updatedAtMs: clock.now() });

    //    (b) ACCEPTED_WORKING local order missing from preOrders where cancel returns { cancelled: true } (no BrokerOrder)
    //        and getOptionOrders returns [] -> local order finalized CANCELLED so Step 6 succeeds cleanly!
    const ackedUnseenId = 'ord-acked-unseen-r2';
    ledger.insertOrder({
      ...baseLocalOrder,
      id: ackedUnseenId,
      refId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      brokerOrderId: 'brk-unseen-ack-only',
      optionId: 'opt-C',
      action: 'STC',
      side: 'sell',
      positionEffect: 'close',
      quantity: 4,
      state: 'ACCEPTED_WORKING',
    });
    brokerOrders = [];
    getOptionOrdersSpy.mockResolvedValue([]);
    getOptionOrderByIdSpy.mockResolvedValue(null);
    cancelOptionOrderSpy.mockResolvedValueOnce({ cancelled: true as const, brokerOrderId: 'brk-unseen-ack-only' });
    getOptionPositionsSpy.mockResolvedValue([posC]);

    const flatAckOnly = await engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-C', aggressionTicks: 0 });
    expect(flatAckOnly.qtyClosed).toBe(4);
    expect(ledger.findOrderById(ackedUnseenId)?.state).toBe('CANCELLED');

    //    (c) ACCEPTED_WORKING local order missing from preOrders where cancel REJECTS (fails) and broker doesn't confirm ->
    //        MUST halt for manual intervention with exact brokerOrderId (NEVER silently treat missing failed cancel as terminal!)
    positions = [posC];
    const failCancelLocalId = 'ord-fail-cancel-r2';
    ledger.insertOrder({
      ...baseLocalOrder,
      id: failCancelLocalId,
      refId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      brokerOrderId: 'brk-unseen-cancel-fail',
      optionId: 'opt-C',
      action: 'STC',
      side: 'sell',
      positionEffect: 'close',
      quantity: 4,
      state: 'ACCEPTED_WORKING',
    });
    cancelOptionOrderSpy.mockRejectedValueOnce(new Error('503 service unavailable'));
    const haltPromise = engine.flattenPosition({ accountNumber: 'ACCT-A', optionId: 'opt-C', aggressionTicks: 0 });
    for (let i = 0; i < 6; i++) {
      await clock.advance(25);
    }
    const haltRes = await haltPromise;
    expect(haltRes.haltedForManual).toBe(true);
    expect(haltRes.reason).toContain('brk-unseen-cancel-fail');
    ledger.updateOrder(failCancelLocalId, { state: 'CANCELLED', updatedAtMs: clock.now() });

    // 5. Remaining-only native replace fill accounting across syncBrokerOrdersToLedger AND Path B walkOrder:
    hasNativeReplace = true;
    quotesById.set(
      'opt-A',
      makeQuote({ optionId: 'opt-A', symbol: 'SPY', bidSubCents: 20_000, askSubCents: 20_400, quoteAsOfMs: clock.now() }),
    );
    const partialOrig: BrokerOrder = {
      brokerOrderId: 'brk-r2-part-1',
      refId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-A', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 10,
      processedQuantity: 4,
      remainingQuantity: 6,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'partially_filled',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    placeOptionOrderSpy.mockResolvedValueOnce(partialOrig);
    const subPartial = await engine.submitOrder({
      refId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      intent: makeIntent({ optionId: 'opt-A', action: 'BTO', quantity: 10, limitPriceSubCents: 20_200 }),
    });
    // Native replace scoped to remaining 6 contracts (0 filled on replacement leg yet)
    const replacedRemainingOnly: BrokerOrder = {
      ...partialOrig,
      brokerOrderId: 'brk-r2-part-2',
      quantity: 6,
      processedQuantity: 0,
      remainingQuantity: 6,
      limitPriceSubCents: 20_300,
      state: 'confirmed',
      isReplaceable: false, // next walk will use Path B!
    };
    replaceOptionOrderSpy.mockResolvedValueOnce(replacedRemainingOnly);
    await engine.walkOrder({
      brokerOrderId: 'brk-r2-part-1',
      newLimitPriceSubCents: 20_300,
      ackCollarOverride: false,
    });
    expect(ledger.findOrderById(subPartial.order.id)?.filledQuantity).toBe(4);

    // Path B walk of remaining-only brk-r2-part-2 (qty=6, processed=0, localParent.filled=4):
    // MUST submit replacement for ALL 6 remaining contracts (NOT 6 - 4 = 2!)
    hasNativeReplace = false;
    cancelOptionOrderSpy.mockResolvedValueOnce({
      ...replacedRemainingOnly,
      state: 'cancelled',
      processedQuantity: 0,
      remainingQuantity: 0,
    });
    let pathBSubmittedQty = 0;
    placeOptionOrderSpy.mockImplementationOnce(async (req: { quantity: number; refId: string }) => {
      pathBSubmittedQty = req.quantity;
      return {
        ...replacedRemainingOnly,
        brokerOrderId: 'brk-r2-pathb-3',
        refId: req.refId,
        quantity: req.quantity,
        processedQuantity: 0,
        remainingQuantity: req.quantity,
        limitPriceSubCents: 20_400,
        state: 'confirmed',
      };
    });
    const pathBWalk = await engine.walkOrder({
      brokerOrderId: 'brk-r2-part-2',
      newLimitPriceSubCents: 20_400,
      ackCollarOverride: false,
    });
    expect(pathBWalk.aborted).toBe(false);
    expect(pathBSubmittedQty).toBe(6);

    // syncBrokerOrdersToLedger on a remaining-only native replacement that fills completely (6/6) ->
    // MUST bring local filledQuantity to 10/10 (4 prior + 6 on replacement), NOT stay stuck at 6!
    const syncLocalId = 'ord-r2-sync-rem';
    ledger.insertOrder({
      ...baseLocalOrder,
      id: syncLocalId,
      refId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      brokerOrderId: 'brk-r2-sync-rem',
      optionId: 'opt-SYNC',
      quantity: 10,
      filledQuantity: 6, // 4 prior + 2 already filled on replacement leg
      state: 'PARTIALLY_FILLED',
    });
    engine.syncBrokerOrdersToLedger([
      {
        ...partialOrig,
        brokerOrderId: 'brk-r2-sync-rem',
        quantity: 6,
        processedQuantity: 6,
        remainingQuantity: 0,
        state: 'filled',
      },
    ]);
    const syncedOrder = ledger.findOrderById(syncLocalId)!;
    expect(syncedOrder.state).toBe('FILLED');
    expect(syncedOrder.filledQuantity).toBe(10);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round-3 #1: Panic Flatten interrupting a Path-B cancel-then-replace walk on pending_cancel settles cleanly without 409 CONTRACT_LOCKED', async () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 50, totalRatePerSec: 100 });

    const optionId = 'opt-r3-pathb-flatten';
    const baseQuote = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 22_000,
      markSubCents: 21_000,
      quoteAsOfMs: OPEN_MARKET_NOW_MS,
    });
    let brokerOrders: BrokerOrder[] = [];
    let positions: OptionPosition[] = [
      makePosition({
        optionId,
        accountNumber: 'ACCT-A',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
      }),
    ];

    let cancelReleased!: () => void;
    const cancelPendingPromise = new Promise<void>((resolve) => {
      cancelReleased = resolve;
    });
    let cancelEntered!: () => void;
    const cancelEnteredPromise = new Promise<void>((resolve) => {
      cancelEntered = resolve;
    });

    // Broker state progression for resting order brk-r3-orig:
    // Poll 1 (walk recovery): pending_cancel -> must stay CANCEL_REQUESTED (NOT NEEDS_MANUAL_INTERVENTION!)
    // Poll 2+ (flatten wait loop): cancelled -> flatten acquires lock & submits STC!
    let getOrdersCallsAfterCancel = 0;
    let cancelCalled = false;

    const mcpClient = {
      getTransportState: () => 'READY',
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false }), // Force Path-B cancel-then-replace
      getOptionQuotes: vi.fn(async () => [{ ...baseQuote, quoteAsOfMs: clock.now() }]),
      getOptionPositions: vi.fn(async () => positions),
      getOptionOrders: vi.fn(async () => {
        if (cancelCalled) {
          getOrdersCallsAfterCancel += 1;
          const nextState = getOrdersCallsAfterCancel === 1 ? 'pending_cancel' : 'cancelled';
          brokerOrders = brokerOrders.map((o) =>
            o.brokerOrderId === 'brk-r3-orig'
              ? {
                  ...o,
                  state: nextState,
                  remainingQuantity: nextState === 'cancelled' ? 0 : o.remainingQuantity,
                  updatedAtMs: clock.now(),
                }
              : o,
          );
          if (nextState === 'cancelled') {
            positions = positions.map((p) => ({ ...p, availableQty: 2, workingCloseQty: 0 }));
          }
        }
        return brokerOrders;
      }),
      placeOptionOrder: vi.fn(async (req: { refId: string; quantity: number; limitPriceSubCents: number }) => {
        const isFirst = brokerOrders.length === 0;
        const created: BrokerOrder = {
          brokerOrderId: isFirst ? 'brk-r3-orig' : 'brk-r3-flatten-exit',
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPY',
          legs: [{ optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
          isMultiLeg: false,
          quantity: req.quantity,
          processedQuantity: isFirst ? 0 : req.quantity,
          remainingQuantity: isFirst ? req.quantity : 0,
          limitPriceSubCents: req.limitPriceSubCents,
          orderType: 'limit',
          timeInForce: 'gfd',
          state: isFirst ? 'confirmed' : 'filled',
          isReplaceable: false,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [...brokerOrders, created];
        return created;
      }),
      cancelOptionOrder: vi.fn(async (brokerOrderId: string) => {
        cancelCalled = true;
        cancelEntered();
        await cancelPendingPromise;
        return { cancelled: true as const, brokerOrderId };
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'option_level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 1_000_000,
        cashCents: 4_000_000,
        buyingPowerCents: 10_000_000,
        optionsBuyingPowerCents: 10_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...baseQuote, quoteAsOfMs: clock.now() }),
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
      upsertQuote: () => {},
    };

    const toasts: ToastPayload[] = [];
    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      rateGovernor,
      sagaPollDelayMs: 50,
      onToast: (t) => toasts.push(t),
    });

    // 1. Place initial resting STC order
    const initSubmit = await engine.submitOrder({
      refId: '11111111-1111-4111-8111-111111111111',
      intent: makeIntent({
        optionId,
        action: 'STC',
        quantity: 2,
        limitPriceSubCents: 21_500,
      }),
    });
    expect(initSubmit.order.state).toBe('ACCEPTED_WORKING');

    // 2. Start Path-B cancel-then-replace walk and pause inside cancelOptionOrder
    const walkPromise = engine.walkOrder({
      brokerOrderId: 'brk-r3-orig',
      newLimitPriceSubCents: 21_000,
      ackCollarOverride: false,
    });
    await cancelEnteredPromise;

    // 3. Trigger Panic Flatten while Path-B walk is mid-cancel, then release broker cancel
    const flattenPromise = engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId,
      aggressionTicks: 0,
    });
    await Promise.resolve();
    cancelReleased();

    // Advance FakeClock deterministically until both walk and flatten settle
    let walkSettled = false;
    let flattenSettled = false;
    let flattenResult: Awaited<ReturnType<ExecutionEngine['flattenPosition']>> | undefined;
    let flattenError: unknown = null;
    walkPromise.finally(() => {
      walkSettled = true;
    });
    flattenPromise.then(
      (r) => {
        flattenResult = r;
        flattenSettled = true;
      },
      (e) => {
        flattenError = e;
        flattenSettled = true;
      },
    );

    for (let tick = 0; tick < 30 && (!walkSettled || !flattenSettled); tick++) {
      await new Promise<void>((r) => setImmediate(r));
      if (clock.pendingCount() > 0) {
        await clock.advance(50);
      }
    }

    const walkRes = await walkPromise;
    expect(walkRes.aborted).toBe(true);
    expect(flattenError).toBeNull();
    expect(flattenResult).toBeDefined();
    expect(flattenResult!.haltedForManual).toBe(false);
    expect(flattenResult!.order?.brokerOrderId).toBe('brk-r3-flatten-exit');
    expect(flattenResult!.order?.state).toBe('FILLED');
    // Original order settled to CANCELLED without ever falsely escalating to NEEDS_MANUAL_INTERVENTION
    expect(ledger.findOrderById(initSubmit.order.id)?.state).toBe('CANCELLED');
    expect(toasts.some((t) => /Manual Intervention Needed/i.test(t.title))).toBe(false);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round-3 #2: SMART chase accurately warns NO resting order remains after Path-B cancel + rejected replacement AND when market fallback is disabled after cancel', async () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 50, totalRatePerSec: 100 });

    const optionIdA = 'opt-r3-chase-pathb-reject';
    const optionIdB = 'opt-r3-chase-mkt-disabled';
    const quotesById = new Map<string, OptionContractQuote>([
      [
        optionIdA,
        makeQuote({
          optionId: optionIdA,
          bidSubCents: 20_000,
          askSubCents: 22_000,
          markSubCents: 21_000,
          quoteAsOfMs: OPEN_MARKET_NOW_MS,
        }),
      ],
      [
        optionIdB,
        makeQuote({
          optionId: optionIdB,
          bidSubCents: 20_000,
          askSubCents: 22_000,
          markSubCents: 21_000,
          quoteAsOfMs: OPEN_MARKET_NOW_MS,
        }),
      ],
    ]);

    let brokerOrders: BrokerOrder[] = [];
    // Position for optionIdA stays stuck at availableQty=0 even after cancel (simulating broker lag > 4 polls)
    // so replacement STC submitOrder throws GuardRejectedError (EXCEEDS_AVAILABLE_LONG_QTY) AFTER cancelling old order!
    let positions: OptionPosition[] = [
      makePosition({
        optionId: optionIdA,
        accountNumber: 'ACCT-A',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
      }),
      makePosition({
        optionId: optionIdB,
        accountNumber: 'ACCT-A',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
      }),
    ];

    let orderSeq = 0;
    let disableMarketOrdersOnCancelB = false;

    const mcpClient = {
      getTransportState: () => 'READY',
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false }), // Force Path-B cancel-then-replace
      getOptionQuotes: vi.fn(async (ids: string[]) =>
        ids.map((id) => ({ ...(quotesById.get(id) ?? makeQuote({ optionId: id })), quoteAsOfMs: clock.now() })),
      ),
      getOptionPositions: vi.fn(async () => positions),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionOrderById: vi.fn(async (brokerOrderId: string) =>
        brokerOrders.find((o) => o.brokerOrderId === brokerOrderId) ?? null,
      ),
      placeOptionOrder: vi.fn(
        async (req: { optionId: string; refId: string; quantity: number; limitPriceSubCents: number }) => {
          orderSeq += 1;
          const created: BrokerOrder = {
            brokerOrderId: `brk-r3-chase-${orderSeq}`,
            refId: req.refId,
            accountNumber: 'ACCT-A',
            chainSymbol: 'SPY',
            legs: [{ optionId: req.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
            isMultiLeg: false,
            quantity: req.quantity,
            processedQuantity: 0,
            remainingQuantity: req.quantity,
            limitPriceSubCents: req.limitPriceSubCents,
            orderType: 'limit',
            timeInForce: 'gfd',
            state: 'confirmed',
            isReplaceable: false,
            createdAtMs: clock.now(),
            updatedAtMs: clock.now(),
          };
          brokerOrders = [...brokerOrders, created];
          return created;
        },
      ),
      cancelOptionOrder: vi.fn(async (brokerOrderId: string) => {
        const target = brokerOrders.find((o) => o.brokerOrderId === brokerOrderId)!;
        const cancelled: BrokerOrder = {
          ...target,
          state: 'cancelled',
          remainingQuantity: 0,
          updatedAtMs: clock.now(),
        };
        brokerOrders = brokerOrders.map((o) => (o.brokerOrderId === brokerOrderId ? cancelled : o));
        if (target.legs[0]?.optionId === optionIdB && disableMarketOrdersOnCancelB) {
          // Trader disables allowMarketOrders right as the resting limit order cancels!
          ledger.saveRiskPolicy({ ...ledger.getRiskPolicy(), allowMarketOrders: false }, clock.now());
          positions = positions.map((p) =>
            p.optionId === optionIdB ? { ...p, availableQty: 2, workingCloseQty: 0 } : p,
          );
        }
        // Notice for optionIdA: positions remains availableQty=0 / workingCloseQty=2 (broker lag > 4 polls)
        // so replacement submitOrder throws GuardRejectedError AFTER cancelling the old order!
        return cancelled;
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'option_level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 1_000_000,
        cashCents: 4_000_000,
        buyingPowerCents: 10_000_000,
        optionsBuyingPowerCents: 10_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: (id) => {
        const q = quotesById.get(id);
        return q ? { ...q, quoteAsOfMs: clock.now() } : null;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
      upsertQuote: () => {},
    };

    const toasts: ToastPayload[] = [];
    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      rateGovernor,
      sagaPollDelayMs: 50,
      onToast: (t) => toasts.push(t),
    });

    // --- Branch A: Path-B walk cancels old order, replacement submitOrder throws GuardRejectedError ---
    await engine.submitOrder({
      refId: '22222222-2222-4222-8222-222222222221',
      intent: makeIntent({
        optionId: optionIdA,
        action: 'STC',
        orderType: 'smart_chase',
        quantity: 2,
        limitPriceSubCents: 0,
        smartMaxSteps: 2,
        smartStepIntervalMs: 200,
        smartFallbackToMarket: false,
      }),
    });

    for (let i = 0; i < 40; i++) {
      await new Promise<void>((r) => setImmediate(r));
      if (clock.pendingCount() > 0) {
        await clock.advance(100);
      }
    }

    const chaseFailedToast = toasts.find((t) => /SMART Chase Failed/i.test(t.title));
    expect(chaseFailedToast).toBeDefined();
    expect(chaseFailedToast!.detail).toMatch(
      /Previous order was cancelled and replacement was rejected — NO resting order remains on broker book/i,
    );
    expect(chaseFailedToast!.detail).not.toContain('Resting order remains on broker book');

    // --- Branch B: Market fallback cancels resting limit, then allowMarketOrders is disabled before submit ---
    toasts.length = 0;
    disableMarketOrdersOnCancelB = true;
    await engine.submitOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: makeIntent({
        optionId: optionIdB,
        action: 'STC',
        orderType: 'smart_chase',
        quantity: 2,
        limitPriceSubCents: 0,
        smartMaxSteps: 1, // Single touch step, then proceeds straight to market fallback
        smartStepIntervalMs: 200,
        smartFallbackToMarket: true,
      }),
    });

    for (let i = 0; i < 40; i++) {
      await new Promise<void>((r) => setImmediate(r));
      if (clock.pendingCount() > 0) {
        await clock.advance(100);
      }
    }

    const fallbackAbortedToast = toasts.find((t) => /SMART Market Fallback Aborted/i.test(t.title));
    expect(fallbackAbortedToast).toBeDefined();
    expect(fallbackAbortedToast!.level).toBe('warning');
    expect(fallbackAbortedToast!.detail).toMatch(/NO resting order remains on broker book/i);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round-3 xreview follow-up: Path-B walk deterministic broker reject returns aborted=true and SMART chase reports accurate status on broker reject & CANCEL_TIMEOUT', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 17, 15, 30, 0));
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(
      {
        ...ledger.getRiskPolicy(),
        mode: 'LIVE',
        allowMarketOrders: true,
        maxNotionalPctOfNetLiq: 100,
        maxPctOfOptionsBp: 100,
        maxDailyGrossNotionalPctOfNetLiq: 1000,
      },
      clock.now(),
    );
    const rateGovernor = new RateGovernor({ clock });
    const toasts: Array<{ level: string; title: string; detail?: string }> = [];

    const quote = makeQuote({
      optionId: 'opt-r3-f1',
      expirationDate: '2026-12-18',
      bidSubCents: 20_000,
      askSubCents: 22_000,
      markSubCents: 21_000,
      quoteAsOfMs: clock.now(),
    });
    let brokerOrders: BrokerOrder[] = [
      {
        brokerOrderId: 'brk-r3-walk-1',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-r3-f1', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: 21_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      },
    ];

    let rejectNextPlace = true;
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([['opt-r3-f1', { ...quote, quoteAsOfMs: clock.now() }]])),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionOrderById: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
      getOptionPositions: vi.fn(async () => []),
      cancelOptionOrder: vi.fn(async (id: string) => {
        const cur = brokerOrders.find((o) => o.brokerOrderId === id);
        if (cur && id === 'brk-r3-timeout') {
          // Stays pending_cancelled forever -> triggers CANCEL_TIMEOUT!
          cur.state = 'pending_cancelled';
          return { cancelled: true, order: { ...cur } };
        }
        const cancelledOrder: BrokerOrder = {
          ...(cur ?? brokerOrders[0]!),
          brokerOrderId: id,
          state: 'cancelled',
          remainingQuantity: 0,
          updatedAtMs: clock.now(),
        };
        brokerOrders = brokerOrders.map((o) => (o.brokerOrderId === id ? cancelledOrder : o));
        return { cancelled: true, order: cancelledOrder };
      }),
      placeOptionOrder: vi.fn(async () => {
        if (rejectNextPlace) {
          throw new McpToolError('place_option_order', 'Insufficient buying power at broker', {
            isDeterministicReject: true,
          });
        }
        const resting: BrokerOrder = {
          brokerOrderId: 'brk-r3-timeout',
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPY',
          legs: [{ optionId: 'opt-r3-f1', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
          isMultiLeg: false,
          quantity: 1,
          processedQuantity: 0,
          remainingQuantity: 1,
          limitPriceSubCents: 21_000,
          orderType: 'limit',
          timeInForce: 'gfd',
          state: 'confirmed',
          isReplaceable: false,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [resting];
        return resting;
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'option_level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_00,
        equityValueCents: 10_000_00,
        optionsValueCents: 0,
        cashCents: 10_000_00,
        buyingPowerCents: 10_000_00,
        optionsBuyingPowerCents: 10_000_00,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 25,
      onToast: (t) => toasts.push(t),
    });

    // 1. Path-B walk where replacement is deterministically rejected by broker -> aborted: true, saga FAILED
    const walkRes = await engine.walkOrder({
      brokerOrderId: 'brk-r3-walk-1',
      newLimitPriceSubCents: 21_500,
      ackCollarOverride: false,
    });
    expect(walkRes.aborted).toBe(true);
    expect(walkRes.order?.state).toBe('REJECTED');
    expect(walkRes.reason).toMatch(/Original order was cancelled.*NO resting order remains/i);

    // 2. SMART market fallback CANCEL_TIMEOUT must NOT falsely claim "NO resting order remains"
    toasts.length = 0;
    rejectNextPlace = false;
    await engine.submitOrder({
      refId: '33333333-3333-4333-8333-333333333333',
      intent: makeIntent({
        optionId: 'opt-r3-f1',
        expirationDate: '2026-12-18',
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 22_000,
        smartMaxSteps: 1,
        smartStepIntervalMs: 200,
        smartFallbackToMarket: true,
      }),
    });
    for (let i = 0; i < 80; i++) {
      await new Promise<void>((r) => setImmediate(r));
      if (clock.pendingCount() > 0) {
        await clock.advance(100);
      }
    }
    const timeoutToast = toasts.find((t) => /SMART Chase Failed/i.test(t.title));
    expect(timeoutToast).toBeDefined();
    expect(timeoutToast!.detail).not.toMatch(/NO resting order remains/i);
    expect(timeoutToast!.detail).toMatch(/may still be working|unconfirmed/i);

    rateGovernor.dispose();
    ledger.close();
  });

  it('SMART quant pricing: wide-spread patient open caps Step 1 at <=65% and places Step 2 at HFR, while close/fast jumps to HFR; live walk uses live HFR + imbalance', () => {
    const spxTicks = { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 };

    // Wide 10-tick SPX ($36.00 x $37.00) with aggressive RH high_fill_rate_buy = $36.90 AND heavy bid imbalance:
    // Patient 3-step opening BTO must NOT concede >65% on Step 1 even with imbalance — tests $36.60 -> $36.90 (HFR) -> $37.00!
    const patientOpen = buildSmartChaseLadder('buy', 360_000, 370_000, spxTicks, 3, {
      positionEffect: 'open',
      smartFastPace: false,
      highFillRateBuySubCents: 369_000,
      bidSize: 100,
      askSize: 10,
    });
    expect(patientOpen).toEqual([366_000, 369_000, 370_000]);

    // Closing BTC or fastPace jumps straight to HFR ($36.90 -> $37.00) for instant 1-RTT fill!
    const urgentClose = buildSmartChaseLadder('buy', 360_000, 370_000, spxTicks, 3, {
      positionEffect: 'close',
      smartFastPace: false,
      highFillRateBuySubCents: 369_000,
    });
    expect(urgentClose).toEqual([369_000, 370_000]);

    // Live intermediate walk step uses HFR ($37.40) even when HFR < blind progressive midpoint ($37.50)
    // and never overpays past HFR ($36.00 x $38.00, resting $37.30, HFR $37.40 -> $37.40, NOT $37.50)!
    const liveWalkHfrBelowProgressive = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 360_000,
      liveAskSubCents: 380_000,
      minTicks: spxTicks,
      initialTouchSubCents: 380_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 373_000,
      liveHighFillRateBuySubCents: 374_000,
      liveBidSize: 50,
      liveAskSize: 50,
    });
    expect(liveWalkHfrBelowProgressive).toBe(374_000);

    // Live intermediate walk imbalance nudge MUST stay strictly inside touch (<= $36.90, never $37.00 ask)
    const liveWalkImbalanceCapped = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 360_000,
      liveAskSubCents: 370_000,
      minTicks: spxTicks,
      initialTouchSubCents: 370_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 366_000,
      liveHighFillRateBuySubCents: 369_000,
      liveBidSize: 100,
      liveAskSize: 10,
    });
    expect(liveWalkImbalanceCapped).toBe(369_000);
  });

  it('SPX SMART order during Morning GTH and Curb routes with regular_curb_hours, runs live auto-walk, and suppresses market fallback', async () => {
    const sessions = [
      {
        name: 'Morning GTH (Thu 08:50 ET)',
        nowMs: Date.UTC(2026, 11, 17, 13, 50, 0),
        refId: '44444444-4444-4444-8444-444444444441',
      },
      {
        name: 'Curb (Thu 16:25 ET, next-day expiry)',
        nowMs: Date.UTC(2026, 11, 17, 21, 25, 0),
        refId: '44444444-4444-4444-8444-444444444442',
      },
    ];

    for (const session of sessions) {
      const gthClock = new FakeClock(session.nowMs);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(
        { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true },
        gthClock.now(),
      );
      const rateGovernor = new RateGovernor({ clock: gthClock });
      const toasts: ToastPayload[] = [];

      const quote = makeQuote({
        optionId: 'opt-gth-spx',
        symbol: 'SPX',
        expirationDate: '2026-12-18',
        strikeSubCents: 60_000_000,
        bidSubCents: 11_000,
        askSubCents: 12_400,
        markSubCents: 11_700,
        quoteAsOfMs: gthClock.now(),
      });
      let brokerOrders: BrokerOrder[] = [];
      let replaceSeq = 0;

      const placeSpy = vi.fn(
        async (req: {
          refId: string;
          orderType?: string;
          limitPriceDecimal?: string;
          marketHours?: string;
        }) => {
          const limitSubCents = req.limitPriceDecimal
            ? Math.round(Number(req.limitPriceDecimal) * 10_000)
            : 11_700;
          const ord: BrokerOrder = {
            brokerOrderId: 'brk-gth-spx-1',
            refId: req.refId,
            accountNumber: 'ACCT-A',
            chainSymbol: 'SPX',
            direction: 'debit',
            quantity: 1,
            processedQuantity: 0,
            remainingQuantity: 1,
            limitPriceSubCents: limitSubCents,
            averageFillPriceSubCents: null,
            state: 'confirmed',
            isMultiLeg: false,
            orderType: req.orderType === 'market' ? 'market' : 'limit',
            timeInForce: 'gfd',
            isReplaceable: true,
            createdAtMs: gthClock.now(),
            updatedAtMs: gthClock.now(),
            legs: [
              {
                optionId: 'opt-gth-spx',
                side: 'buy',
                positionEffect: 'open',
                ratioQuantity: 1,
                strikeSubCents: 60_000_000,
                expirationDate: '2026-12-18',
                optionType: 'call',
              },
            ],
          };
          brokerOrders = [ord];
          return ord;
        },
      );
      const replaceSpy = vi.fn(
        async (req: { brokerOrderId: string; limitPriceDecimal: string; quantity?: number }) => {
          replaceSeq += 1;
          const prev = brokerOrders[0]!;
          const nextOrd: BrokerOrder = {
            ...prev,
            brokerOrderId: `brk-gth-spx-rep-${replaceSeq}`,
            limitPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
            updatedAtMs: gthClock.now(),
          };
          brokerOrders = [nextOrd];
          return nextOrd;
        },
      );
      const cancelSpy = vi.fn();

      const mcpClient = {
        getTransportState: () => 'READY' as const,
        getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
        getOptionQuotes: vi.fn(
          async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: gthClock.now() }]]),
        ),
        placeOptionOrder: placeSpy,
        replaceOptionOrder: replaceSpy,
        cancelOptionOrder: cancelSpy,
        getOptionOrders: vi.fn(async () => brokerOrders),
        getOptionOrder: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
      } as unknown as OfficialRobinhoodMcpClient;

      const stateProvider: BrokerStateProvider = {
        getAccounts: () => [
          {
            accountNumber: 'ACCT-A',
            type: 'margin',
            brokerageAccountType: 'individual',
            agenticAllowed: true,
            optionLevel: 'level_3',
            state: 'active',
          },
        ],
        getActiveAccountNumber: () => 'ACCT-A',
        getPortfolio: () => ({
          accountNumber: 'ACCT-A',
          totalValueCents: 5_000_000,
          equityValueCents: 5_000_000,
          optionsValueCents: 0,
          cashCents: 5_000_000,
          buyingPowerCents: 5_000_000,
          optionsBuyingPowerCents: 5_000_000,
          dayPnlCents: 0,
          dayPnlPct: 0,
          asOfMs: gthClock.now(),
        }),
        getOptionPositions: () => [],
        getBrokerOrders: () => brokerOrders,
        getQuote: () => ({ ...quote, quoteAsOfMs: gthClock.now() }),
        upsertQuote: () => {},
        updateBrokerOrders: (orders) => {
          brokerOrders = orders;
        },
        updateOptionPositions: () => {},
      };

      const engine = new ExecutionEngine({
        ledger,
        mcpClient,
        stateProvider,
        rateGovernor,
        clock: gthClock,
        ignoreMarketClosed: false,
        onToast: (t) => toasts.push(t),
      });

      const res = await engine.submitOrder({
        refId: session.refId,
        intent: makeIntent({
          optionId: 'opt-gth-spx',
          symbol: 'SPX',
          strikeSubCents: 60_000_000,
          expirationDate: '2026-12-18',
          action: 'BTO',
          orderType: 'smart_chase',
          quantity: 1,
          limitPriceSubCents: 11_700,
          smartFallbackToMarket: true,
          smartStepIntervalMs: 250,
          ackWideSpread: true,
        }),
      });

      expect(res.evaluation.allowed, session.name).toBe(true);
      expect(res.order.state, session.name).toBe('ACCEPTED_WORKING');
      expect(placeSpy, session.name).toHaveBeenCalledTimes(1);
      expect(placeSpy.mock.calls[0]?.[0]?.marketHours, session.name).toBe('regular_curb_hours');
      expect(
        toasts.some((t) => /WORKING/i.test(t.title) && /GTH\/Curb Live/i.test(t.detail ?? '')),
        session.name,
      ).toBe(true);

      // Advance fake clock through all SMART chase intervals + past where market fallback would have fired
      for (let i = 0; i < 12; i++) {
        await new Promise<void>((r) => setImmediate(r));
        await gthClock.advance(300);
      }

      // Live SMART auto-walk MUST have stepped the resting limit order via replaceOptionOrder
      expect(replaceSpy, session.name).toHaveBeenCalled();
      // Market fallback MUST be suppressed during GTH/Curb (no cancel-then-market-order!)
      expect(placeSpy, session.name).toHaveBeenCalledTimes(1);
      expect(cancelSpy, session.name).not.toHaveBeenCalled();
      expect(brokerOrders[0]?.orderType, session.name).toBe('limit');

      rateGovernor.dispose();
      ledger.close();
    }
  });

  it('SPX Path-B SMART walk and flattenPosition during Curb route with regular_curb_hours', async () => {
    // Thu 2026-12-17 16:25 ET (Cboe Curb)
    const curbClock = new FakeClock(Date.UTC(2026, 11, 17, 21, 25, 0));
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, curbClock.now());
    const rateGovernor = new RateGovernor({ clock: curbClock });

    const quote = makeQuote({
      optionId: 'opt-curb-spx',
      symbol: 'SPX',
      expirationDate: '2026-12-18',
      strikeSubCents: 60_000_000,
      bidSubCents: 11_000,
      askSubCents: 12_400,
      markSubCents: 11_700,
      quoteAsOfMs: curbClock.now(),
    });
    let brokerOrders: BrokerOrder[] = [];
    let positions: OptionPosition[] = [];
    let placeSeq = 0;

    const placeSpy = vi.fn(
      async (req: {
        refId: string;
        side: 'buy' | 'sell';
        positionEffect: 'open' | 'close';
        limitPriceDecimal?: string;
        marketHours?: string;
      }) => {
        placeSeq += 1;
        const limitSubCents = req.limitPriceDecimal
          ? Math.round(Number(req.limitPriceDecimal) * 10_000)
          : 11_700;
        const ord: BrokerOrder = {
          brokerOrderId: `brk-curb-pathb-${placeSeq}`,
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPX',
          direction: req.side === 'buy' ? 'debit' : 'credit',
          quantity: 1,
          processedQuantity: req.positionEffect === 'close' ? 1 : 0,
          remainingQuantity: req.positionEffect === 'close' ? 0 : 1,
          limitPriceSubCents: limitSubCents,
          averageFillPriceSubCents: req.positionEffect === 'close' ? limitSubCents : null,
          state: req.positionEffect === 'close' ? 'filled' : 'confirmed',
          isMultiLeg: false,
          orderType: 'limit',
          timeInForce: 'gfd',
          isReplaceable: false, // force Path-B cancel-then-replace!
          createdAtMs: curbClock.now(),
          updatedAtMs: curbClock.now(),
          legs: [
            {
              optionId: 'opt-curb-spx',
              side: req.side,
              positionEffect: req.positionEffect,
              ratioQuantity: 1,
              strikeSubCents: 60_000_000,
              expirationDate: '2026-12-18',
              optionType: 'call',
            },
          ],
        };
        brokerOrders = [ord, ...brokerOrders.filter((o) => o.brokerOrderId !== ord.brokerOrderId)];
        return ord;
      },
    );
    const cancelSpy = vi.fn(async (brokerOrderId: string) => {
      brokerOrders = brokerOrders.map((o) =>
        o.brokerOrderId === brokerOrderId ? { ...o, state: 'cancelled', remainingQuantity: 0 } : o,
      );
      return brokerOrders.find((o) => o.brokerOrderId === brokerOrderId)!;
    });

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(
        async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: curbClock.now() }]]),
      ),
      placeOptionOrder: placeSpy,
      cancelOptionOrder: cancelSpy,
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionOrder: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
      getOptionPositions: vi.fn(async () => positions),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: curbClock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: curbClock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock: curbClock,
      ignoreMarketClosed: false,
    });

    await engine.submitOrder({
      refId: '55555555-5555-4555-8555-555555555551',
      intent: makeIntent({
        optionId: 'opt-curb-spx',
        symbol: 'SPX',
        strikeSubCents: 60_000_000,
        expirationDate: '2026-12-18',
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 11_700,
        smartStepIntervalMs: 250,
        ackWideSpread: true,
      }),
    });

    // Advance fake clock to trigger Path-B cancel-then-replace steps
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await curbClock.advance(300);
    }

    // Both initial submit AND Path-B replacement(s) must route with regular_curb_hours
    expect(placeSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of placeSpy.mock.calls) {
      expect(call[0]?.marketHours).toBe('regular_curb_hours');
    }

    // Now test flattenPosition during Curb on a held long SPX position (with resting open order still on book)
    positions = [
      {
        optionId: 'opt-curb-spx',
        chainId: 'chain-spx',
        accountNumber: 'ACCT-A',
        symbol: 'SPX',
        strikeSubCents: 60_000_000,
        expirationDate: '2026-12-18',
        optionType: 'call',
        positionType: 'long',
        quantity: 1,
        availableQty: 1,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingExerciseQty: 0,
        averageCostPerShareSubCents: 11_700,
        multiplier: 100,
        minTicks: PENNY_MIN_TICKS,
        bidSubCents: 11_000,
        askSubCents: 12_400,
        markSubCents: 11_700,
        lastTradeSubCents: 11_700,
        priorCloseSubCents: 11_000,
        unrealizedPnlCents: 0,
        unrealizedPnlPct: 0,
        marketValueCents: 117_000,
        quoteAsOfMs: curbClock.now(),
        dte: 1,
        tradable: true,
      },
    ];
    placeSpy.mockClear();

    const flatRes = await engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-curb-spx',
      aggressionTicks: 1,
    });
    expect(flatRes.alreadyFlat).toBe(false);
    expect(flatRes.qtyClosed).toBe(1);
    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(placeSpy.mock.calls[0]?.[0]?.marketHours).toBe('regular_curb_hours');

    rateGovernor.dispose();
    ledger.close();
  });

  it('SPY SMART order during Pre-Market (Thu 08:50 ET) is rejected with GuardRejectedError (MARKET_CLOSED)', async () => {
    // Thu 2026-12-17 08:50 ET (Pre-Market — SPY is NOT GTH-eligible)
    const preMarketClock = new FakeClock(Date.UTC(2026, 11, 17, 13, 50, 0));
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, preMarketClock.now());
    const rateGovernor = new RateGovernor({ clock: preMarketClock });

    const quote = makeQuote({
      optionId: 'opt-premarket-spy',
      symbol: 'SPY',
      expirationDate: '2026-12-18',
      bidSubCents: 11_000,
      askSubCents: 12_400,
      markSubCents: 11_700,
      quoteAsOfMs: preMarketClock.now(),
    });
    const placeSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(
        async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: preMarketClock.now() }]]),
      ),
      placeOptionOrder: placeSpy,
      getOptionOrders: vi.fn(async () => []),
      getOptionOrder: vi.fn(async () => null),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: preMarketClock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => [],
      getQuote: () => ({ ...quote, quoteAsOfMs: preMarketClock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock: preMarketClock,
      ignoreMarketClosed: false,
    });

    let caughtErr: unknown = null;
    try {
      await engine.submitOrder({
        refId: '44444444-4444-4444-8444-444444444444',
        intent: makeIntent({
          optionId: 'opt-premarket-spy',
          symbol: 'SPY',
          expirationDate: '2026-12-18',
          action: 'BTO',
          orderType: 'smart_chase',
          quantity: 1,
          limitPriceSubCents: 11_700,
        }),
      });
    } catch (err) {
      caughtErr = err;
    }

    expect(caughtErr).toBeInstanceOf(GuardRejectedError);
    const guardErr = caughtErr as GuardRejectedError;
    expect(guardErr.evaluation.allowed).toBe(false);
    expect(
      guardErr.evaluation.checks.some(
        (c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED && !c.allowed && c.severity === 'BLOCK',
      ),
    ).toBe(true);
    expect(placeSpy).not.toHaveBeenCalled();

    rateGovernor.dispose();
    ledger.close();
  });

  it('flattenPosition distinguishes lagged already-filled close (alreadyFlat:true) from collateral-encumbered open contracts (haltedForManual:true)', async () => {
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, OPEN_MARKET_NOW_MS);
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const rateGovernor = new RateGovernor();

    const makePos = (overrides: Partial<OptionPosition> = {}): OptionPosition => ({
      optionId: 'opt-enc-1',
      chainId: 'chain-spy',
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strikeSubCents: 6_000_000,
      expirationDate: '2026-12-18',
      optionType: 'call',
      positionType: 'long',
      quantity: 5,
      availableQty: 0,
      workingCloseQty: 5,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
      averageCostPerShareSubCents: 20_000,
      multiplier: 100,
      minTicks: PENNY_MIN_TICKS,
      bidSubCents: 21_000,
      askSubCents: 21_200,
      markSubCents: 21_100,
      lastTradeSubCents: 21_100,
      priorCloseSubCents: 20_000,
      unrealizedPnlCents: 55_000,
      unrealizedPnlPct: 5.5,
      marketValueCents: 1_055_000,
      quoteAsOfMs: OPEN_MARKET_NOW_MS,
      dte: 1,
      tradable: true,
      ...overrides,
    });

    const restingCloseOrder: BrokerOrder = {
      brokerOrderId: 'ord-close-lag-1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      state: 'confirmed',
      limitPriceSubCents: 21_100,
      orderType: 'limit',
      timeInForce: 'gfd',
      quantity: 5,
      processedQuantity: 0,
      remainingQuantity: 5,
      isMultiLeg: false,
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
      legs: [
        {
          optionId: 'opt-enc-1',
          side: 'sell',
          positionEffect: 'close',
          optionType: 'call',
          strikeSubCents: 6_000_000,
          expirationDate: '2026-12-18',
          ratioQuantity: 1,
        },
      ],
    };

    const filledCloseOrder: BrokerOrder = {
      ...restingCloseOrder,
      state: 'filled',
      processedQuantity: 5,
      remainingQuantity: 0,
    };

    const quote = makeQuote({
      optionId: 'opt-enc-1',
      bidSubCents: 21_000,
      askSubCents: 21_200,
      markSubCents: 21_100,
      quoteAsOfMs: OPEN_MARKET_NOW_MS,
    });

    // Case A: Resting sell-to-close fills during cancel while broker position lags at qty=5 across all 4 polls -> alreadyFlat: true (NOT haltedForManual!)
    let currentPositions: OptionPosition[] = [makePos()];
    let currentOrders: BrokerOrder[] = [restingCloseOrder];
    const placeSpy = vi.fn();

    let cancelAttempted = false;
    const mcpClientA = {
      getTransportState: () => 'READY' as const,
      getOptionQuotes: vi.fn(async () => new Map([['opt-enc-1', quote]])),
      getOptionOrders: vi.fn(async () => [cancelAttempted ? filledCloseOrder : restingCloseOrder]),
      getOptionOrder: vi.fn(async () => (cancelAttempted ? filledCloseOrder : restingCloseOrder)),
      cancelOptionOrder: vi.fn(async () => {
        cancelAttempted = true;
        return { cancelled: false };
      }),
      getOptionPositions: vi.fn(async () => [makePos()]), // lags at qty=5 through all 4 polls!
      placeOptionOrder: placeSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProviderA: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => currentPositions,
      getBrokerOrders: () => currentOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        currentOrders = orders;
      },
      updateOptionPositions: (pos) => {
        currentPositions = pos;
      },
    };

    const engineA = new ExecutionEngine({
      ledger,
      mcpClient: mcpClientA,
      stateProvider: stateProviderA,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    const flatPromiseA = engineA.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-enc-1',
      aggressionTicks: 1,
    });
    for (let i = 0; i < 6; i++) {
      await clock.advance(350);
    }
    const resA = await flatPromiseA;
    expect(resA.alreadyFlat).toBe(true);
    expect(resA.haltedForManual).toBe(false);
    expect(placeSpy).not.toHaveBeenCalled();

    // Case B: Position has collateralHeldQty === quantity (no working orders, unencumbered === 0) -> haltedForManual: true (NOT alreadyFlat!)
    const encumberedPos = makePos({
      optionId: 'opt-enc-2',
      quantity: 5,
      availableQty: 0,
      workingCloseQty: 0,
      collateralHeldQty: 5,
    });
    const quoteB = makeQuote({
      optionId: 'opt-enc-2',
      bidSubCents: 21_000,
      askSubCents: 21_200,
      markSubCents: 21_100,
      quoteAsOfMs: OPEN_MARKET_NOW_MS,
    });
    let posB: OptionPosition[] = [encumberedPos];
    const mcpClientB = {
      getTransportState: () => 'READY' as const,
      getOptionQuotes: vi.fn(async () => new Map([['opt-enc-2', quoteB]])),
      getOptionOrders: vi.fn(async () => []),
      getOptionOrder: vi.fn(async () => null),
      getOptionPositions: vi.fn(async () => [encumberedPos]),
      placeOptionOrder: placeSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProviderB: BrokerStateProvider = {
      ...stateProviderA,
      getOptionPositions: () => posB,
      getBrokerOrders: () => [],
      getQuote: () => quoteB,
      updateOptionPositions: (pos) => {
        posB = pos;
      },
    };

    const engineB = new ExecutionEngine({
      ledger,
      mcpClient: mcpClientB,
      stateProvider: stateProviderB,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    const resB = await engineB.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: 'opt-enc-2',
      aggressionTicks: 1,
    });
    expect(resB.alreadyFlat).toBe(false);
    expect(resB.haltedForManual).toBe(true);
    expect(resB.reason).toMatch(/collateral|pending exercise/i);
    expect(placeSpy).not.toHaveBeenCalled();

    rateGovernor.dispose();
    ledger.close();
  });

  it('computeAdaptiveSmartDwellMs adapts automatically to side, spread ticks, step index, live RTT, and token headroom while honoring explicit overrides', () => {
    // Explicit override always honored verbatim
    expect(
      computeAdaptiveSmartDwellMs({
        explicitIntervalMs: 250,
        positionEffect: 'open',
        spreadTicks: 12,
        stepIndex: 0,
        brokerRttEwmaMs: 900,
        availableTotalTokens: 0,
      }),
    ).toBe(250);

    // Exits stay fast regardless of wide spread
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'close',
        spreadTicks: 12,
        stepIndex: 0,
      }),
    ).toBe(250);
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'close',
        spreadTicks: 12,
        stepIndex: 1,
      }),
    ).toBe(200);
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'close',
        spreadTicks: 12,
        stepIndex: 0,
        smartFastPace: true,
      }),
    ).toBe(175);

    // Entries adapt automatically to spread ticks (tight < medium < wide) and front-load patience on Step 1
    const tightStep0 = computeAdaptiveSmartDwellMs({ positionEffect: 'open', spreadTicks: 2, stepIndex: 0 });
    const medStep0 = computeAdaptiveSmartDwellMs({ positionEffect: 'open', spreadTicks: 5, stepIndex: 0 });
    const wideStep0 = computeAdaptiveSmartDwellMs({ positionEffect: 'open', spreadTicks: 10, stepIndex: 0 });
    const wideStep1 = computeAdaptiveSmartDwellMs({ positionEffect: 'open', spreadTicks: 10, stepIndex: 1 });
    const wideStep2 = computeAdaptiveSmartDwellMs({ positionEffect: 'open', spreadTicks: 10, stepIndex: 2 });
    expect(tightStep0).toBe(320);
    expect(medStep0).toBe(520);
    expect(wideStep0).toBe(700);
    expect(wideStep1).toBe(480);
    expect(wideStep2).toBe(350);

    // Live broker RTT subtracts a bounded wire-flight credit (0.45 * clampedRttMs) while preserving
    // safe exchange-book resting floors (120ms open, 100ms close, 90ms touch-reprice)
    const wireCreditedEntry = computeAdaptiveSmartDwellMs({
      positionEffect: 'open',
      spreadTicks: 5,
      stepIndex: 0,
      brokerRttEwmaMs: 400, // credit = round(400 * 0.45) = 180 -> 520 - 180 = 340ms
    });
    expect(wireCreditedEntry).toBe(340);

    // High RTT hits floor cleanly (never below minFloorMs = 120ms for open, 100ms for close)
    const highRttOpenFloor = computeAdaptiveSmartDwellMs({
      positionEffect: 'open',
      spreadTicks: 5,
      stepIndex: 0,
      brokerRttEwmaMs: 1_500,
    });
    expect(highRttOpenFloor).toBe(120);

    const highRttCloseFloor = computeAdaptiveSmartDwellMs({
      positionEffect: 'close',
      spreadTicks: 10,
      stepIndex: 0,
      brokerRttEwmaMs: 1_500,
    });
    expect(highRttCloseFloor).toBe(100);

    // Wire-flight credit + low token headroom buffer combines cleanly
    const slowRttLowTokensEntry = computeAdaptiveSmartDwellMs({
      positionEffect: 'open',
      spreadTicks: 5,
      stepIndex: 0,
      brokerRttEwmaMs: 700, // credit = round(700 * 0.45) = 315; lowToken = +200 -> 520 - 315 + 200 = 405
      availableTotalTokens: 1,
    });
    expect(slowRttLowTokensEntry).toBe(405);

    // Undefined / <= 0 RTT returns baseMs unchanged
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 5,
        stepIndex: 0,
        brokerRttEwmaMs: 0,
      }),
    ).toBe(520);

    // Already-at-touch re-price check uses fast 110ms base and 90ms wire-aware floor
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 1,
        stepIndex: 0,
        isTouchRepriceCheck: true,
      }),
    ).toBe(110);
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 1,
        stepIndex: 0,
        isTouchRepriceCheck: true,
        brokerRttEwmaMs: 200,
      }),
    ).toBe(90);

    // Exits remain hard-capped <= 450ms even under high RTT + low tokens
    const slowRttExit = computeAdaptiveSmartDwellMs({
      positionEffect: 'close',
      spreadTicks: 10,
      stepIndex: 0,
      brokerRttEwmaMs: 2_000,
      availableTotalTokens: 0,
    });
    expect(slowRttExit).toBeLessThanOrEqual(450);
  });

  it('SMART chase grants 1 bounded partial-fill momentum grace window instead of yanking an actively filling midpoint order', async () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 20, totalRatePerSec: 20 });

    const quote = makeQuote({
      optionId: 'opt-grace-1',
      bidSubCents: 20_000, // $2.00
      askSubCents: 21_000, // $2.10 (10-tick wide spread -> Step 1 dwell 700ms)
      markSubCents: 20_500,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });

    let pollCount = 0;
    let brokerOrders: BrokerOrder[] = [];
    const placeSpy = vi.fn(
      async (req: {
        refId: string;
        side: 'buy' | 'sell';
        positionEffect: 'open' | 'close';
        quantity: number;
        limitPriceDecimal?: string;
      }) => {
        const limitSubCents = Math.round(Number(req.limitPriceDecimal ?? '2.05') * 10_000);
        const ord: BrokerOrder = {
          brokerOrderId: 'brk-grace-1',
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPY',
          direction: 'debit',
          quantity: req.quantity,
          processedQuantity: 0,
          remainingQuantity: req.quantity,
          limitPriceSubCents: limitSubCents,
          averageFillPriceSubCents: null,
          state: 'confirmed',
          isMultiLeg: false,
          orderType: 'limit',
          timeInForce: 'gfd',
          isReplaceable: true,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
          legs: [
            {
              optionId: quote.optionId,
              side: req.side,
              positionEffect: req.positionEffect,
              ratioQuantity: 1,
              strikeSubCents: quote.strikeSubCents,
              expirationDate: quote.expirationDate,
              optionType: quote.optionType,
            },
          ],
        };
        brokerOrders = [ord];
        return ord;
      },
    );
    const replaceSpy = vi.fn();
    const cancelSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: placeSpy,
      replaceOptionOrder: replaceSpy,
      cancelOptionOrder: cancelSpy,
      getOptionOrderById: vi.fn(async () => {
        pollCount += 1;
        if (pollCount === 1) {
          // First poll after 700ms Step 1 dwell: 2 of 5 contracts JUST filled at midpoint $2.05!
          brokerOrders = [
            {
              ...brokerOrders[0]!,
              state: 'partially_filled',
              processedQuantity: 2,
              remainingQuantity: 3,
              averageFillPriceSubCents: 20_500,
              updatedAtMs: clock.now(),
            },
          ];
          return brokerOrders[0]!;
        }
        // Grace poll after 350ms: remaining 3 contracts finished filling at midpoint $2.05!
        brokerOrders = [
          {
            ...brokerOrders[0]!,
            state: 'filled',
            processedQuantity: 5,
            remainingQuantity: 0,
            averageFillPriceSubCents: 20_500,
            updatedAtMs: clock.now(),
          },
        ];
        return brokerOrders[0]!;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    await engine.submitOrder({
      refId: '66666666-6666-4666-8666-666666666661',
      intent: makeIntent({
        accountNumber: 'ACCT-A',
        optionId: quote.optionId,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 5,
        limitPriceSubCents: 20_500,
        smartMaxSteps: 3,
      }),
    });

    // Advance past adaptive wide-entry Step 1 dwell (700ms) -> poll #1 sees 2/5 partial fill -> grants 350ms grace
    await clock.advance(700);
    await new Promise<void>((r) => setImmediate(r));
    expect(pollCount).toBe(1);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();

    // Advance past 350ms partial-fill grace -> poll #2 sees 5/5 FILLED at midpoint with ZERO walk/cancel!
    await clock.advance(350);
    await new Promise<void>((r) => setImmediate(r));
    expect(pollCount).toBe(2);
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(placeSpy).toHaveBeenCalledTimes(1);

    rateGovernor.dispose();
    ledger.close();
  });

  it('SPX/XSP SMART order during between-session all-hours gap (Thu 20:06 ET) routes with regular_curb_hours and rests queued without burning chase hops', async () => {
    const thu2006Et = Date.UTC(2026, 11, 18, 1, 6, 0); // Thu 2026-12-17 20:06 ET (before 20:15 GTH open)
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(thu2006Et);
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 20, totalRatePerSec: 20 });

    const quote = makeQuote({
      optionId: 'opt-allhrs-xsp',
      symbol: 'XSP',
      expirationDate: '2026-12-18',
      strikeSubCents: 6_000_000,
      bidSubCents: 20_000,
      askSubCents: 21_000,
      markSubCents: 20_500,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });

    const placeSpy = vi.fn(
      async (req: {
        refId: string;
        side: 'buy' | 'sell';
        positionEffect: 'open' | 'close';
        quantity: number;
        limitPriceDecimal?: string;
        marketHours?: string;
      }) => ({
        brokerOrderId: 'brk-allhrs-1',
        refId: req.refId,
        accountNumber: 'ACCT-A',
        chainSymbol: 'XSP',
        direction: 'debit' as const,
        quantity: req.quantity,
        processedQuantity: 0,
        remainingQuantity: req.quantity,
        limitPriceSubCents: Math.round(Number(req.limitPriceDecimal ?? '2.05') * 10_000),
        averageFillPriceSubCents: null,
        state: 'queued',
        isMultiLeg: false,
        orderType: 'limit' as const,
        timeInForce: 'gfd' as const,
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
        legs: [
          {
            optionId: quote.optionId,
            side: req.side,
            positionEffect: req.positionEffect,
            ratioQuantity: 1,
            strikeSubCents: quote.strikeSubCents,
            expirationDate: quote.expirationDate,
            optionType: quote.optionType,
          },
        ],
      }),
    );
    const replaceSpy = vi.fn();
    const cancelSpy = vi.fn();
    const toasts: Array<{ title: string; detail?: string }> = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: placeSpy,
      replaceOptionOrder: replaceSpy,
      cancelOptionOrder: cancelSpy,
      getOptionOrders: vi.fn(async () => []),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => [],
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: false,
      onToast: (t) => toasts.push(t),
    });

    await engine.submitOrder({
      refId: '77777777-7777-4777-8777-777777777771',
      intent: makeIntent({
        accountNumber: 'ACCT-A',
        optionId: quote.optionId,
        symbol: 'XSP',
        expirationDate: '2026-12-18',
        strikeSubCents: 6_000_000,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 20_500,
        smartFallbackToMarket: true,
      }),
    });

    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(placeSpy.mock.calls[0]?.[0]?.marketHours).toBe('regular_curb_hours');
    expect(toasts.some((t) => /GTH\/All-Hours Queued/i.test(t.detail ?? ''))).toBe(true);

    // Advance clock well past dwell — queued between-session order MUST NOT burn cancel/replace hops or market fallback
    await clock.advance(5_000);
    await new Promise<void>((r) => setImmediate(r));
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(placeSpy).toHaveBeenCalledTimes(1);

    rateGovernor.dispose();
    ledger.close();
  });

  it('SMART chase started in live Curb (16:59:59.6 ET) pauses cleanly when clock crosses 17:00:00 ET into closed gap without cancelling or replacing', async () => {
    const thu1659596Et = Date.UTC(2026, 11, 17, 21, 59, 59, 600); // Thu 2026-12-17 16:59:59.600 ET (Curb live)
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(thu1659596Et);
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 20, totalRatePerSec: 20 });

    const quote = makeQuote({
      optionId: 'opt-curb-boundary-spx',
      symbol: 'SPX',
      expirationDate: '2026-12-18',
      strikeSubCents: 60_000_000,
      bidSubCents: 11_000,
      askSubCents: 12_000,
      markSubCents: 11_500,
      minTicks: STANDARD_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });

    const placeSpy = vi.fn(
      async (req: {
        refId: string;
        side: 'buy' | 'sell';
        positionEffect: 'open' | 'close';
        quantity: number;
        limitPriceDecimal?: string;
        marketHours?: string;
      }) => ({
        brokerOrderId: 'brk-curb-bound-1',
        refId: req.refId,
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPX',
        direction: 'debit' as const,
        quantity: req.quantity,
        processedQuantity: 0,
        remainingQuantity: req.quantity,
        limitPriceSubCents: Math.round(Number(req.limitPriceDecimal ?? '1.15') * 10_000),
        averageFillPriceSubCents: null,
        state: 'confirmed',
        isMultiLeg: false,
        orderType: 'limit' as const,
        timeInForce: 'gfd' as const,
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
        legs: [
          {
            optionId: quote.optionId,
            side: req.side,
            positionEffect: req.positionEffect,
            ratioQuantity: 1,
            strikeSubCents: quote.strikeSubCents,
            expirationDate: quote.expirationDate,
            optionType: quote.optionType,
          },
        ],
      }),
    );
    const replaceSpy = vi.fn();
    const cancelSpy = vi.fn();
    const toasts: Array<{ title: string; detail?: string }> = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: placeSpy,
      replaceOptionOrder: replaceSpy,
      cancelOptionOrder: cancelSpy,
      getOptionOrderById: vi.fn(async () => null),
      getOptionOrders: vi.fn(async () => []),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => [],
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: false,
      onToast: (t) => toasts.push(t),
    });

    await engine.submitOrder({
      refId: '88888888-8888-4888-8888-888888888881',
      intent: makeIntent({
        accountNumber: 'ACCT-A',
        optionId: quote.optionId,
        symbol: 'SPX',
        expirationDate: '2026-12-18',
        strikeSubCents: 60_000_000,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 11_500,
        smartStepIntervalMs: 500,
      }),
    });

    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(placeSpy.mock.calls[0]?.[0]?.marketHours).toBe('regular_curb_hours');

    // Advance 600ms -> clock is now 17:00:00.200 ET (closed gap!) -> chase must pause and keep order resting!
    await clock.advance(600);
    await new Promise<void>((r) => setImmediate(r));
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(toasts.some((t) => /SMART Paused/i.test(t.title))).toBe(true);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round 1A pricing: piecewise $3.00 tick count, Step-2 monotonicity past liveMid, and live 1-tick spread collapse', () => {
    // 1. Exact piecewise tick count across $3.00 boundary ($2.85 x $3.20 with STANDARD_MIN_TICKS):
    //    3 ticks below $3.00 ($2.85->$2.90->$2.95->$3.00) + 2 ticks above $3.00 ($3.00->$3.10->$3.20) = 5 ticks.
    expect(countSpreadTicks(28_500, 32_000, STANDARD_MIN_TICKS)).toBe(5);
    const crossBoundaryQuote = makeQuote({
      bidSubCents: 28_500,
      askSubCents: 32_000,
      markSubCents: 30_250,
      minTicks: STANDARD_MIN_TICKS,
    });
    expect(computeQuoteSpreadTicks(crossBoundaryQuote)).toBe(5);

    // Both BUY and SELL treat $2.85 x $3.20 identically as a 5-tick (2-step) spread,
    // while $2.85 x $3.30 (3 + 3 = 6 ticks) produces a 3-step ladder symmetrically for both sides.
    const buy5 = buildSmartChaseLadder('buy', 28_500, 32_000, STANDARD_MIN_TICKS, 3);
    const sell5 = buildSmartChaseLadder('sell', 28_500, 32_000, STANDARD_MIN_TICKS, 3);
    expect(buy5).toHaveLength(2);
    expect(sell5).toHaveLength(2);
    expect(countSpreadTicks(28_500, 33_000, STANDARD_MIN_TICKS)).toBe(6);
    expect(buildSmartChaseLadder('buy', 28_500, 33_000, STANDARD_MIN_TICKS, 3)).toHaveLength(3);
    expect(buildSmartChaseLadder('sell', 28_500, 33_000, STANDARD_MIN_TICKS, 3)).toHaveLength(3);

    // 2. Step-2 monotonicity when resting order started past liveMid (e.g. via HFR/imbalance/fast-pace):
    //    SPX STC $4.00 x $5.00 (liveMid=$4.50) already resting at $4.30 -> Step 2 walks strictly below $4.30 ($4.20),
    //    NEVER interpolating from $4.50 back to $4.30!
    const sellStep2 = computeLiveSmartChaseTarget({
      side: 'sell',
      positionEffect: 'close',
      liveBidSubCents: 40_000,
      liveAskSubCents: 50_000,
      minTicks: STANDARD_MIN_TICKS,
      initialTouchSubCents: 40_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 43_000,
    });
    expect(sellStep2).toBe(42_000);
    expect(sellStep2!).toBeLessThan(43_000);

    // Symmetric BUY monotonicity: $4.00 x $5.00 (liveMid=$4.50) resting at $4.70 -> walks strictly above $4.70 ($4.80)
    const buyStep2 = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 40_000,
      liveAskSubCents: 50_000,
      minTicks: STANDARD_MIN_TICKS,
      initialTouchSubCents: 50_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 47_000,
    });
    expect(buyStep2).toBe(48_000);
    expect(buyStep2!).toBeGreaterThan(47_000);

    // 3. Live 1-tick spread collapse ($2.03 x $2.04) targets liveTouch directly even on intermediate step,
    //    while remaining strictly bounded by the asymmetric slippage collar.
    expect(
      computeLiveSmartChaseTarget({
        side: 'buy',
        positionEffect: 'open',
        liveBidSubCents: 20_300,
        liveAskSubCents: 20_400,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_300,
        stepIndex: 0,
        totalSteps: 2,
        currentRestingPriceSubCents: 20_300,
      }),
    ).toBe(20_400);

    expect(
      computeLiveSmartChaseTarget({
        side: 'sell',
        positionEffect: 'close',
        liveBidSubCents: 20_300,
        liveAskSubCents: 20_400,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_400,
        stepIndex: 0,
        totalSteps: 2,
        currentRestingPriceSubCents: 20_400,
      }),
    ).toBe(20_300);

    // Collar still bounds 1-tick collapse when NBBO runs away past collar (open BUY 3% cap on $2.00 -> $2.06)
    expect(
      computeLiveSmartChaseTarget({
        side: 'buy',
        positionEffect: 'open',
        liveBidSubCents: 25_000,
        liveAskSubCents: 25_100,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 20_000,
        stepIndex: 0,
        totalSteps: 2,
        currentRestingPriceSubCents: 20_000,
      }),
    ).toBe(20_600);
  });

  it('Round 1A: 1-tick spread SMART order chases when NBBO moves 1 tick during submit RTT and no-ops cleanly when unchanged', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 20, totalRatePerSec: 20 });

    let liveQuote = makeQuote({
      optionId: 'opt-1tick-chase',
      bidSubCents: 20_000,
      askSubCents: 20_100, // Tight 1-tick spread at submit ($2.00 x $2.01)
      markSubCents: 20_050,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });

    let brokerOrders: BrokerOrder[] = [];
    let seq = 0;

    const placeSpy = vi.fn(async (req: { refId: string; quantity: number; limitPriceDecimal?: string }) => {
      seq += 1;
      const limitPriceSubCents = Math.round(Number(req.limitPriceDecimal ?? '2.01') * 10_000);
      const bo: BrokerOrder = {
        brokerOrderId: `brk-1tick-${seq}`,
        refId: req.refId,
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: liveQuote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: req.quantity,
        processedQuantity: 0,
        remainingQuantity: req.quantity,
        limitPriceSubCents,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed', // Resting because NBBO moved 1 tick during submit RTT!
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      };
      brokerOrders = [bo];
      return bo;
    });

    const replaceSpy = vi.fn(
      async (req: { brokerOrderId: string; limitPriceDecimal: string; quantity?: number }) => {
        const nextPriceSubCents = Math.round(Number(req.limitPriceDecimal) * 10_000);
        const filled: BrokerOrder = {
          ...brokerOrders[0]!,
          brokerOrderId: 'brk-1tick-replaced-filled',
          limitPriceSubCents: nextPriceSubCents,
          averageFillPriceSubCents: nextPriceSubCents,
          processedQuantity: req.quantity ?? 1,
          remainingQuantity: 0,
          state: 'filled',
          isReplaceable: false,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [filled];
        return filled;
      },
    );

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(async () => new Map([[liveQuote.optionId, { ...liveQuote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: placeSpy,
      replaceOptionOrder: replaceSpy,
      cancelOptionOrder: vi.fn(),
      getOptionOrderById: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...liveQuote, quoteAsOfMs: clock.now() }),
      upsertQuote: (q) => {
        liveQuote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const stateMutatedSpy = vi.fn();
    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      onStateMutated: stateMutatedSpy,
    });

    // Case 1: NBBO moves 1 tick ($2.01 x $2.02) during submit RTT -> 1 collar-bounded live check chases to $2.02 and fills!
    const submitRes = await engine.submitOrder({
      refId: '99999999-9999-4999-8999-999999999991',
      intent: makeIntent({
        optionId: liveQuote.optionId,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        smartStepIntervalMs: 200,
      }),
    });
    expect(submitRes.order.limitPriceSubCents).toBe(20_100);
    expect(rateGovernor.isUrgentSagaActive()).toBe(true);

    // NBBO ticked up 1 cent to $2.01 x $2.02 while resting at $2.01
    liveQuote = { ...liveQuote, bidSubCents: 20_100, askSubCents: 20_200, markSubCents: 20_150, quoteAsOfMs: clock.now() };
    await clock.advance(200);
    await new Promise<void>((r) => setImmediate(r));

    expect(replaceSpy).toHaveBeenCalledTimes(1);
    expect(replaceSpy.mock.calls[0]?.[0]?.limitPriceDecimal).toBe('2.02');
    expect(ledger.findOrderById(submitRes.order.id)?.state).toBe('FILLED');
    expect(rateGovernor.isUrgentSagaActive()).toBe(false);
    expect(stateMutatedSpy).toHaveBeenCalledTimes(1);

    // Case 2: NBBO stays unchanged at $2.01 x $2.02 -> 1-tick live check is a clean no-op (zero replace/cancel calls)
    replaceSpy.mockClear();
    stateMutatedSpy.mockClear();
    const submitNoOp = await engine.submitOrder({
      refId: '99999999-9999-4999-8999-999999999992',
      intent: makeIntent({
        optionId: liveQuote.optionId,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        smartStepIntervalMs: 200,
      }),
    });
    expect(submitNoOp.order.limitPriceSubCents).toBe(20_200);
    await clock.advance(200);
    await new Promise<void>((r) => setImmediate(r));

    expect(replaceSpy).not.toHaveBeenCalled();
    expect(ledger.findOrderById(submitNoOp.order.id)?.state).toBe('ACCEPTED_WORKING');
    expect(rateGovernor.isUrgentSagaActive()).toBe(false);
    expect(stateMutatedSpy).toHaveBeenCalledTimes(1);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round 1A hot-path scans: flatten, reconcile, and cancel-recovery use bounded getOptionOrders and getOptionOrderById first', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock, totalBurst: 20, totalRatePerSec: 20 });

    const quote = makeQuote({
      optionId: 'opt-hotpath',
      bidSubCents: 20_000,
      askSubCents: 20_200,
      quoteAsOfMs: clock.now(),
    });
    let positions: OptionPosition[] = [
      makePosition({
        optionId: quote.optionId,
        accountNumber: 'ACCT-A',
        positionType: 'long',
        quantity: 2,
        availableQty: 0,
        workingCloseQty: 2,
      }),
    ];
    const openTouching: BrokerOrder = {
      brokerOrderId: 'brk-hot-open-1',
      refId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    const cancelledTouching: BrokerOrder = {
      ...openTouching,
      state: 'cancelled',
      remainingQuantity: 0,
    };

    let brokerOrders: BrokerOrder[] = [openTouching];
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionOrderByIdSpy = vi.fn(async (id: string): Promise<BrokerOrder | null> => {
      if (id === 'brk-hot-open-1') return cancelledTouching;
      return null;
    });
    const cancelOptionOrderSpy = vi.fn(async (brokerOrderId: string) => {
      // Return non-terminal ack so flatten enters cancel-confirmation poll loop
      positions = positions.map((p) => ({ ...p, availableQty: 2, workingCloseQty: 0 }));
      return { cancelled: true as const, brokerOrderId };
    });
    const placeOptionOrderSpy = vi.fn(async (req: { refId: string; quantity: number }) => ({
      ...openTouching,
      brokerOrderId: 'brk-hot-flat-fill',
      refId: req.refId,
      quantity: req.quantity,
      processedQuantity: req.quantity,
      remainingQuantity: 0,
      state: 'filled',
    }));

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      getOptionPositions: vi.fn(async () => positions),
      getOptionOrders: getOptionOrdersSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 50,
    });

    // 1. Flatten pre-cancel snapshot uses { stateGroup: 'open', maxPages: 3 },
    //    and cancel-confirmation poll uses getOptionOrderById directly without another getOptionOrders scan!
    const flatRes = await engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId: quote.optionId,
      aggressionTicks: 2,
    });
    expect(flatRes.qtyClosed).toBe(2);
    expect(getOptionOrdersSpy).toHaveBeenCalledTimes(1);
    expect(getOptionOrdersSpy).toHaveBeenCalledWith('ACCT-A', RequestLane.URGENT_TRADING, {
      stateGroup: 'open',
      maxPages: 3,
    });
    expect(getOptionOrderByIdSpy).toHaveBeenCalledWith('brk-hot-open-1', 'ACCT-A');

    // 2. reconcileOrder with known brokerOrderId uses getOptionOrderById first (zero getOptionOrders calls!)
    getOptionOrdersSpy.mockClear();
    getOptionOrderByIdSpy.mockClear();
    ledger.insertOrder(
      {
        id: 'local-rec-1',
        refId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2',
        payloadHash: 'hash-rec-1',
        brokerOrderId: 'brk-hot-open-1',
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'ACCT-A',
        optionId: quote.optionId,
        contractLabel: 'SPY',
        action: 'STC',
        orderType: 'limit',
        side: 'sell',
        positionEffect: 'close',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 20_200,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      },
      { orderType: 'limit', openingExposureCents: 0 },
    );
    const recRes = await engine.reconcileOrder('local-rec-1', { maxAttempts: 1 });
    expect(recRes?.state).toBe('CANCELLED');
    expect(getOptionOrderByIdSpy).toHaveBeenCalledWith('brk-hot-open-1', 'ACCT-A');
    expect(getOptionOrdersSpy).not.toHaveBeenCalled();

    // 3. When getOptionOrderById returns null during reconcileOrder, fallback is bounded to { maxPages: 2 }
    getOptionOrdersSpy.mockClear();
    getOptionOrderByIdSpy.mockResolvedValueOnce(null);
    brokerOrders = [{ ...cancelledTouching, brokerOrderId: 'brk-hot-open-2', refId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3' }];
    ledger.insertOrder(
      {
        id: 'local-rec-2',
        refId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3',
        payloadHash: 'hash-rec-2',
        brokerOrderId: 'brk-hot-open-2',
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'ACCT-A',
        optionId: quote.optionId,
        contractLabel: 'SPY',
        action: 'STC',
        orderType: 'limit',
        side: 'sell',
        positionEffect: 'close',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 20_200,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      },
      { orderType: 'limit', openingExposureCents: 0 },
    );
    const recFallback = await engine.reconcileOrder('local-rec-2', { maxAttempts: 1 });
    expect(recFallback?.state).toBe('CANCELLED');
    expect(getOptionOrdersSpy).toHaveBeenCalledWith('ACCT-A', RequestLane.URGENT_TRADING, {
      maxPages: 2,
    });

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round 2A: flash stub-quote protection blocks uncollared MARKET fallback on resting $3.00 STC SMART order', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true },
      clock.now(),
    );

    let liveQuote = makeQuote({
      optionId: 'opt-r2a-stub',
      bidSubCents: 30_000, // $3.00
      askSubCents: 31_000, // $3.10
      markSubCents: 30_500,
      quoteAsOfMs: clock.now(),
    });
    let positions: OptionPosition[] = [
      makePosition({
        optionId: liveQuote.optionId,
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
        bidSubCents: 30_000,
        askSubCents: 31_000,
        markSubCents: 30_500,
      }),
    ];
    let brokerOrders: BrokerOrder[] = [];
    const toasts: ToastPayload[] = [];

    const restingOrder: BrokerOrder = {
      brokerOrderId: 'brk-r2a-stc-1',
      refId: '2a111111-1111-4111-8111-111111111111',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: liveQuote.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 30_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    const placeOptionOrderSpy = vi.fn(async (req: { orderType?: string; limitPriceDecimal?: string; refId: string }) => {
      const order: BrokerOrder = {
        ...restingOrder,
        refId: req.refId,
        orderType: req.orderType === 'market' ? 'market' : 'limit',
      };
      brokerOrders = [order];
      return order;
    });
    const cancelOptionOrderSpy = vi.fn(async (id: string) => ({
      cancelled: true as const,
      brokerOrderId: id,
    }));

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[liveQuote.optionId, { ...liveQuote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: placeOptionOrderSpy,
      getOptionOrderById: vi.fn(async () => brokerOrders[0] ?? null),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => positions),
      cancelOptionOrder: cancelOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => liveQuote,
      upsertQuote: (q) => {
        liveQuote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onToast: (t) => toasts.push(t),
    });

    await engine.submitOrder({
      refId: '2a111111-1111-4111-8111-111111111111',
      intent: makeIntent({
        optionId: liveQuote.optionId,
        action: 'STC',
        orderType: 'smart_chase',
        quantity: 2,
        limitPriceSubCents: 30_000,
        smartMaxSteps: 1,
        smartStepIntervalMs: 250,
        smartFallbackToMarket: true,
      }),
    });

    expect(placeOptionOrderSpy).toHaveBeenCalledTimes(1);

    // Flash stub quote ($0.05 x $3.10) appears right before market fallback fires!
    liveQuote = makeQuote({
      optionId: liveQuote.optionId,
      bidSubCents: 500, // $0.05 stub bid (< 50% of $3.00 initial touch!)
      askSubCents: 31_000, // $3.10
      markSubCents: 15_750,
      quoteAsOfMs: clock.now() + 250,
    });

    await clock.advance(250);
    await new Promise<void>((r) => setImmediate(r));

    // Must refuse uncollared MARKET order, keep resting limit untouched, and emit warning toast!
    expect(cancelOptionOrderSpy).not.toHaveBeenCalled();
    expect(placeOptionOrderSpy).toHaveBeenCalledTimes(1);
    const blockedToast = toasts.find(
      (t) => t.level === 'warning' && t.title === 'SMART Market Fallback Blocked · Stub/Runaway Quote',
    );
    expect(blockedToast).toBeDefined();
    expect(ledger.findOrderByBrokerOrderId('brk-r2a-stc-1')?.state).toBe('ACCEPTED_WORKING');

    // Genuine tight-spread fast directional stop-loss move ($1.18 x $1.20 on BTC from $1.00 initial ask)
    // MUST NOT be blocked — market fallback cancels resting limit and exits to market!
    let btcQuote = makeQuote({
      optionId: 'opt-r2a-btc-fast',
      bidSubCents: 9_800,
      askSubCents: 10_000, // $1.00 initial ask
      markSubCents: 9_900,
      quoteAsOfMs: clock.now(),
    });
    const btcResting: BrokerOrder = {
      brokerOrderId: 'brk-r2a-btc-1',
      refId: '2a111111-1111-4111-8111-111111111122',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: btcQuote.optionId, side: 'buy', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 10_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    positions = [
      makePosition({
        optionId: btcQuote.optionId,
        positionType: 'short',
        quantity: 1,
        availableQty: 1,
        workingCloseQty: 0,
      }),
    ];
    brokerOrders = [];
    const btcPlaceSpy = vi.fn(async (req: { orderType: string; refId: string }) => {
      if (req.orderType === 'market') {
        const filledMkt: BrokerOrder = {
          ...btcResting,
          brokerOrderId: 'brk-r2a-btc-mkt',
          refId: req.refId,
          orderType: 'market',
          limitPriceSubCents: 0,
          processedQuantity: 1,
          remainingQuantity: 0,
          averageFillPriceSubCents: 12_000,
          state: 'filled',
        };
        brokerOrders = [filledMkt];
        return filledMkt;
      }
      brokerOrders = [btcResting];
      return btcResting;
    });
    const btcCancelSpy = vi.fn(async () => {
      const c = { ...btcResting, state: 'cancelled', remainingQuantity: 0 };
      brokerOrders = [c];
      positions = [
        makePosition({
          optionId: btcQuote.optionId,
          positionType: 'short',
          quantity: 1,
          availableQty: 1,
          workingCloseQty: 0,
        }),
      ];
      return c;
    });
    const btcMcp = {
      ...mcpClient,
      getOptionQuotes: vi.fn(async () => new Map([[btcQuote.optionId, btcQuote]])),
      placeOptionOrder: btcPlaceSpy,
      cancelOptionOrder: btcCancelSpy,
      getOptionOrderById: vi.fn(async () => brokerOrders[0] ?? btcResting),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => positions),
    } as unknown as OfficialRobinhoodMcpClient;
    const btcEngine = new ExecutionEngine({
      ledger,
      mcpClient: btcMcp,
      stateProvider: {
        ...stateProvider,
        getQuote: () => btcQuote,
        upsertQuote: (q) => {
          btcQuote = q;
        },
      },
      clock,
    });
    await btcEngine.submitOrder({
      refId: '2a111111-1111-4111-8111-111111111122',
      intent: makeIntent({
        optionId: btcQuote.optionId,
        action: 'BTC',
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 10_000,
        smartMaxSteps: 1,
        smartStepIntervalMs: 250,
        smartFastPace: true,
        smartFallbackToMarket: true,
      }),
    });
    // Tight-spread +20% directional move ($1.18 x $1.20) — genuine market move, NOT a stub quote!
    btcQuote = makeQuote({
      optionId: btcQuote.optionId,
      bidSubCents: 11_800,
      askSubCents: 12_000,
      markSubCents: 11_900,
      quoteAsOfMs: clock.now() + 250,
    });
    await clock.advance(250);
    await new Promise<void>((r) => setImmediate(r));
    expect(btcCancelSpy).toHaveBeenCalledTimes(1);
    expect(btcPlaceSpy).toHaveBeenCalledTimes(2);
    expect(btcPlaceSpy.mock.calls[1]?.[0]).toMatchObject({ orderType: 'market' });

    ledger.close();
  });

  it('Round 2A: optimistic new-position synthesis allows immediate 0ms STC guard check after BTO fill on submit', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-r2a-newpos',
      bidSubCents: 20_000,
      askSubCents: 20_500,
      markSubCents: 20_250,
      quoteAsOfMs: clock.now(),
    });
    let positions: OptionPosition[] = [];
    let brokerOrders: BrokerOrder[] = [];

    const filledBto: BrokerOrder = {
      brokerOrderId: 'brk-r2a-bto-fill',
      refId: '2a222222-2222-4222-8222-222222222221',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 3,
      processedQuantity: 3,
      remainingQuantity: 0,
      limitPriceSubCents: 20_500,
      averageFillPriceSubCents: 20_400,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'filled',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, quote]])),
      placeOptionOrder: vi.fn(async () => filledBto),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => positions),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });

    const btoRes = await engine.submitOrder({
      refId: '2a222222-2222-4222-8222-222222222221',
      intent: makeIntent({
        optionId: quote.optionId,
        action: 'BTO',
        orderType: 'limit',
        quantity: 3,
        limitPriceSubCents: 20_500,
      }),
    });
    expect(btoRes.order.state).toBe('FILLED');

    // Immediately at 0ms (without waiting for async broker poll), stateProvider has the new LONG position!
    const syncedPositions = stateProvider.getOptionPositions('ACCT-A');
    expect(syncedPositions).toHaveLength(1);
    expect(syncedPositions[0]).toMatchObject({
      optionId: quote.optionId,
      accountNumber: 'ACCT-A',
      positionType: 'long',
      quantity: 3,
      availableQty: 3,
      averageCostPerShareSubCents: 20_400,
    });

    // Immediate STC preview / guard check passes at 0ms with zero NO_LONG_POSITION_TO_CLOSE block!
    const stcPreview = await engine.previewOrder(
      makeIntent({
        optionId: quote.optionId,
        action: 'STC',
        orderType: 'limit',
        quantity: 3,
        limitPriceSubCents: 20_000,
      }),
    );
    expect(stcPreview.evaluation.allowed).toBe(true);
    expect(
      stcPreview.evaluation.checks.some((c) => c.code === GUARD_CHECK_CODES.NO_LONG_POSITION_TO_CLOSE),
    ).toBe(false);

    ledger.close();
  });

  it('Round 2A: cancelAllOrders with 3 open orders calls onStateMutated exactly once', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const openOrders: BrokerOrder[] = [1, 2, 3].map((n) => ({
      brokerOrderId: `brk-r2a-open-${n}`,
      refId: `2a333333-3333-4333-8333-33333333333${n}`,
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: `opt-r2a-${n}`, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    }));

    const stateMutatedSpy = vi.fn();
    const cancelOptionOrderSpy = vi.fn(async (brokerOrderId: string) => ({
      cancelled: true as const,
      brokerOrderId,
    }));

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getOptionOrders: vi.fn(async () => openOrders),
      cancelOptionOrder: cancelOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => [],
      getBrokerOrders: () => openOrders,
      getQuote: () => null,
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onStateMutated: stateMutatedSpy,
    });

    const res = await engine.cancelAllOrders('ACCT-A');
    expect(res.cancelledIds).toHaveLength(3);
    expect(res.failedIds).toHaveLength(0);
    expect(cancelOptionOrderSpy).toHaveBeenCalledTimes(3);
    expect(stateMutatedSpy).toHaveBeenCalledTimes(1);

    ledger.close();
  });

  it('Round 2A: Path-A deterministic not-replaceable error falls through cleanly to Path-B cancel-then-replace', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-r2a-fallback',
      bidSubCents: 20_000,
      askSubCents: 20_600,
      markSubCents: 20_300,
      quoteAsOfMs: clock.now(),
    });
    const restingOpen: BrokerOrder = {
      brokerOrderId: 'brk-r2a-orig',
      refId: '2a444444-4444-4444-8444-444444444441',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    const cancelledOrig: BrokerOrder = {
      ...restingOpen,
      state: 'cancelled',
      remainingQuantity: 0,
    };
    let brokerOrders: BrokerOrder[] = [restingOpen];
    let positions: OptionPosition[] = [];

    const replaceOptionOrderSpy = vi.fn(async () => {
      throw new McpToolError('replace_option_order', 'Order is not replaceable on this venue', {
        isDeterministicReject: true,
      });
    });
    const getOptionOrderByIdSpy = vi.fn(async () => restingOpen);
    const cancelOptionOrderSpy = vi.fn(async () => cancelledOrig);
    const placeOptionOrderSpy = vi.fn(async (req: { refId: string; limitPriceDecimal?: string }) => {
      const child: BrokerOrder = {
        ...restingOpen,
        brokerOrderId: 'brk-r2a-pathb-child',
        refId: req.refId,
        limitPriceSubCents: 20_400,
        state: 'confirmed',
        isReplaceable: false,
      };
      brokerOrders = [child];
      return child;
    });

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, quote]])),
      replaceOptionOrder: replaceOptionOrderSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => positions),
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });

    const walkRes = await engine.walkOrder({
      brokerOrderId: 'brk-r2a-orig',
      newLimitPriceSubCents: 20_400,
      ackCollarOverride: false,
    });

    expect(walkRes.aborted).toBe(false);
    expect(walkRes.order?.brokerOrderId).toBe('brk-r2a-pathb-child');
    expect(walkRes.order?.limitPriceSubCents).toBe(20_400);
    expect(replaceOptionOrderSpy).toHaveBeenCalledTimes(1);
    expect(getOptionOrderByIdSpy).toHaveBeenCalledWith('brk-r2a-orig', 'ACCT-A');
    expect(cancelOptionOrderSpy).toHaveBeenCalledWith('brk-r2a-orig', 'ACCT-A', expect.any(AbortSignal));
    expect(placeOptionOrderSpy).toHaveBeenCalledTimes(1);

    ledger.close();
  });

  it('Round 2A: flatten Step-5 skips convergence loop on opening-only cancel, runs parallel quote refresh when preQuote >50% age, and ensureFreshQuote consults getInstrumentHint', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const optionId = 'opt-r2a-flat';
    const instHint = {
      optionId,
      chainId: 'chain-spy',
      symbol: 'SPY',
      expirationDate: '2026-06-26',
      strikeSubCents: 5_500_000,
      optionType: 'call' as const,
      multiplier: 100,
      minTicks: STANDARD_MIN_TICKS,
      tradable: true,
      state: 'active',
    };

    let liveQuote: OptionContractQuote | null = makeQuote({
      optionId,
      minTicks: STANDARD_MIN_TICKS,
      bidSubCents: 20_000,
      askSubCents: 20_500,
      markSubCents: 20_250,
      quoteAsOfMs: clock.now(),
    });
    let positions: OptionPosition[] = [
      makePosition({
        optionId,
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
        minTicks: STANDARD_MIN_TICKS,
      }),
    ];
    const openBto: BrokerOrder = {
      brokerOrderId: 'brk-r2a-open-bto',
      refId: '2a555555-5555-4555-8555-555555555551',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 19_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    let brokerOrders: BrokerOrder[] = [openBto];

    const getOptionPositionsSpy = vi.fn(async () => positions);
    const getOptionQuotesSpy = vi.fn(
      async (_ids: string[], _lane?: RequestLane, hints?: ReadonlyMap<string, unknown>) => {
        const q = makeQuote({
          optionId,
          minTicks: STANDARD_MIN_TICKS,
          bidSubCents: 20_000,
          askSubCents: 20_500,
          markSubCents: 20_250,
          quoteAsOfMs: clock.now(),
        });
        return new Map([[optionId, hints?.has(optionId) ? q : { ...q, symbol: 'UNKNOWN' }]]);
      },
    );
    const cancelOptionOrderSpy = vi.fn(async () => ({
      ...openBto,
      state: 'cancelled',
      remainingQuantity: 0,
    }));
    const placeOptionOrderSpy = vi.fn(async (req: { refId: string; quantity: number }) => ({
      ...openBto,
      brokerOrderId: 'brk-r2a-flat-stc',
      refId: req.refId,
      legs: [{ optionId, side: 'sell' as const, positionEffect: 'close' as const, ratioQuantity: 1 }],
      quantity: req.quantity,
      processedQuantity: req.quantity,
      remainingQuantity: 0,
      state: 'filled',
    }));

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: getOptionQuotesSpy,
      getOptionPositions: getOptionPositionsSpy,
      getOptionOrders: vi.fn(async () => brokerOrders),
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => liveQuote,
      getInstrumentHint: (id) => (id === optionId ? instHint : undefined),
      upsertQuote: (q) => {
        liveQuote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });

    // 1. Flatten with only an opening BTO cancelled (0 fills, availableQty already 2):
    //    Step 5 skips getOptionPositions convergence -> only 1 getOptionPositions call total (Step 1)!
    const flatRes = await engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId,
      aggressionTicks: 0,
    });
    expect(flatRes.qtyClosed).toBe(2);
    expect(getOptionPositionsSpy).toHaveBeenCalledTimes(1);

    // 2. ensureFreshQuote with empty positions & null cached quote still resolves SPY via getInstrumentHint!
    positions = [];
    liveQuote = null;
    getOptionQuotesSpy.mockClear();
    const preview = await engine.previewOrder(
      makeIntent({
        optionId,
        action: 'BTO',
        quantity: 1,
        limitPriceSubCents: 20_500,
      }),
    );
    expect(preview.quote?.symbol).toBe('SPY');
    expect(getOptionQuotesSpy).toHaveBeenCalledTimes(1);
    const passedHints = getOptionQuotesSpy.mock.calls[0]?.[2] as ReadonlyMap<string, unknown> | undefined;
    expect(passedHints?.get(optionId)).toEqual(instHint);

    ledger.close();
  });

  it('isCancelAlreadyTerminalError matches broker already-filled/cancelled rejections and ignores transient errors', () => {
    expect(
      isCancelAlreadyTerminalError(
        new McpToolError(
          'cancel_option_order',
          'This order is already filled and was not cancelled. Do not send the cancel again.',
          { isDeterministicReject: true },
        ),
      ),
    ).toBe(true);
    expect(isCancelAlreadyTerminalError(new Error('Order was already cancelled'))).toBe(true);
    expect(isCancelAlreadyTerminalError(new Error('Order cannot be canceled'))).toBe(true);
    expect(isCancelAlreadyTerminalError(new Error('Order is not cancellable'))).toBe(true);
    expect(isCancelAlreadyTerminalError(new Error('HTTP 502 Bad Gateway'))).toBe(false);
    expect(isCancelAlreadyTerminalError(new Error('Rate limit exceeded (429)'))).toBe(false);
  });

  it('SMART chase Path-B cancel hitting "already filled and was not cancelled" reconciles to FILLED with 0 error toasts and 0 SAGA_SMART_CHASE_FAILED events', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quoteRef = { current: makeQuote({ bidSubCents: 20_000, askSubCents: 22_000, quoteAsOfMs: clock.now() }) };
    const brokerOrdersByAcct = new Map<string, BrokerOrder[]>();
    const positionsByAcct = new Map<string, OptionPosition[]>();
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let currentOrder: BrokerOrder = {
      brokerOrderId: 'brk-smart-race-1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 21_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    const placeOptionOrder = vi.fn(async (req: { refId: string }) => {
      currentOrder = { ...currentOrder, refId: req.refId };
      brokerOrdersByAcct.set('ACCT-A', [currentOrder]);
      return currentOrder;
    });

    const cancelOptionOrder = vi.fn(async () => {
      // Simulate Robinhood filling the resting order milliseconds before cancel arrives
      currentOrder = {
        ...currentOrder,
        state: 'filled',
        processedQuantity: 1,
        remainingQuantity: 0,
        averageFillPriceSubCents: 21_000,
        updatedAtMs: clock.now(),
      };
      brokerOrdersByAcct.set('ACCT-A', [currentOrder]);
      throw new McpToolError(
        'cancel_option_order',
        'This order is already filled and was not cancelled. Do not send the cancel again.',
        { isDeterministicReject: true },
      );
    });

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quoteRef.current.optionId, quoteRef.current]])),
      placeOptionOrder,
      getOptionOrders: vi.fn(async () => [currentOrder]),
      getOptionPositions: vi.fn(async () => positionsByAcct.get('ACCT-A') ?? []),
      cancelOptionOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    const toasts: ToastPayload[] = [];
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: (acct) => positionsByAcct.get(acct ?? 'ACCT-A') ?? [],
      getBrokerOrders: (acct) => brokerOrdersByAcct.get(acct ?? 'ACCT-A') ?? [],
      getQuote: () => quoteRef.current,
      upsertQuote: (q) => {
        quoteRef.current = q;
      },
      updateBrokerOrders: (orders, acct) => {
        brokerOrdersByAcct.set(acct ?? 'ACCT-A', orders);
      },
      updateOptionPositions: (positions, acct) => {
        positionsByAcct.set(acct ?? 'ACCT-A', positions);
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onToast: (t) => toasts.push(t),
    });

    const submitted = await engine.submitOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: makeIntent({
        orderType: 'smart_chase',
        quantity: 1,
        smartMaxSteps: 3,
        smartStepIntervalMs: 300,
      }),
    });
    expect(placeOptionOrder).toHaveBeenCalledTimes(1);

    // Advance clock to trigger Path-B SMART chase step 2 walk -> cancelOptionOrder hits already-filled race
    quoteRef.current = makeQuote({ bidSubCents: 20_000, askSubCents: 22_000, quoteAsOfMs: clock.now() + 300 });
    await clock.advance(300);

    expect(cancelOptionOrder).toHaveBeenCalledTimes(1);
    expect(placeOptionOrder).toHaveBeenCalledTimes(1); // No duplicate replacement placed!

    const reconciled = ledger.findOrderById(submitted.order.id);
    expect(reconciled?.state).toBe('FILLED');
    expect(reconciled?.filledQuantity).toBe(1);

    const errorToasts = toasts.filter((t) => t.level === 'error');
    expect(errorToasts).toEqual([]);
    expect(toasts.some((t) => t.title === 'Walk Skipped')).toBe(false);
    expect(toasts.some((t) => t.level === 'success')).toBe(true);

    const events = ledger.listAuditEvents(100);
    expect(events.some((e) => e.eventType === 'SAGA_SMART_CHASE_FAILED')).toBe(false);
    expect(events.some((e) => e.eventType === 'ORDER_FILLED')).toBe(true);

    ledger.close();
  });

  it('manual cancelOrder hitting "already filled" reconciles cleanly to FILLED without throwing, and still throws if broker order remains open', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({ quoteAsOfMs: clock.now() });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let brokerOrder: BrokerOrder = {
      brokerOrderId: 'brk-manual-cancel-1',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    let brokerOrders: BrokerOrder[] = [brokerOrder];
    const toasts: ToastPayload[] = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, quote]])),
      placeOptionOrder: vi.fn(async (req: { refId: string }) => {
        brokerOrder = { ...brokerOrder, refId: req.refId };
        brokerOrders = [brokerOrder];
        return brokerOrder;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => []),
      cancelOptionOrder: vi.fn(async () => {
        brokerOrder = {
          ...brokerOrder,
          state: 'filled',
          processedQuantity: 1,
          remainingQuantity: 0,
          averageFillPriceSubCents: 20_500,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [brokerOrder];
        throw new McpToolError(
          'cancel_option_order',
          'This order is already filled and was not cancelled. Do not send the cancel again.',
          { isDeterministicReject: true },
        );
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onToast: (t) => toasts.push(t),
    });

    const submitted = await engine.submitOrder({
      refId: '33333333-3333-4333-8333-333333333333',
      intent: makeIntent({
        orderType: 'limit',
        quantity: 1,
        limitPriceSubCents: 20_500,
      }),
    });

    const cancelRes = await engine.cancelOrder('brk-manual-cancel-1');
    expect(cancelRes.brokerOrderId).toBe('brk-manual-cancel-1');
    expect(cancelRes.order?.state).toBe('FILLED');
    expect(cancelRes.order?.filledQuantity).toBe(1);

    const localAfter = ledger.findOrderById(submitted.order.id);
    expect(localAfter?.state).toBe('FILLED');
    expect(toasts.filter((t) => t.level === 'error')).toEqual([]);
    expect(ledger.listAuditEvents(50).some((e) => e.eventType === 'ORDER_FILLED')).toBe(true);

    // Fail-closed check: if cancel rejects with "already filled" text BUT broker order is still open, re-throw!
    const openOrder: BrokerOrder = {
      ...brokerOrder,
      brokerOrderId: 'brk-still-open-2',
      refId: '44444444-4444-4444-8444-444444444444',
      state: 'confirmed',
      processedQuantity: 0,
      remainingQuantity: 1,
    };
    brokerOrders = [openOrder];
    (mcpClient.cancelOptionOrder as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new McpToolError('cancel_option_order', 'This order was not cancelled.', { isDeterministicReject: true }),
    );
    await expect(engine.cancelOrder('brk-still-open-2')).rejects.toThrow(/was not cancelled/i);

    ledger.close();
  });

  it('Track 1 speed: onOptimisticStateChanged fires immediately on submitOrder (including SMART chase), walkOrder, and cancelOrder BEFORE onStateMutated and swallows listener errors', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-opt-hook-1',
      bidSubCents: 20_000,
      askSubCents: 20_600, // 6-tick spread -> SMART chase launches in background!
      markSubCents: 20_300,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'option_level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let brokerOrders: BrokerOrder[] = [];
    let orderSeq = 0;
    const events: string[] = [];
    let shouldThrowInListener = false;

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, quote]])),
      placeOptionOrder: vi.fn(async (req: { refId: string; limitPriceDecimal?: string }) => {
        orderSeq += 1;
        const ord: BrokerOrder = {
          brokerOrderId: `brk-opt-hook-${orderSeq}`,
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPY',
          legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
          isMultiLeg: false,
          quantity: 1,
          processedQuantity: 0,
          remainingQuantity: 1,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal ?? '2.03') * 10_000),
          orderType: 'limit',
          timeInForce: 'gfd',
          state: 'confirmed',
          isReplaceable: true,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [ord];
        return ord;
      }),
      replaceOptionOrder: vi.fn(async (req: { brokerOrderId: string; limitPriceDecimal: string }) => {
        const prev = brokerOrders.find((o) => o.brokerOrderId === req.brokerOrderId)!;
        const next: BrokerOrder = {
          ...prev,
          brokerOrderId: `${req.brokerOrderId}-rep`,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [next];
        return next;
      }),
      cancelOptionOrder: vi.fn(async (brokerOrderId: string) => {
        const prev = brokerOrders.find((o) => o.brokerOrderId === brokerOrderId)!;
        const cancelled: BrokerOrder = {
          ...prev,
          state: 'cancelled',
          remainingQuantity: 0,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [cancelled];
        return cancelled;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionOrderById: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onOptimisticStateChanged: () => {
        events.push('optimistic');
        if (shouldThrowInListener) {
          throw new Error('listener boom');
        }
      },
      onStateMutated: () => {
        events.push('mutated');
      },
    });

    // 1. SMART chase submitOrder fires onOptimisticStateChanged immediately EVEN THOUGH onStateMutated is suppressed
    const smartRes = await engine.submitOrder({
      refId: '51111111-1111-4111-8111-111111111111',
      intent: makeIntent({
        optionId: quote.optionId,
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 20_300,
      }),
    });
    expect(events).toEqual(['optimistic']);

    // Cancel SMART chase cleanly so contract is free for standalone limit -> walk -> cancel check
    await engine.cancelOrder(smartRes.order.brokerOrderId!);
    await Promise.resolve();

    // 2. Limit submitOrder, native walkOrder, and cancelOrder all fire optimistic BEFORE mutated,
    //    even if the optimistic listener throws!
    events.length = 0;
    shouldThrowInListener = true;
    const limitRes = await engine.submitOrder({
      refId: '52222222-2222-4222-8222-222222222222',
      intent: makeIntent({
        optionId: quote.optionId,
        orderType: 'limit',
        quantity: 1,
        limitPriceSubCents: 20_200,
      }),
    });
    expect(events).toEqual(['optimistic', 'mutated']);

    events.length = 0;
    const walkRes = await engine.walkOrder({
      brokerOrderId: limitRes.order.brokerOrderId!,
      newLimitPriceSubCents: 20_400,
      ackCollarOverride: false,
    });
    expect(events).toEqual(['optimistic', 'mutated']);

    events.length = 0;
    await engine.cancelOrder(walkRes.order!.brokerOrderId!);
    expect(events).toEqual(['optimistic', 'mutated']);

    engine.abortAllActiveChases();
    ledger.close();
  });

  it('Track 1 speed: already-at-touch 1-tick SMART order uses fast touch-verify dwell (<=110ms) instead of 320ms', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    // Tight 1-tick spread ($2.00 x $2.01) -> buildSmartChaseLadder yields single touch rung [$2.01]
    const quote = makeQuote({
      optionId: 'opt-fast-touch-1',
      bidSubCents: 20_000,
      askSubCents: 20_100,
      markSubCents: 20_050,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'option_level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let brokerOrder: BrokerOrder = {
      brokerOrderId: 'brk-fast-touch-1',
      refId: '53333333-3333-4333-8333-333333333333',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_100,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    let brokerOrders: BrokerOrder[] = [brokerOrder];
    const lookupTimestamps: number[] = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: vi.fn(async (req: { refId: string }) => {
        brokerOrder = { ...brokerOrder, refId: req.refId };
        brokerOrders = [brokerOrder];
        return brokerOrder;
      }),
      getOptionOrderById: vi.fn(async () => {
        lookupTimestamps.push(clock.now() - OPEN_MARKET_NOW_MS);
        brokerOrder = {
          ...brokerOrder,
          state: 'filled',
          processedQuantity: 1,
          remainingQuantity: 0,
          averageFillPriceSubCents: 20_100,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [brokerOrder];
        return brokerOrder;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
    });

    await engine.submitOrder({
      refId: '53333333-3333-4333-8333-333333333333',
      intent: makeIntent({
        optionId: quote.optionId,
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 20_100,
      }),
    });

    // Advance only 120ms (well under the old 320ms dwell!) -> fast touch-verify poll already fired!
    await clock.advance(120);
    expect(lookupTimestamps).toHaveLength(1);
    expect(lookupTimestamps[0]).toBeGreaterThanOrEqual(90);
    expect(lookupTimestamps[0]).toBeLessThanOrEqual(115);

    ledger.close();
  });

  it('Track 1 speed: Path B cancel verification uses adaptive [60, 100, 150, 200]ms backoff schedule', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-backoff-1',
      bidSubCents: 20_000,
      askSubCents: 20_600,
      markSubCents: 20_300,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'option_level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let oldOrder: BrokerOrder = {
      brokerOrderId: 'brk-backoff-orig',
      refId: '54444444-4444-4444-8444-444444444441',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    let brokerOrders: BrokerOrder[] = [oldOrder];
    const sleepDurations: number[] = [];
    const origSleep = clock.sleep.bind(clock);
    const trackedClock: Clock = {
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      setInterval: (fn, ms) => clock.setInterval(fn, ms),
      sleep: (ms, signal) => {
        sleepDurations.push(ms);
        return origSleep(ms, signal);
      },
    };

    let pollCount = 0;
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      cancelOptionOrder: vi.fn(async () => ({ cancelled: true as const, brokerOrderId: oldOrder.brokerOrderId })),
      getOptionOrderById: vi.fn(async () => {
        pollCount += 1;
        // Stay pending_cancel for first 4 polls so all 4 backoff steps [60, 100, 150, 200] execute, then cancel on poll 5
        if (pollCount >= 5) {
          oldOrder = { ...oldOrder, state: 'cancelled', remainingQuantity: 0, updatedAtMs: clock.now() };
          brokerOrders = [oldOrder];
          return oldOrder;
        }
        oldOrder = { ...oldOrder, state: 'pending_cancel', updatedAtMs: clock.now() };
        brokerOrders = [oldOrder];
        return oldOrder;
      }),
      placeOptionOrder: vi.fn(async (req: { refId: string; limitPriceDecimal?: string }) => {
        const child: BrokerOrder = {
          ...oldOrder,
          brokerOrderId: 'brk-backoff-child',
          refId: req.refId,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal ?? '2.04') * 10_000),
          state: 'confirmed',
          remainingQuantity: 1,
        };
        brokerOrders = [child, oldOrder];
        return child;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock: trackedClock,
    });

    const walkPromise = engine.walkOrder({
      brokerOrderId: oldOrder.brokerOrderId,
      newLimitPriceSubCents: 20_400,
      ackCollarOverride: false,
    });

    // Advance clock step-by-step through the exact [60, 100, 150, 200]ms backoff schedule
    await clock.advance(60);
    await clock.advance(100);
    await clock.advance(150);
    await clock.advance(200);

    const walkRes = await walkPromise;
    expect(walkRes.aborted).toBe(false);
    expect(walkRes.order?.brokerOrderId).toBe('brk-backoff-child');
    expect(sleepDurations).toEqual([60, 100, 150, 200]);

    ledger.close();
  });

  it('Round-2 #1: Path B close-leg refreshPositionsAfterCancel runs 5 attempts with 510ms adaptive backoff budget (60+100+150+200)', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-r2-pos-conv',
      bidSubCents: 20_000,
      askSubCents: 20_600,
      markSubCents: 20_300,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'option_level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 400_000,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };
    let positions: OptionPosition[] = [
      makePosition({
        optionId: quote.optionId,
        quantity: 2,
        availableQty: 0,
        workingCloseQty: 2,
      }),
    ];
    let oldOrder: BrokerOrder = {
      brokerOrderId: 'brk-r2-close-orig',
      refId: '61111111-1111-4111-8111-111111111111',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 20_400,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    let brokerOrders: BrokerOrder[] = [oldOrder];

    const sleepDurations: number[] = [];
    const origSleep = clock.sleep.bind(clock);
    const trackedClock: Clock = {
      now: () => clock.now(),
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      setInterval: (fn, ms) => clock.setInterval(fn, ms),
      sleep: (ms, signal) => {
        sleepDurations.push(ms);
        return origSleep(ms, signal);
      },
    };

    let posPollCount = 0;
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      cancelOptionOrder: vi.fn(async () => {
        oldOrder = { ...oldOrder, state: 'cancelled', remainingQuantity: 0, updatedAtMs: clock.now() };
        brokerOrders = [oldOrder];
        return oldOrder;
      }),
      getOptionPositions: vi.fn(async () => {
        posPollCount += 1;
        // Unlock inventory only on the 5th attempt (after 60+100+150+200 = 510ms)
        const unlocked = posPollCount >= 5;
        return [
          makePosition({
            optionId: quote.optionId,
            quantity: 2,
            availableQty: unlocked ? 2 : 0,
            workingCloseQty: unlocked ? 0 : 2,
          }),
        ];
      }),
      placeOptionOrder: vi.fn(async (req: { refId: string; limitPriceDecimal?: string }) => {
        const child: BrokerOrder = {
          ...oldOrder,
          brokerOrderId: 'brk-r2-close-child',
          refId: req.refId,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal ?? '2.02') * 10_000),
          state: 'confirmed',
          remainingQuantity: 2,
        };
        brokerOrders = [child, oldOrder];
        return child;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock: trackedClock,
    });

    const walkPromise = engine.walkOrder({
      brokerOrderId: oldOrder.brokerOrderId,
      newLimitPriceSubCents: 20_200,
      ackCollarOverride: false,
    });

    await clock.advance(60);
    await clock.advance(100);
    await clock.advance(150);
    await clock.advance(200);

    const walkRes = await walkPromise;
    expect(walkRes.aborted).toBe(false);
    expect(walkRes.order?.brokerOrderId).toBe('brk-r2-close-child');
    expect(posPollCount).toBe(5);
    expect(sleepDurations).toEqual([60, 100, 150, 200]);
    expect(sleepDurations.reduce((a, b) => a + b, 0)).toBe(510);

    ledger.close();
  });

  it('Round-2 #2: Path A native replace immediate fill updates optimistic optionPositions (close & open) BEFORE invoking onOptimisticStateChanged', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-r2-patha-fill',
      bidSubCents: 20_000,
      askSubCents: 20_600,
      markSubCents: 20_300,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'option_level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 600_000,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    let positions: OptionPosition[] = [
      makePosition({
        optionId: quote.optionId,
        quantity: 3,
        availableQty: 1,
        workingCloseQty: 2,
      }),
    ];
    let brokerOrders: BrokerOrder[] = [
      {
        brokerOrderId: 'brk-r2-close-rep-orig',
        refId: '62222222-2222-4222-8222-222222222221',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: quote.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 20_500,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: true,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      },
    ];

    const observedQtyAtOptimistic: number[] = [];
    const callOrder: string[] = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, quote]])),
      replaceOptionOrder: vi.fn(async (req: { brokerOrderId: string; limitPriceDecimal: string }) => {
        const orig = brokerOrders.find((o) => o.brokerOrderId === req.brokerOrderId)!;
        const filled: BrokerOrder = {
          ...orig,
          brokerOrderId: `${req.brokerOrderId}-filled`,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
          state: 'filled',
          processedQuantity: orig.quantity,
          remainingQuantity: 0,
          averageFillPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
          updatedAtMs: clock.now(),
        };
        return filled;
      }),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => positions),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onOptimisticStateChanged: () => {
        callOrder.push('optimistic');
        const p = positions.find((pos) => pos.optionId === quote.optionId);
        observedQtyAtOptimistic.push(p?.quantity ?? 0);
      },
      onStateMutated: () => {
        callOrder.push('mutated');
      },
    });

    // 1. Closing native replace fills 2 of 3 -> position drops to qty=1, availableQty=1, workingCloseQty=0 BEFORE optimistic callback
    await engine.walkOrder({
      brokerOrderId: 'brk-r2-close-rep-orig',
      newLimitPriceSubCents: 20_100,
      ackCollarOverride: false,
    });
    expect(callOrder).toEqual(['optimistic', 'mutated']);
    expect(observedQtyAtOptimistic).toEqual([1]);
    expect(positions[0]!.quantity).toBe(1);
    expect(positions[0]!.workingCloseQty).toBe(0);
    expect(positions[0]!.availableQty).toBe(1);

    // 2. Opening native replace fills 2 on fresh contract (no existing position) -> synthesizes new long position BEFORE optimistic callback
    const openQuote = makeQuote({
      optionId: 'opt-r2-patha-open',
      bidSubCents: 15_000,
      askSubCents: 15_400,
      markSubCents: 15_200,
      minTicks: PENNY_MIN_TICKS,
      quoteAsOfMs: clock.now(),
    });
    const openOrig: BrokerOrder = {
      brokerOrderId: 'brk-r2-open-rep-orig',
      refId: '62222222-2222-4222-8222-222222222222',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: openQuote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 15_100,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    brokerOrders = [openOrig];
    stateProvider.getQuote = (oid) => (oid === openQuote.optionId ? openQuote : quote);
    callOrder.length = 0;

    await engine.walkOrder({
      brokerOrderId: 'brk-r2-open-rep-orig',
      newLimitPriceSubCents: 15_300,
      ackCollarOverride: false,
    });
    expect(callOrder).toEqual(['optimistic', 'mutated']);
    const synthesized = positions.find((p) => p.optionId === openQuote.optionId);
    expect(synthesized).toBeDefined();
    expect(synthesized!.positionType).toBe('long');
    expect(synthesized!.quantity).toBe(2);
    expect(synthesized!.availableQty).toBe(2);

    ledger.close();
  });

  it('Round-2 #3: cancelAllOrders with 3 open orders invokes onOptimisticStateChanged exactly once (consolidated) before onStateMutated', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const openOrders: BrokerOrder[] = [1, 2, 3].map((n) => ({
      brokerOrderId: `brk-r2-ca-${n}`,
      refId: `63333333-3333-4333-8333-33333333333${n}`,
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: `opt-r2-ca-${n}`, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    }));

    const events: string[] = [];
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getOptionOrders: vi.fn(async () => openOrders),
      cancelOptionOrder: vi.fn(async (brokerOrderId: string) => ({
        cancelled: true as const,
        brokerOrderId,
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => [],
      getBrokerOrders: () => openOrders,
      getQuote: () => null,
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onOptimisticStateChanged: () => events.push('optimistic'),
      onStateMutated: () => events.push('mutated'),
    });

    const res = await engine.cancelAllOrders('ACCT-A');
    expect(res.cancelledIds).toHaveLength(3);
    expect(res.failedIds).toHaveLength(0);
    expect(events).toEqual(['optimistic', 'mutated']);

    ledger.close();
  });

  it('Round-2 #4: SqliteLedger caches getRiskPolicy with defensive clones, updates on saveRiskPolicy, and computes execution scorecard via indexed event_type query', () => {
    const ledger = new SqliteLedger(':memory:');

    // 1. RiskPolicy cache + defensive clone + invalidation on saveRiskPolicy
    const p1 = ledger.getRiskPolicy();
    expect(p1.mode).toBe(DEFAULT_RISK_POLICY.mode);
    // Mutating returned object must NOT corrupt cached policy
    p1.mode = 'LIVE';
    expect(ledger.getRiskPolicy().mode).toBe(DEFAULT_RISK_POLICY.mode);

    const saved = ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', maxContractsPerOrder: 25 }, 1_776_000_000_000);
    expect(saved.mode).toBe('LIVE');
    expect(saved.maxContractsPerOrder).toBe(25);
    const p2 = ledger.getRiskPolicy();
    expect(p2.mode).toBe('LIVE');
    expect(p2.maxContractsPerOrder).toBe(25);
    expect(p2).not.toBe(saved);

    // 2. Indexed computeExecutionScorecard aggregates ORDER_FILLED & ORDER_RECONCILED and ignores non-fill events
    const insertFilled = (id: string, orderType: 'smart_chase' | 'limit', eventType: string, payload: Record<string, unknown>) => {
      ledger.insertOrder(
        {
          id,
          refId: `ref-${id}`,
          payloadHash: `hash-${id}`,
          brokerOrderId: `brk-${id}`,
          parentOrderId: null,
          sagaId: null,
          accountNumber: 'ACCT-A',
          optionId: 'opt-sc-1',
          contractLabel: 'SPY 600C',
          action: 'BTO',
          orderType,
          side: 'buy',
          positionEffect: 'open',
          quantity: 1,
          filledQuantity: 1,
          limitPriceSubCents: 20_000,
          multiplier: 100,
          state: 'FILLED',
          rejectReason: null,
          createdAtMs: 1_776_000_000_000,
          updatedAtMs: 1_776_000_000_000,
        },
        { orderType },
      );
      ledger.appendAuditEvent({
        tsMs: 1_776_000_000_100,
        eventType,
        correlationId: `corr-${id}`,
        orderId: id,
        payload,
      });
    };

    insertFilled('sc-1', 'smart_chase', 'ORDER_FILLED', {
      timeToFirstAckMs: 100,
      chaseSteps: 0,
      slippageVsMidSubCents: -200,
    });
    insertFilled('sc-2', 'smart_chase', 'ORDER_RECONCILED', {
      timeToFirstAckMs: 200,
      chaseSteps: 2,
      slippageVsMidSubCents: 100,
    });
    // Noise event with unrelated event_type must be ignored by indexed query
    insertFilled('sc-noise', 'limit', 'ORDER_ACCEPTED_WORKING', {
      timeToFirstAckMs: 9_999,
      slippageVsMidSubCents: 9_999,
    });

    const scorecard = ledger.computeExecutionScorecard('ACCT-A');
    expect(scorecard).toEqual({
      sampleCount: 2,
      smartFillCount: 2,
      step1FillRatePct: 50,
      avgChaseSteps: 1,
      avgSlippageVsMidSubCents: -50,
      p50AckMs: 100,
      p95AckMs: 200,
    });

    ledger.close();
  });

  it('watchPendingCancelSettlement fast-settles non-terminal cancel responses to CANCELLED within 250ms and aborts cleanly on shutdown', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const localId = 'loc-fast-cancel-1';
    const brokerOrderId = 'brk-fast-cancel-1';
    ledger.insertOrder({
      id: localId,
      refId: '99999999-9999-4999-8999-999999999991',
      payloadHash: 'hash-fast-cancel-1',
      brokerOrderId,
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      optionId: 'opt-fast-cancel-1',
      contractLabel: 'SPY 600C',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 1,
      filledQuantity: 0,
      limitPriceSubCents: 20_000,
      multiplier: 100,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    let cachedOrders: BrokerOrder[] = [
      {
        brokerOrderId,
        refId: '99999999-9999-4999-8999-999999999991',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-fast-cancel-1', side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: 20_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      },
    ];

    let fetchCount = 0;
    const optimisticSpy = vi.fn();
    const stateMutatedSpy = vi.fn();
    const mcpClient = {
      getTransportState: () => 'READY' as const,
      cancelOptionOrder: vi.fn(async () => ({ cancelled: true as const, brokerOrderId })),
      getOptionOrderById: vi.fn(async () => {
        fetchCount += 1;
        return {
          ...cachedOrders[0]!,
          state: fetchCount >= 1 ? 'cancelled' : 'pending_cancel',
          remainingQuantity: fetchCount >= 1 ? 0 : 1,
          updatedAtMs: clock.now(),
        };
      }),
      getOptionOrders: vi.fn(async () => cachedOrders),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => [],
      getBrokerOrders: () => cachedOrders,
      getQuote: () => null,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        cachedOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onOptimisticStateChanged: optimisticSpy,
      onStateMutated: stateMutatedSpy,
    });

    await engine.cancelOrder(brokerOrderId);
    expect(ledger.findOrderById(localId)?.state).toBe('CANCEL_REQUESTED');
    expect(cachedOrders[0]?.state).toBe('pending_cancel');
    expect(optimisticSpy).toHaveBeenCalledTimes(1);
    expect(stateMutatedSpy).toHaveBeenCalledTimes(1);

    // Advance virtual clock by 250ms: background watcher confirms terminal CANCELLED immediately
    await clock.advance(250);
    await new Promise<void>((r) => setImmediate(r));
    expect(fetchCount).toBe(1);
    expect(ledger.findOrderById(localId)?.state).toBe('CANCELLED');
    expect(cachedOrders[0]?.state).toBe('cancelled');
    expect(optimisticSpy).toHaveBeenCalledTimes(2);
    expect(stateMutatedSpy).toHaveBeenCalledTimes(2);

    // Verify abortAllActiveChases cleanly cancels an IN-FLIGHT pending-cancel watcher so no fetch runs after advance
    const brokerOrderId2 = 'brk-fast-cancel-2';
    cachedOrders = [
      ...cachedOrders,
      {
        ...cachedOrders[0]!,
        brokerOrderId: brokerOrderId2,
        refId: '99999999-9999-4999-8999-999999999992',
        state: 'confirmed',
        remainingQuantity: 1,
      },
    ];
    await engine.cancelOrder(brokerOrderId2);
    engine.abortAllActiveChases();
    await clock.advance(500);
    await new Promise<void>((r) => setImmediate(r));
    expect(fetchCount).toBe(1);
    ledger.close();
  });

  it('flattenPosition disarms triggers before cancelling orders, finalizes ghost local closing orders, deep-scans locked orders past page 3, and settles already-terminal cancels', async () => {
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, OPEN_MARKET_NOW_MS);
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const rateGovernor = new RateGovernor();
    const optionId = 'opt-flatten-all-1';

    const quote = makeQuote({
      optionId,
      symbol: 'SPXW',
      bidSubCents: 50_000,
      askSubCents: 52_000,
      markSubCents: 51_000,
      quoteAsOfMs: clock.now(),
    });
    const makePos = (overrides: Partial<OptionPosition> = {}): OptionPosition => ({
      optionId,
      chainId: 'chain-spxw',
      accountNumber: 'ACCT-A',
      symbol: 'SPXW',
      strikeSubCents: 72_900_000,
      expirationDate: '2026-12-18',
      optionType: 'put',
      positionType: 'long',
      quantity: 3,
      availableQty: 1,
      workingCloseQty: 2,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
      averageCostPerShareSubCents: 55_000,
      multiplier: 100,
      minTicks: PENNY_MIN_TICKS,
      bidSubCents: 50_000,
      askSubCents: 52_000,
      markSubCents: 51_000,
      lastTradeSubCents: 51_000,
      priorCloseSubCents: 50_000,
      unrealizedPnlCents: -120_000,
      unrealizedPnlPct: -7.3,
      marketValueCents: 1_530_000,
      quoteAsOfMs: clock.now(),
      dte: 1,
      tradable: true,
      ...overrides,
    });

    const events: string[] = [];
    const restingCloseOrder: BrokerOrder = {
      brokerOrderId: 'brk-flat-resting-1',
      refId: 'aaaaaaaa-1111-4111-8111-111111111111',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPXW',
      state: 'confirmed',
      limitPriceSubCents: 60_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      isMultiLeg: false,
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
      legs: [{ optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
    };

    // Track the resting STC locally in SQLite so we prove ghost local closing order is finalized before Step 6
    const localRestingId = 'local-flat-resting-1';
    ledger.insertOrder({
      id: localRestingId,
      refId: 'aaaaaaaa-1111-4111-8111-111111111111',
      payloadHash: 'hash-flat-resting-1',
      brokerOrderId: restingCloseOrder.brokerOrderId,
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      optionId,
      contractLabel: 'SPXW 2026-12-18 $7290P',
      action: 'STC',
      side: 'sell',
      positionEffect: 'close',
      quantity: 2,
      filledQuantity: 0,
      limitPriceSubCents: 60_000,
      multiplier: 100,
      orderType: 'limit',
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    let brokerPositions: OptionPosition[] = [makePos()];
    let brokerOrders: BrokerOrder[] = [restingCloseOrder];
    let restingCancelled = false;

    const getOptionOrdersSpy = vi.fn(
      async (
        _acct: string,
        _lane?: RequestLane,
        _opts?: { maxPages?: number; stateGroup?: 'open' | 'closed' },
      ) => {
        if (!restingCancelled) {
          return [restingCloseOrder];
        }
        // After cancel ACK, broker drops the order from open orders list
        return [];
      },
    );

    const cancelOptionOrderSpy = vi.fn(
      async (brokerOrderId: string): Promise<BrokerOrder | { cancelled: true; brokerOrderId: string }> => {
        events.push(`cancel:${brokerOrderId}`);
        restingCancelled = true;
        brokerPositions = [makePos({ availableQty: 3, workingCloseQty: 0 })];
        // Return ack-only payload without BrokerOrder so Step 3 must finalize local ledger & cache
        return { cancelled: true as const, brokerOrderId };
      },
    );

    const placeOptionOrderSpy = vi.fn(async (params: { quantity: number; side: string }) => {
      events.push(`place:${params.side}:${params.quantity}`);
      const filled: BrokerOrder = {
        brokerOrderId: 'brk-flat-close-all',
        refId: 'bbbbbbbb-2222-4222-8222-222222222222',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPXW',
        state: 'filled',
        limitPriceSubCents: 49_900,
        orderType: 'limit',
        timeInForce: 'gfd',
        quantity: params.quantity,
        processedQuantity: params.quantity,
        remainingQuantity: 0,
        isMultiLeg: false,
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
        legs: [{ optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      };
      return filled;
    });

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getOptionQuotes: vi.fn(async () => new Map([[optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      getOptionPositions: vi.fn(async () => brokerPositions),
      getOptionOrders: getOptionOrdersSpy,
      getOptionOrderById: vi.fn(async () => null),
      cancelOptionOrder: cancelOptionOrderSpy,
      placeOptionOrder: placeOptionOrderSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'option_level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => null,
      getOptionPositions: () => brokerPositions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (positions) => {
        brokerPositions = positions;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 20,
    });

    // 1. Pre-validation failure (frozen quote) must NEVER call onBeforeCancelOrders
    const beforeCancelFrozenSpy = vi.fn(() => 2);
    const frozenQuote = { ...quote, quoteAsOfMs: clock.now() - 60_000 };
    (mcpClient.getOptionQuotes as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      new Map([[optionId, frozenQuote]]),
    );
    stateProvider.getQuote = () => frozenQuote;
    await expect(
      engine.flattenPosition(
        { accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 },
        { onBeforeCancelOrders: beforeCancelFrozenSpy },
      ),
    ).rejects.toThrow(/frozen quote/i);
    expect(beforeCancelFrozenSpy).not.toHaveBeenCalled();

    // Restore fresh quote
    stateProvider.getQuote = () => ({ ...quote, quoteAsOfMs: clock.now() });

    // 2. Full flatten with preOrders resting STC + local ledger row: disarms triggers -> cancels resting STC ->
    //    finalizes ghost local order (ack-only cancel, broker drops from open list) -> unlocks all 3x -> sells all 3x!
    const res = await engine.flattenPosition(
      { accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 },
      {
        onBeforeCancelOrders: () => {
          events.push('disarm-triggers');
          return 2;
        },
      },
    );

    expect(res.haltedForManual).toBe(false);
    expect(res.alreadyFlat).toBe(false);
    expect(res.qtyClosed).toBe(3);
    expect(res.cancelledOrdersCount).toBe(1);
    expect(res.cancelledTriggersCount).toBe(2);
    expect(events).toEqual([
      'disarm-triggers',
      'cancel:brk-flat-resting-1',
      'place:sell:3',
    ]);
    expect(ledger.findOrderById(localRestingId)?.state).toBe('CANCELLED');

    // 3. External resting STC order (NOT in local SQLite, past bounded page 3):
    //    availableQty=1 < quantity=3 triggers maxPages:10 deep-scan -> discovers & cancels it -> sells all 3x!
    events.length = 0;
    const externalOrder: BrokerOrder = {
      ...restingCloseOrder,
      brokerOrderId: 'brk-flat-external-page4',
      refId: 'dddddddd-4444-4444-8444-444444444444',
    };
    let externalCancelled = false;
    brokerPositions = [makePos({ quantity: 3, availableQty: 1, workingCloseQty: 2 })];
    brokerOrders = [];
    getOptionOrdersSpy.mockImplementation(
      async (_acct: string, _lane?: RequestLane, opts?: { maxPages?: number }) => {
        if (!externalCancelled) {
          if ((opts?.maxPages ?? 3) <= 3) return [];
          events.push('deep-scan');
          return [externalOrder];
        }
        return [];
      },
    );
    cancelOptionOrderSpy.mockImplementationOnce(async (brokerOrderId: string) => {
      events.push(`cancel:${brokerOrderId}`);
      externalCancelled = true;
      brokerPositions = [makePos({ quantity: 3, availableQty: 3, workingCloseQty: 0 })];
      return { ...externalOrder, state: 'cancelled', remainingQuantity: 0 };
    });
    const resDeep = await engine.flattenPosition(
      { accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 },
      {
        onBeforeCancelOrders: () => {
          events.push('disarm-triggers');
          return 1;
        },
      },
    );
    expect(resDeep.haltedForManual).toBe(false);
    expect(resDeep.qtyClosed).toBe(3);
    expect(resDeep.cancelledOrdersCount).toBe(1);
    expect(resDeep.cancelledTriggersCount).toBe(1);
    expect(events).toEqual([
      'deep-scan',
      'disarm-triggers',
      'cancel:brk-flat-external-page4',
      'place:sell:3',
    ]);

    // 4a. Cancel rejecting with "This order was not cancelled." resolves via authoritative closed-orders lookup
    //     so a racing FILL is accurately accounted for (zero duplicate sell / zero ledger corruption!)
    brokerPositions = [makePos({ quantity: 2, availableQty: 1, workingCloseQty: 1 })];
    const racingFillOrder: BrokerOrder = {
      ...restingCloseOrder,
      brokerOrderId: 'brk-flat-racing-fill',
      refId: 'cccccccc-3333-4333-8333-333333333333',
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
    };
    const filledRacingOrder: BrokerOrder = {
      ...racingFillOrder,
      state: 'filled',
      processedQuantity: 1,
      remainingQuantity: 0,
    };
    brokerOrders = [racingFillOrder];
    getOptionOrdersSpy.mockImplementation(
      async (_acct: string, _lane?: RequestLane, opts?: { stateGroup?: 'open' | 'closed' }) => {
        if (opts?.stateGroup === 'closed') {
          return [filledRacingOrder];
        }
        if (opts?.stateGroup === 'open') {
          return [racingFillOrder];
        }
        return [];
      },
    );
    cancelOptionOrderSpy.mockRejectedValueOnce(
      new McpToolError('cancel_option_order', 'This order was not cancelled.', {
        isDeterministicReject: true,
      }),
    );
    (mcpClient.getOptionPositions as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce([makePos({ quantity: 2, availableQty: 1, workingCloseQty: 1 })])
      .mockResolvedValue([makePos({ quantity: 1, availableQty: 1, workingCloseQty: 0 })]);

    const resRacingFill = await engine.flattenPosition({
      accountNumber: 'ACCT-A',
      optionId,
      aggressionTicks: 1,
    });
    expect(resRacingFill.haltedForManual).toBe(false);
    // 2 held - 1 filled during cancel = only 1 remaining contract sold (never double-closes 2!)
    expect(resRacingFill.qtyClosed).toBe(1);
    expect(resRacingFill.cancelledOrdersCount).toBe(1);

    // 4b. Cancel rejecting with "This order was not cancelled." when broker NEVER returns the authoritative
    //     terminal order MUST halt for manual verification (never guess zero-fill CANCELLED) and warn about disarmed triggers!
    brokerPositions = [makePos({ quantity: 2, availableQty: 1, workingCloseQty: 1 })];
    (mcpClient.getOptionPositions as ReturnType<typeof vi.fn>).mockResolvedValue(brokerPositions);
    const unseenTerminalOrder: BrokerOrder = {
      ...restingCloseOrder,
      brokerOrderId: 'brk-flat-unseen-terminal',
      refId: 'eeeeeeee-5555-4555-8555-555555555555',
      quantity: 1,
      remainingQuantity: 1,
    };
    brokerOrders = [unseenTerminalOrder];
    getOptionOrdersSpy.mockImplementation(
      async (_acct: string, _lane?: RequestLane, opts?: { stateGroup?: 'open' | 'closed' }) => {
        if (opts?.stateGroup === 'open') return [unseenTerminalOrder];
        return [];
      },
    );
    cancelOptionOrderSpy.mockRejectedValueOnce(
      new McpToolError('cancel_option_order', 'This order was not cancelled.', {
        isDeterministicReject: true,
      }),
    );
    const haltUnseenPromise = engine.flattenPosition(
      { accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 },
      { onBeforeCancelOrders: () => 2 },
    );
    for (let i = 0; i < 6; i++) {
      await clock.advance(25);
    }
    const haltUnseenRes = await haltUnseenPromise;
    expect(haltUnseenRes.haltedForManual).toBe(true);
    expect(haltUnseenRes.reason).toContain('brk-flat-unseen-terminal');
    expect(haltUnseenRes.reason).toContain('2 armed triggers were disarmed');
    expect(haltUnseenRes.cancelledTriggersCount).toBe(2);

    // 5a. Mixed-case optionId flatten matches prePos/orders/guards/case-sensitive quoteCache cleanly end-to-end
    brokerPositions = [makePos({ quantity: 2, availableQty: 2, workingCloseQty: 0 })];
    brokerOrders = [];
    (mcpClient.getOptionPositions as ReturnType<typeof vi.fn>).mockResolvedValue(brokerPositions);
    getOptionOrdersSpy.mockResolvedValue([]);
    const origGetQuote = stateProvider.getQuote;
    stateProvider.getQuote = (id: string) =>
      id === quote.optionId ? { ...quote, quoteAsOfMs: clock.now() } : null;
    try {
      const resMixedCase = await engine.flattenPosition({
        accountNumber: 'ACCT-A',
        optionId: optionId.toUpperCase(),
        aggressionTicks: 1,
      });
      expect(resMixedCase.haltedForManual).toBe(false);
      expect(resMixedCase.qtyClosed).toBe(2);
    } finally {
      stateProvider.getQuote = origGetQuote;
    }

    // 5b. Post-Step-2 domain error preserves original class (GuardRejectedError with .evaluation, NOT bare Error -> HTTP 500) with disarm note
    brokerPositions = [makePos({ quantity: 2, availableQty: 2, workingCloseQty: 0 })];
    const origGetPositions = stateProvider.getOptionPositions;
    let guardSimFlipped = false;
    stateProvider.getOptionPositions = () =>
      guardSimFlipped ? [makePos({ quantity: 2, availableQty: 0, workingCloseQty: 2 })] : brokerPositions;
    let caughtDomainErr: unknown = null;
    try {
      await engine.flattenPosition(
        { accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 },
        {
          onBeforeCancelOrders: () => {
            guardSimFlipped = true;
            return 1;
          },
        },
      );
    } catch (err) {
      caughtDomainErr = err;
    } finally {
      stateProvider.getOptionPositions = origGetPositions;
    }
    expect(caughtDomainErr).toBeInstanceOf(GuardRejectedError);
    expect((caughtDomainErr as GuardRejectedError).evaluation).toBeDefined();
    expect((caughtDomainErr as Error).message).toContain('1 armed trigger was disarmed');

    rateGovernor.dispose();
    ledger.close();
  });

  it('Live Pricing Safety (CRITICAL #1 & HIGH #3 & MEDIUM #10): stale SMART walk skip, urgent market quote refresh, post-cancel SMART fallback re-fetch & abort, zero-quote flatten guard, and bounded cancelEpochs', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(
      {
        ...DEFAULT_RISK_POLICY,
        mode: 'LIVE',
        allowMarketOrders: true,
        staleQuoteWarningMs: 5_000,
        frozenQuoteBlockMs: 15_000,
      },
      clock.now(),
    );
    const rateGovernor = new RateGovernor({ clock, totalBurst: 10, totalRatePerSec: 10 });
    const toasts: ToastPayload[] = [];
    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'option_level_3',
      state: 'active',
    };
    const portfolio: PortfolioSummary = {
      accountNumber: 'ACCT-A',
      totalValueCents: 2_500_000,
      equityValueCents: 2_000_000,
      optionsValueCents: 500_000,
      cashCents: 1_500_000,
      buyingPowerCents: 1_500_000,
      optionsBuyingPowerCents: 1_500_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };

    const optionId = 'opt-spy-550c';
    let cachedQuote: OptionContractQuote | null = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 22_000,
      markSubCents: 21_000,
      quoteAsOfMs: clock.now(),
    });
    let brokerOrders: BrokerOrder[] = [];
    let positions: OptionPosition[] = [makePosition({ optionId, quantity: 2, availableQty: 2 })];

    const getOptionQuotesSpy = vi.fn(async () => {
      if (!cachedQuote) return new Map<string, OptionContractQuote>();
      const refreshed: OptionContractQuote = { ...cachedQuote, quoteAsOfMs: clock.now() };
      return new Map([[optionId, refreshed]]);
    });
    const placeOptionOrderSpy = vi.fn();
    const replaceOptionOrderSpy = vi.fn();
    const cancelOptionOrderSpy = vi.fn();
    const getOptionOrderByIdSpy = vi.fn(async (id: string) => {
      return brokerOrders.find((o) => o.brokerOrderId === id) ?? null;
    });
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const getOptionPositionsSpy = vi.fn(async () => positions);

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getServerClockOffsetMs: () => 0,
      getCapabilities: () => ({
        hasReplaceOptionOrder: true,
        hasReviewOptionOrder: false,
        hasGetOptionOrderById: true,
      }),
      getRateGovernor: () => rateGovernor,
      getOptionQuotes: getOptionQuotesSpy,
      placeOptionOrder: placeOptionOrderSpy,
      replaceOptionOrder: replaceOptionOrderSpy,
      cancelOptionOrder: cancelOptionOrderSpy,
      getOptionOrderById: getOptionOrderByIdSpy,
      getOptionOrders: getOptionOrdersSpy,
      getOptionPositions: getOptionPositionsSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getPortfolio: () => portfolio,
      getOptionPositions: () => positions,
      updateOptionPositions: (next) => {
        positions = next;
      },
      getBrokerOrders: () => brokerOrders,
      updateBrokerOrders: (next) => {
        brokerOrders = next;
      },
      getQuote: (id) => (id === optionId ? cachedQuote : null),
      upsertQuote: (q) => {
        if (q.optionId === optionId) cachedQuote = q;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      sagaPollDelayMs: 25,
      onToast: (t) => toasts.push(t),
    });

    // 1. submitOrder applies getUrgentQuoteMaxAgeMs (1000ms) to reqOrderType='market'
    //    Cached quote is 1500ms old (< 5s staleQuoteWarningMs, > 1s urgent threshold) -> MUST fetch live quote!
    await clock.advance(1_500);
    getOptionQuotesSpy.mockClear();
    placeOptionOrderSpy.mockResolvedValueOnce({
      brokerOrderId: 'brk-mkt-1',
      refId: '11111111-1111-4111-8111-111111111111',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 1,
      remainingQuantity: 0,
      limitPriceSubCents: 0,
      averageFillPriceSubCents: 22_000,
      orderType: 'market',
      timeInForce: 'gfd',
      state: 'filled',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    } satisfies BrokerOrder);
    await engine.submitOrder({
      refId: '11111111-1111-4111-8111-111111111111',
      intent: makeIntent({
        optionId,
        action: 'BTO',
        orderType: 'market',
        quantity: 1,
        ackWideSpread: true,
      }),
    });
    expect(getOptionQuotesSpy).toHaveBeenCalledTimes(1);
    expect(getOptionQuotesSpy).toHaveBeenCalledWith(
      [optionId],
      RequestLane.URGENT_TRADING,
      expect.anything(),
    );

    // 2. SMART chase background walk MUST skip step when live quote refresh fails/stays stale
    //    and NEVER fall back to stale static ladder prices
    const restingChase: BrokerOrder = {
      brokerOrderId: 'brk-chase-stale-1',
      refId: '22222222-2222-4222-8222-222222222222',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    brokerOrders = [restingChase];
    placeOptionOrderSpy.mockResolvedValueOnce(restingChase);
    replaceOptionOrderSpy.mockClear();
    cancelOptionOrderSpy.mockClear();

    cachedQuote = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 22_000,
      markSubCents: 21_000,
      quoteAsOfMs: clock.now(),
    });
    await engine.submitOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: makeIntent({
        optionId,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        smartMaxSteps: 2,
        smartStepIntervalMs: 300,
        smartFallbackToMarket: false,
        ackWideSpread: true,
      }),
    });

    // Make live quote refresh fail on step 1 -> cached quote is 300ms old (> 150ms walkQuoteMaxAgeMs)
    getOptionQuotesSpy.mockRejectedValueOnce(new Error('transient MCP timeout'));
    await clock.advance(300);
    expect(replaceOptionOrderSpy).not.toHaveBeenCalled();
    expect(cancelOptionOrderSpy).not.toHaveBeenCalled();

    // Clean up resting chase so contract is unlocked
    engine.abortAllActiveChases();
    brokerOrders = [];

    // 2b. SMART chase walk tolerates Promise.all RTT skew (quote returns fresh at T+50ms,
    //     order status returns at T+250ms -> 200ms > 150ms cache threshold, <= 1000ms urgent limit)
    const restingSkewChase: BrokerOrder = {
      ...restingChase,
      brokerOrderId: 'brk-chase-skew-1',
      refId: '22222222-2222-4222-8222-222222222223',
      limitPriceSubCents: 20_500,
    };
    placeOptionOrderSpy.mockResolvedValueOnce(restingSkewChase);
    cachedQuote = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 22_000,
      markSubCents: 21_000,
      quoteAsOfMs: clock.now(),
    });
    await engine.submitOrder({
      refId: '22222222-2222-4222-8222-222222222223',
      intent: makeIntent({
        optionId,
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        smartMaxSteps: 2,
        smartStepIntervalMs: 300,
        smartFallbackToMarket: false,
        ackWideSpread: true,
      }),
    });
    brokerOrders = [restingSkewChase];
    replaceOptionOrderSpy.mockResolvedValueOnce({
      ...restingSkewChase,
      limitPriceSubCents: 22_000,
      state: 'filled',
      processedQuantity: 1,
      remainingQuantity: 0,
    } satisfies BrokerOrder);
    // Simulate quote arriving 50ms into the parallel call while order status finishes 200ms later
    getOptionQuotesSpy.mockImplementationOnce(async () => {
      const q = makeQuote({
        optionId,
        bidSubCents: 20_000,
        askSubCents: 22_000,
        markSubCents: 21_000,
        quoteAsOfMs: clock.now() + 50,
      });
      return new Map([[optionId, q]]);
    });
    getOptionOrderByIdSpy.mockImplementationOnce(async () => {
      clock.setNow(clock.now() + 250);
      return restingSkewChase;
    });
    await clock.advance(300);
    await new Promise<void>((r) => setImmediate(r));
    expect(replaceOptionOrderSpy).toHaveBeenCalledTimes(1);
    engine.abortAllActiveChases();
    brokerOrders = [];

    // 3. SMART market fallback re-fetches fresh quote AFTER refreshPositionsAfterCancel and aborts if spread blows out
    const restingFallbackBlowout: BrokerOrder = {
      brokerOrderId: 'brk-fb-blowout-1',
      refId: '33333333-3333-4333-8333-333333333333',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 20_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    brokerOrders = [];
    positions = [makePosition({ optionId, quantity: 2, availableQty: 2 })];
    cachedQuote = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 21_000,
      markSubCents: 20_500,
      quoteAsOfMs: clock.now(),
    });
    placeOptionOrderSpy.mockClear();
    placeOptionOrderSpy.mockResolvedValueOnce(restingFallbackBlowout);

    await engine.submitOrder({
      refId: '33333333-3333-4333-8333-333333333333',
      intent: makeIntent({
        optionId,
        action: 'STC',
        orderType: 'smart_chase',
        quantity: 2,
        smartMaxSteps: 1,
        smartStepIntervalMs: 200,
        smartFallbackToMarket: true,
        ackWideSpread: true,
      }),
    });
    brokerOrders = [restingFallbackBlowout];

    // Pre-cancel cached quote is fresh (200ms <= 1000ms) & healthy ($2.00 x $2.10), cancel succeeds immediately,
    // then the FORCED post-cancel quote re-fetch returns a blown-out flash stub quote ($0.05 x $3.10)!
    let postCancelFetchCalled = 0;
    getOptionQuotesSpy.mockImplementation(async () => {
      postCancelFetchCalled += 1;
      const stub = makeQuote({
        optionId,
        bidSubCents: 500, // $0.05 stub bid
        askSubCents: 31_000, // $3.10 blown-out ask
        markSubCents: 15_750,
        quoteAsOfMs: clock.now(),
      });
      return new Map([[optionId, stub]]);
    });
    cancelOptionOrderSpy.mockImplementationOnce(async () => {
      positions = [makePosition({ optionId, quantity: 2, availableQty: 2 })];
      return {
        ...restingFallbackBlowout,
        state: 'cancelled',
        remainingQuantity: 0,
      } satisfies BrokerOrder;
    });

    toasts.length = 0;
    await clock.advance(200);
    await new Promise<void>((r) => setImmediate(r));
    // Only the initial SMART limit order was placed — market fallback was ABORTED after post-cancel quote re-fetch!
    expect(placeOptionOrderSpy).toHaveBeenCalledTimes(1);
    expect(postCancelFetchCalled).toBe(1);
    expect(
      toasts.some(
        (t) =>
          /SMART Market Fallback Aborted/i.test(t.title) &&
          /NO resting order remains/i.test(t.detail ?? ''),
      ),
    ).toBe(true);

    // 4. SMART market fallback ALSO aborts when post-cancel quote refresh fails (rejects)
    const restingFallbackFail: BrokerOrder = {
      ...restingFallbackBlowout,
      brokerOrderId: 'brk-fb-fail-2',
      refId: '44444444-4444-4444-8444-444444444444',
    };
    brokerOrders = [];
    cachedQuote = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 21_000,
      markSubCents: 20_500,
      quoteAsOfMs: clock.now(),
    });
    placeOptionOrderSpy.mockClear();
    placeOptionOrderSpy.mockResolvedValueOnce(restingFallbackFail);
    getOptionQuotesSpy.mockImplementation(async () => {
      return new Map([[optionId, { ...cachedQuote!, quoteAsOfMs: clock.now() }]]);
    });

    await engine.submitOrder({
      refId: '44444444-4444-4444-8444-444444444444',
      intent: makeIntent({
        optionId,
        action: 'STC',
        orderType: 'smart_chase',
        quantity: 2,
        smartMaxSteps: 1,
        smartStepIntervalMs: 200,
        smartFallbackToMarket: true,
        ackWideSpread: true,
      }),
    });
    brokerOrders = [restingFallbackFail];

    getOptionQuotesSpy.mockImplementation(async () => {
      throw new Error('MCP quote stream hung');
    });
    cancelOptionOrderSpy.mockImplementationOnce(async () => {
      positions = [makePosition({ optionId, quantity: 2, availableQty: 2 })];
      return {
        ...restingFallbackFail,
        state: 'cancelled',
        remainingQuantity: 0,
      } satisfies BrokerOrder;
    });

    toasts.length = 0;
    await clock.advance(200);
    await new Promise<void>((r) => setImmediate(r));
    expect(placeOptionOrderSpy).toHaveBeenCalledTimes(1);
    expect(
      toasts.some(
        (t) =>
          /SMART Market Fallback Aborted/i.test(t.title) &&
          /Live quote refresh failed/i.test(t.detail ?? ''),
      ),
    ).toBe(true);

    // 5. flattenPosition throws ExecutionError(..., 'QUOTE_UNAVAILABLE', 422) on zero quote instead of clamping to $0.01
    brokerOrders = [];
    positions = [makePosition({ optionId, quantity: 2, availableQty: 2 })];
    cachedQuote = makeQuote({
      optionId,
      bidSubCents: 0,
      askSubCents: 0,
      markSubCents: 0,
      lastTradeSubCents: 0,
      quoteAsOfMs: clock.now(),
    });
    getOptionQuotesSpy.mockResolvedValue(new Map([[optionId, cachedQuote]]));
    cancelOptionOrderSpy.mockClear();
    placeOptionOrderSpy.mockClear();

    let zeroFlattenErr: unknown = null;
    try {
      await engine.flattenPosition({ accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 });
    } catch (err) {
      zeroFlattenErr = err;
    }
    expect(zeroFlattenErr).toBeInstanceOf(ExecutionError);
    expect((zeroFlattenErr as ExecutionError).code).toBe('QUOTE_UNAVAILABLE');
    expect((zeroFlattenErr as ExecutionError).statusCode).toBe(422);
    expect(cancelOptionOrderSpy).not.toHaveBeenCalled();
    expect(placeOptionOrderSpy).not.toHaveBeenCalled();

    // 5b. Post-cancel zero quote ALSO throws ExecutionError('QUOTE_UNAVAILABLE', 422) and NEVER submits $0.01 limit!
    cachedQuote = makeQuote({
      optionId,
      bidSubCents: 20_000,
      askSubCents: 21_000,
      markSubCents: 20_500,
      quoteAsOfMs: clock.now(),
    });
    const restingBeforeZero: BrokerOrder = {
      ...restingFallbackBlowout,
      brokerOrderId: 'brk-zero-post-cancel',
      refId: '55555555-5555-4555-8555-555555555556',
      quantity: 1,
      remainingQuantity: 1,
    };
    brokerOrders = [restingBeforeZero];
    getOptionOrdersSpy.mockResolvedValue([restingBeforeZero]);
    cancelOptionOrderSpy.mockImplementation(async (brokerOrderId: string) => {
      await clock.advance(1_500);
      const cancelledOrder: BrokerOrder = {
        ...restingBeforeZero,
        brokerOrderId,
        state: 'cancelled',
        remainingQuantity: 0,
      };
      brokerOrders = [cancelledOrder];
      getOptionOrdersSpy.mockResolvedValue([cancelledOrder]);
      // Quote collapses to $0.00 during cancel!
      cachedQuote = makeQuote({
        optionId,
        bidSubCents: 0,
        askSubCents: 0,
        markSubCents: 0,
        lastTradeSubCents: 0,
        quoteAsOfMs: clock.now(),
      });
      getOptionQuotesSpy.mockResolvedValue(new Map([[optionId, cachedQuote]]));
      return cancelledOrder;
    });
    let postCancelZeroErr: unknown = null;
    try {
      await engine.flattenPosition({ accountNumber: 'ACCT-A', optionId, aggressionTicks: 1 });
    } catch (err) {
      postCancelZeroErr = err;
    }
    expect(postCancelZeroErr).toBeInstanceOf(ExecutionError);
    expect((postCancelZeroErr as ExecutionError).code).toBe('QUOTE_UNAVAILABLE');
    expect((postCancelZeroErr as ExecutionError).statusCode).toBe(422);
    expect(placeOptionOrderSpy).not.toHaveBeenCalled();

    // 6. cancelEpochs map is bounded to MAX_CANCEL_EPOCHS (1000)
    const internalEngine = engine as unknown as {
      bumpCancelEpoch: (optId?: string) => void;
      cancelEpochs: Map<string, number>;
    };
    for (let idx = 0; idx < 1_200; idx++) {
      internalEngine.bumpCancelEpoch(`opt-bounded-${idx}`);
    }
    expect(internalEngine.cancelEpochs.size).toBeLessThanOrEqual(1_000);

    rateGovernor.dispose();
    ledger.close();
  });

  it('hardens multi-leg spreads: startup lock, portfolio isolation, STO collateral math, DTE/session/closeQty/ticks, leg locks, cache upsert, and reconciliation', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS); // Tue 2026-06-16 11:00 ET
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(
      {
        ...DEFAULT_RISK_POLICY,
        mode: 'LIVE',
        capSizingMode: 'FIXED',
        maxNotionalPerOrderCents: 100_000_000,
        allowShortOptions: true,
        require0dteAck: true,
      },
      clock.now(),
    );

    const account: Account = {
      accountNumber: 'ACCT-A',
      type: 'margin',
      brokerageAccountType: 'individual',
      agenticAllowed: true,
      optionLevel: 'level_3',
      state: 'active',
    };
    let activePortfolio: PortfolioSummary | null = {
      accountNumber: 'ACCT-A',
      totalValueCents: 10_000_000,
      equityValueCents: 5_000_000,
      optionsValueCents: 0,
      cashCents: 5_000_000,
      buyingPowerCents: 5_000_000,
      optionsBuyingPowerCents: 5_000_000,
      dayPnlCents: 0,
      dayPnlPct: 0,
      asOfMs: clock.now(),
    };
    const quotes = new Map<string, OptionContractQuote>([
      ['opt-call-600', makeQuote({ optionId: 'opt-call-600', symbol: 'SPX', strikeSubCents: 6_000_000, minTicks: STANDARD_MIN_TICKS })],
      ['opt-call-605', makeQuote({ optionId: 'opt-call-605', symbol: 'SPX', strikeSubCents: 6_050_000, minTicks: STANDARD_MIN_TICKS })],
    ]);
    let positions: OptionPosition[] = [];
    let brokerOrders: BrokerOrder[] = [];

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [account],
      getActiveAccountNumber: () => account.accountNumber,
      getPortfolio: () => activePortfolio,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: (id) => quotes.get(id) ?? null,
      upsertQuote: (q) => {
        quotes.set(q.optionId, q);
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (pos) => {
        positions = pos;
      },
    };

    const placeMultiLegSpy = vi.fn();
    const getOptionOrdersSpy = vi.fn(async () => brokerOrders);
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
      placeMultiLegOptionOrder: placeMultiLegSpy,
      getOptionOrders: getOptionOrdersSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      reconcilePollDelayMs: 5,
    });

    const baseLegs = [
      {
        optionId: 'opt-call-600',
        symbol: 'SPX',
        strikeSubCents: 6_000_000,
        expirationDate: '2026-06-26',
        optionType: 'call' as const,
        action: 'STO' as const,
        ratioQuantity: 1,
      },
      {
        optionId: 'opt-call-605',
        symbol: 'SPX',
        strikeSubCents: 6_050_000,
        expirationDate: '2026-06-26',
        optionType: 'call' as const,
        action: 'BTO' as const,
        ratioQuantity: 1,
      },
    ];

    // 1. Cross-account portfolio check: portfolio belonging to ACCT-B is ignored for ACCT-A -> PORTFOLIO_UNAVAILABLE
    activePortfolio = { ...activePortfolio, accountNumber: 'ACCT-B' };
    const wrongAcctEval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPX',
      strategy: 'bear_call_spread',
      direction: 'credit',
      legs: baseLegs,
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(wrongAcctEval.allowed).toBe(false);
    expect(wrongAcctEval.checks.some((c) => c.code === GUARD_CHECK_CODES.PORTFOLIO_UNAVAILABLE)).toBe(true);
    activePortfolio = { ...activePortfolio, accountNumber: 'ACCT-A' };

    // 2. Short collateral math: BTC MUST NEVER cover STO; shorter-dated BTO MUST NEVER cover STO
    const validDefinedRisk = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPX',
      strategy: 'bear_call_spread',
      direction: 'credit',
      legs: baseLegs,
      quantity: 1,
      limitPriceSubCents: 10_000, // $1.00 credit on $5 wide call spread -> $400 risk (40_000 cents)
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(validDefinedRisk.allowed).toBe(true);
    expect(validDefinedRisk.estimatedCollateralCents).toBe(40_000);

    // STO + BTC (closing existing short) -> STO is UNCOVERED -> full naked short call collateral (~$12,000 = 1_200_000 cents)
    positions = [
      makePosition({
        optionId: 'opt-call-605',
        symbol: 'SPX',
        positionType: 'short',
        quantity: 2,
        availableQty: 2,
      }),
    ];
    const btcDoesNotCoverSto = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPX',
      strategy: 'custom',
      direction: 'credit',
      legs: [
        baseLegs[0]!,
        { ...baseLegs[1]!, action: 'BTC' },
      ],
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(btcDoesNotCoverSto.estimatedCollateralCents).toBeGreaterThanOrEqual(1_200_000);

    // STO (2026-07-17) + shorter-dated BTO (2026-06-26) -> STO is UNCOVERED -> full naked collateral
    const shorterBtoUncovered = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPX',
      strategy: 'calendar',
      direction: 'credit',
      legs: [
        { ...baseLegs[0]!, expirationDate: '2026-07-17' },
        { ...baseLegs[1]!, expirationDate: '2026-06-26' },
      ],
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(shorterBtoUncovered.estimatedCollateralCents).toBeGreaterThanOrEqual(1_200_000);

    // 3. Enforce dte < 0 (CONTRACT_EXPIRED), invalid nickel tick ($1.03), and computeAvailableCloseQty on STC/BTC
    const expiredEval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPX',
      strategy: 'bear_call_spread',
      direction: 'credit',
      legs: [
        { ...baseLegs[0]!, expirationDate: '2026-06-10' },
        baseLegs[1]!,
      ],
      quantity: 1,
      limitPriceSubCents: 10_300, // invalid nickel increment ($1.03)
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(expiredEval.checks.some((c) => c.code === GUARD_CHECK_CODES.CONTRACT_EXPIRED)).toBe(true);
    expect(expiredEval.checks.some((c) => c.code === GUARD_CHECK_CODES.INVALID_TICK_INCREMENT)).toBe(true);

    // Closing leg exceeds available close qty due to working broker close order
    positions = [
      makePosition({
        optionId: 'opt-call-600',
        symbol: 'SPX',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
      }),
    ];
    brokerOrders = [
      {
        brokerOrderId: 'brk-close-1',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPX',
        legs: [{ optionId: 'opt-call-600', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 10_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      },
    ];
    const overCloseEval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPX',
      strategy: 'custom',
      direction: 'credit',
      legs: [
        { ...baseLegs[0]!, action: 'STC' },
        { ...baseLegs[1]!, action: 'BTO' },
      ],
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(overCloseEval.checks.some((c) => c.code === GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY)).toBe(true);
    brokerOrders = [];

    // Symbol-aware session check: Tue 2026-06-16 16:05 ET -> SPY (ETF 4:15 PM) is open while AAPL (4:00 PM) is CLOSED
    const fourOhFiveEt = Date.UTC(2026, 5, 16, 20, 5, 0);
    clock.setNow(fourOhFiveEt);
    const spy405Eval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strategy: 'bull_call_spread',
      direction: 'debit',
      legs: [
        { ...baseLegs[0]!, optionId: 'opt-spy-1', symbol: 'SPY', action: 'BTO' },
        { ...baseLegs[1]!, optionId: 'opt-spy-2', symbol: 'SPY', action: 'STO' },
      ],
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(spy405Eval.checks.some((c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED)).toBe(false);
    const aapl405Eval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'AAPL',
      strategy: 'bull_call_spread',
      direction: 'debit',
      legs: [
        { ...baseLegs[0]!, optionId: 'opt-aapl-1', symbol: 'AAPL', action: 'BTO' },
        { ...baseLegs[1]!, optionId: 'opt-aapl-2', symbol: 'AAPL', action: 'STO' },
      ],
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
    });
    expect(aapl405Eval.checks.some((c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED)).toBe(true);
    clock.setNow(OPEN_MARKET_NOW_MS);

    // 4. Reject submitMultiLegOrder while startupReconciling is true
    (engine as unknown as { startupReconciling: boolean }).startupReconciling = true;
    await expect(
      engine.submitMultiLegOrder({
        refId: '11111111-1111-4111-8111-111111111111',
        intent: {
          accountNumber: 'ACCT-A',
          symbol: 'SPX',
          strategy: 'bear_call_spread',
          direction: 'credit',
          legs: baseLegs,
          quantity: 1,
          limitPriceSubCents: 10_500,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          ack0dte: false,
          ackWideSpread: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });
    (engine as unknown as { startupReconciling: boolean }).startupReconciling = false;

    // 5. ACK upserts brokerOrder into cache AND formats limitPrice using leg minTicks
    placeMultiLegSpy.mockResolvedValueOnce({
      brokerOrderId: 'brk-ml-1',
      refId: '22222222-2222-4222-8222-222222222222',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPX',
      legs: [
        { optionId: 'opt-call-600', side: 'sell', positionEffect: 'open', ratioQuantity: 1 },
        { optionId: 'opt-call-605', side: 'buy', positionEffect: 'open', ratioQuantity: 1 },
      ],
      isMultiLeg: true,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 10_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const mlRes = await engine.submitMultiLegOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPX',
        strategy: 'bear_call_spread',
        direction: 'credit',
        legs: baseLegs,
        quantity: 1,
        limitPriceSubCents: 10_500,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: false,
      },
    });
    expect(mlRes.order.state).toBe('ACCEPTED_WORKING');
    expect(brokerOrders.some((b) => b.brokerOrderId === 'brk-ml-1')).toBe(true);
    expect((placeMultiLegSpy.mock.calls[0]![0] as { limitPriceDecimal: string }).limitPriceDecimal).toBe('1.05');

    // 6. Ambiguous submit error marks RECONCILING and reconciles multi-leg order by fallback tuple (even without refId echo)
    const ambigBrokerOrder: BrokerOrder = {
      brokerOrderId: 'brk-ml-ambig',
      refId: null, // omitted by broker -> exercises multi-leg tuple fallback!
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPX',
      legs: [
        { optionId: 'opt-call-600', side: 'sell', positionEffect: 'open', ratioQuantity: 1 },
        { optionId: 'opt-call-605', side: 'buy', positionEffect: 'open', ratioQuantity: 1 },
      ],
      isMultiLeg: true,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 11_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    placeMultiLegSpy.mockRejectedValueOnce(new Error('504 Gateway Timeout'));
    getOptionOrdersSpy.mockResolvedValueOnce([ambigBrokerOrder]);
    const recRes = await engine.submitMultiLegOrder({
      refId: '33333333-3333-4333-8333-333333333333',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPX',
        strategy: 'bear_call_spread',
        direction: 'credit',
        legs: baseLegs,
        quantity: 1,
        limitPriceSubCents: 11_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: false,
      },
    });
    expect(recRes.order.state).toBe('ACCEPTED_WORKING');
    expect(recRes.order.brokerOrderId).toBe('brk-ml-ambig');

    // 7. Active saga on leg 2 blocks multi-leg submission atomically
    ledger.insertSaga({
      id: 'saga-leg2-lock',
      sagaType: 'REPLACE',
      accountNumber: 'ACCT-A',
      optionId: 'opt-call-605',
      state: 'RUNNING',
      context: {},
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    await expect(
      engine.submitMultiLegOrder({
        refId: '44444444-4444-4444-8444-444444444444',
        intent: {
          accountNumber: 'ACCT-A',
          symbol: 'SPX',
          strategy: 'bear_call_spread',
          direction: 'credit',
          legs: baseLegs,
          quantity: 1,
          limitPriceSubCents: 10_500,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          ack0dte: false,
          ackWideSpread: false,
        },
      }),
    ).rejects.toMatchObject({ code: 'CONTRACT_LOCKED', statusCode: 409 });

    ledger.close();
  });

  it('walkOrder Path A transitions localParent to REPLACING before replaceOptionOrder so ambiguous timeout runs recovery', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({ bidSubCents: 20_000, askSubCents: 22_000, quoteAsOfMs: clock.now() });
    const brokerOrder: BrokerOrder = {
      brokerOrderId: 'brk-patha-1',
      refId: '55555555-5555-4555-8555-555555555555',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_500,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    let brokerOrders: BrokerOrder[] = [brokerOrder];
    const localParent = ledger.insertOrder({
      id: 'local-patha-1',
      refId: brokerOrder.refId!,
      payloadHash: 'hash-patha',
      brokerOrderId: brokerOrder.brokerOrderId,
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      assetClass: 'option',
      symbol: 'SPY',
      optionId: quote.optionId,
      contractLabel: 'SPY 2026-06-26 $550C',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 1,
      filledQuantity: 0,
      limitPriceSubCents: 20_500,
      multiplier: 100,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    let stateAtReplaceCall: string | undefined;
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
      replaceOptionOrder: vi.fn(async () => {
        stateAtReplaceCall = ledger.findOrderById(localParent.id)?.state;
        throw new Error('504 Gateway Timeout during replace');
      }),
      // Broker unreachable during recovery -> forces NEEDS_MANUAL_INTERVENTION (only reachable if REPLACING!)
      getOptionOrders: vi.fn(async () => {
        throw new Error('broker temporarily unreachable');
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });

    await expect(
      engine.walkOrder({
        brokerOrderId: brokerOrder.brokerOrderId,
        newLimitPriceSubCents: 21_000,
        ackCollarOverride: false,
      }),
    ).rejects.toThrow(/504 Gateway Timeout/);

    expect(stateAtReplaceCall).toBe('REPLACING');
    expect(ledger.findOrderById(localParent.id)?.state).toBe('NEEDS_MANUAL_INTERVENTION');
    expect(ledger.listActiveSagas()).toHaveLength(0);

    ledger.close();
  });

  it('Round-2 H-2 & M-4: persists multi-leg option IDs in SQLite across restart (locking/unlocking leg 2), preempts submitMultiLegOrder on CancelEpoch with watchPendingCancelSettlement, and counts roll-spread daily opening exposure', async () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowShortOptions: true, maxNotionalPerOrderCents: 10_000_000 },
      clock.now(),
    );

    const leg1Id = 'opt-roll-close-leg1';
    const leg2Id = 'opt-roll-open-leg2';
    const positions: OptionPosition[] = [
      makePosition({
        optionId: leg1Id,
        symbol: 'SPY',
        expirationDate: '2026-06-26',
        strikeSubCents: 5_500_000,
        optionType: 'call',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
      }),
    ];
    let brokerOrders: BrokerOrder[] = [];
    const quotes = new Map<string, OptionContractQuote>([
      [leg1Id, makeQuote({ optionId: leg1Id, symbol: 'SPY', expirationDate: '2026-06-26', strikeSubCents: 5_500_000 })],
      [leg2Id, makeQuote({ optionId: leg2Id, symbol: 'SPY', expirationDate: '2026-07-17', strikeSubCents: 5_600_000 })],
    ]);

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 20_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 15_000_000,
        buyingPowerCents: 15_000_000,
        optionsBuyingPowerCents: 15_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: (id) => quotes.get(id) ?? null,
      upsertQuote: (q) => quotes.set(q.optionId, q),
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    // 1. Roll spread with leg 0 closing (STC) and leg 1 opening (BTO) lands in RECONCILING after timeout
    const mcp1 = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
      placeMultiLegOptionOrder: vi.fn(async () => {
        throw new Error('504 Gateway Timeout');
      }),
      getOptionOrders: vi.fn(async () => {
        throw new Error('broker down');
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine1 = new ExecutionEngine({
      ledger,
      mcpClient: mcp1,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
      reconcilePollDelayMs: 0,
    });

    const rollRes = await engine1.submitMultiLegOrder({
      refId: 'aaaaaaaa-1111-4111-8111-111111111111',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'custom',
        direction: 'debit',
        quantity: 2,
        limitPriceSubCents: 15_000, // $1.50 * 2 * 100 = $300 = 30_000 cents
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: false,
        legs: [
          {
            optionId: leg1Id,
            symbol: 'SPY',
            strikeSubCents: 5_500_000,
            expirationDate: '2026-06-26',
            optionType: 'call',
            action: 'STC',
            ratioQuantity: 1,
          },
          {
            optionId: leg2Id,
            symbol: 'SPY',
            strikeSubCents: 5_600_000,
            expirationDate: '2026-07-17',
            optionType: 'call',
            action: 'BTO',
            ratioQuantity: 1,
          },
        ],
      },
    });
    expect(rollRes.order.state).toBe('RECONCILING');
    expect(rollRes.order.positionEffect).toBe('close'); // leg 0 is STC!

    // M-4: Roll spread with leg 0 closing and leg 1 opening MUST count its opening_exposure_cents in daily open notional!
    expect(ledger.computeDailyOpenNotionalUsedCents(clock.now() - 10_000, 'ACCT-A')).toBe(30_000);

    // 2. Simulate full crash/restart: brand-new ExecutionEngine on same SQLite DB
    const mcp2 = {
      getTransportState: () => 'DISCONNECTED',
      getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
    } as unknown as OfficialRobinhoodMcpClient;
    const engine2 = new ExecutionEngine({
      ledger,
      mcpClient: mcp2,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });
    await engine2.reconcileOnStartup();

    // Leg 2 is STILL detected as locked in SQLite after restart!
    const leg2Locks = ledger.findLockingOrdersByOptionId(leg2Id, undefined, 'ACCT-A');
    expect(leg2Locks).toHaveLength(1);
    expect(leg2Locks[0]?.id).toBe(rollRes.order.id);

    // forceUnlockContract on leg 2 unlocks the stuck multi-leg order!
    const unlocked = engine2.forceUnlockContract(leg2Id, 'Verified at broker', undefined, 'ACCT-A');
    expect(unlocked).toHaveLength(1);
    expect(unlocked[0]?.id).toBe(rollRes.order.id);
    expect(ledger.findLockingOrdersByOptionId(leg2Id, undefined, 'ACCT-A')).toHaveLength(0);

    // 3. submitMultiLegOrder CancelEpoch preemption during flight + watchPendingCancelSettlement on unexpanded ACK
    let resolvePlace!: (bo: BrokerOrder) => void;
    const placeStarted = new Promise<void>((res) => {
      // resolved inside mock
      void res;
    });
    void placeStarted;
    let signalPlaceStarted!: () => void;
    const placeStartedPromise = new Promise<void>((r) => {
      signalPlaceStarted = r;
    });
    const cancelSpy = vi.fn(async () => ({ cancelled: true as const, brokerOrderId: 'brk-ml-preempt' }));
    const getOptionOrderById = vi.fn(async (): Promise<BrokerOrder> => ({
      brokerOrderId: 'brk-ml-preempt',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [
        { optionId: leg1Id, side: 'sell', positionEffect: 'close', ratioQuantity: 1 },
        { optionId: leg2Id, side: 'buy', positionEffect: 'open', ratioQuantity: 1 },
      ],
      isMultiLeg: true,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 0,
      limitPriceSubCents: 10_000,
      direction: 'debit',
      timeInForce: 'gfd',
      state: 'cancelled',
      isCancelable: false,
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    }));
    const mcp3 = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
      placeMultiLegOptionOrder: vi.fn(() => {
        signalPlaceStarted();
        return new Promise<BrokerOrder>((resolve) => {
          resolvePlace = resolve;
        });
      }),
      cancelOptionOrder: cancelSpy,
      getOptionOrderById,
      getOptionOrders: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine3 = new ExecutionEngine({
      ledger,
      mcpClient: mcp3,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });

    const mlPromise = engine3.submitMultiLegOrder({
      refId: 'bbbbbbbb-2222-4222-8222-222222222222',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'custom',
        direction: 'debit',
        quantity: 1,
        limitPriceSubCents: 10_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: false,
        legs: [
          {
            optionId: leg1Id,
            symbol: 'SPY',
            strikeSubCents: 5_500_000,
            expirationDate: '2026-06-26',
            optionType: 'call',
            action: 'STC',
            ratioQuantity: 1,
          },
          {
            optionId: leg2Id,
            symbol: 'SPY',
            strikeSubCents: 5_600_000,
            expirationDate: '2026-07-17',
            optionType: 'call',
            action: 'BTO',
            ratioQuantity: 1,
          },
        ],
      },
    });
    await placeStartedPromise;

    // Bump ONLY leg 2's cancelEpoch while placeMultiLegOptionOrder is in flight!
    (engine3 as unknown as { bumpCancelEpoch: (optId?: string) => void }).bumpCancelEpoch(leg2Id);

    resolvePlace({
      brokerOrderId: 'brk-ml-preempt',
      refId: 'bbbbbbbb-2222-4222-8222-222222222222',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [
        { optionId: leg1Id, side: 'sell', positionEffect: 'close', ratioQuantity: 1 },
        { optionId: leg2Id, side: 'buy', positionEffect: 'open', ratioQuantity: 1 },
      ],
      isMultiLeg: true,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 10_000,
      direction: 'debit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isCancelable: true,
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });

    const mlResult = await mlPromise;
    expect(cancelSpy).toHaveBeenCalledWith('brk-ml-preempt', 'ACCT-A');
    expect(mlResult.order.state).toBe('CANCEL_REQUESTED');

    // Advance FakeClock past first watchPendingCancelSettlement backoff (250ms) -> settles to CANCELLED!
    await clock.advance(300);
    expect(getOptionOrderById).toHaveBeenCalledWith('brk-ml-preempt', 'ACCT-A');
    expect(ledger.findOrderById(mlResult.order.id)?.state).toBe('CANCELLED');

    engine3.abortAllActiveChases();
    ledger.close();
  });

  it('Round-2 H-3: evaluates multi-leg short collateral subtracting package credit ONCE and summing different-expiration wings', () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowShortOptions: true, maxNotionalPerOrderCents: 50_000_000 },
      clock.now(),
    );
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 50_000_000,
        equityValueCents: 0,
        optionsValueCents: 0,
        cashCents: 50_000_000,
        buyingPowerCents: 50_000_000,
        optionsBuyingPowerCents: 50_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => [],
      getQuote: () => null,
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });

    // 1. Covered put vertical ($5 wide = $500) + 1 uncovered STO $90 put ($9,000) for $4.00 package credit ($400):
    //    Total gross = 50_000 + 900_000 = 950_000 cents. Subtract package credit ONCE -> 910_000 cents (NOT 870_000!).
    const ratioPutEval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strategy: 'custom',
      direction: 'credit',
      quantity: 1,
      limitPriceSubCents: 40_000, // $4.00 credit
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
      legs: [
        { optionId: 'p-100', symbol: 'SPY', strikeSubCents: 1_000_000, expirationDate: '2026-07-17', optionType: 'put', action: 'STO', ratioQuantity: 1 },
        { optionId: 'p-95', symbol: 'SPY', strikeSubCents: 950_000, expirationDate: '2026-07-17', optionType: 'put', action: 'BTO', ratioQuantity: 1 },
        { optionId: 'p-90', symbol: 'SPY', strikeSubCents: 900_000, expirationDate: '2026-07-17', optionType: 'put', action: 'STO', ratioQuantity: 1 },
      ],
    });
    expect(ratioPutEval.estimatedCollateralCents).toBe(910_000);

    // 2. 2x uncovered STO puts ($100P each = $20,000 gross) for $5.00 credit ($500):
    //    Subtract package credit ONCE -> 1_950_000 cents (NOT 1_900_000!).
    const doubleUncoveredPut = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strategy: 'custom',
      direction: 'credit',
      quantity: 1,
      limitPriceSubCents: 50_000, // $5.00 credit
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
      legs: [
        { optionId: 'p-100a', symbol: 'SPY', strikeSubCents: 1_000_000, expirationDate: '2026-07-17', optionType: 'put', action: 'STO', ratioQuantity: 2 },
        { optionId: 'c-200', symbol: 'SPY', strikeSubCents: 2_000_000, expirationDate: '2026-07-17', optionType: 'call', action: 'BTO', ratioQuantity: 1 },
      ],
    });
    expect(doubleUncoveredPut.estimatedCollateralCents).toBe(1_950_000);

    // 3. Iron Condor SAME expiration: $5 wide call ($500) & $10 wide put ($1,000), $3.00 credit ($300)
    //    Same expiration -> Math.max(50_000, 100_000) - 30_000 = 70_000 cents!
    const sameExpCondor = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strategy: 'iron_condor',
      direction: 'credit',
      quantity: 1,
      limitPriceSubCents: 30_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
      legs: [
        { optionId: 'ic-c-600', symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-07-17', optionType: 'call', action: 'STO', ratioQuantity: 1 },
        { optionId: 'ic-c-605', symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-07-17', optionType: 'call', action: 'BTO', ratioQuantity: 1 },
        { optionId: 'ic-p-550', symbol: 'SPY', strikeSubCents: 5_500_000, expirationDate: '2026-07-17', optionType: 'put', action: 'STO', ratioQuantity: 1 },
        { optionId: 'ic-p-540', symbol: 'SPY', strikeSubCents: 5_400_000, expirationDate: '2026-07-17', optionType: 'put', action: 'BTO', ratioQuantity: 1 },
      ],
    });
    expect(sameExpCondor.estimatedCollateralCents).toBe(70_000);

    // 4. Different-expiration call vertical (2026-07-17, $5 wide) + put vertical (2026-08-21, $10 wide), $3.00 credit:
    //    Different expirations -> SUM(50_000 + 100_000) - 30_000 = 120_000 cents!
    const diffExpCondor = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strategy: 'custom',
      direction: 'credit',
      quantity: 1,
      limitPriceSubCents: 30_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: false,
      legs: [
        { optionId: 'dc-c-600', symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-07-17', optionType: 'call', action: 'STO', ratioQuantity: 1 },
        { optionId: 'dc-c-605', symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-07-17', optionType: 'call', action: 'BTO', ratioQuantity: 1 },
        { optionId: 'dc-p-550', symbol: 'SPY', strikeSubCents: 5_500_000, expirationDate: '2026-08-21', optionType: 'put', action: 'STO', ratioQuantity: 1 },
        { optionId: 'dc-p-540', symbol: 'SPY', strikeSubCents: 5_400_000, expirationDate: '2026-08-21', optionType: 'put', action: 'BTO', ratioQuantity: 1 },
      ],
    });
    expect(diffExpCondor.estimatedCollateralCents).toBe(120_000);

    ledger.close();
  });

  it('Round-2 H-4 & M-3: options native replace timeout recovery re-binds brk-new when brk-old is cancelled, escalates if open-orders fetch fails, and starts watchPendingCancelSettlement on preemption unexpanded ACKs', async () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', maxNotionalPerOrderCents: 5_000_000 },
      clock.now(),
    );
    const quote = makeQuote({ bidSubCents: 20_000, askSubCents: 21_000, quoteAsOfMs: clock.now() });
    let brokerOrders: BrokerOrder[] = [
      {
        brokerOrderId: 'brk-opt-old',
        refId: 'cccccccc-3333-4333-8333-333333333333',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 20_500,
        direction: 'debit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isCancelable: true,
        isReplaceable: true,
        createdAtMs: clock.now() - 5_000,
        updatedAtMs: clock.now() - 5_000,
      },
    ];
    const localParent = ledger.insertOrder({
      id: 'local-opt-h4',
      refId: 'cccccccc-3333-4333-8333-333333333333',
      payloadHash: 'hash-h4-opt',
      brokerOrderId: 'brk-opt-old',
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      assetClass: 'option',
      symbol: 'SPY',
      optionId: quote.optionId,
      contractLabel: 'SPY 2026-06-26 $550C',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 2,
      filledQuantity: 0,
      limitPriceSubCents: 20_500,
      multiplier: 100,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now() - 5_000,
      updatedAtMs: clock.now() - 5_000,
    });

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const getOptionOrderById = vi.fn(async (id: string): Promise<BrokerOrder | null> => {
      if (id === 'brk-opt-old') {
        return {
          ...brokerOrders[0]!,
          brokerOrderId: 'brk-opt-old',
          state: 'cancelled',
          remainingQuantity: 0,
        };
      }
      if (id === 'brk-opt-new') {
        return {
          ...brokerOrders[0]!,
          brokerOrderId: 'brk-opt-new',
          state: 'cancelled',
          remainingQuantity: 0,
        };
      }
      return null;
    });
    const getOptionOrders = vi.fn(async (): Promise<BrokerOrder[]> => [
      {
        brokerOrderId: 'brk-opt-new',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 2,
        processedQuantity: 1,
        remainingQuantity: 1,
        limitPriceSubCents: 21_000,
        direction: 'debit',
        timeInForce: 'gfd',
        state: 'partially_filled',
        isCancelable: true,
        isReplaceable: true,
        createdAtMs: clock.now() + 100,
        updatedAtMs: clock.now() + 100,
      },
    ]);

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
      replaceOptionOrder: vi.fn(async () => {
        throw new Error('504 Gateway Timeout');
      }),
      getOptionOrderById,
      getOptionOrders,
      cancelOptionOrder: vi.fn(async (id: string) => ({ cancelled: true as const, brokerOrderId: id })),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });

    // H-4 Case 1: brk-opt-old is cancelled, open orders reveal brk-opt-new -> re-binds instead of unlocking!
    await expect(
      engine.walkOrder({
        brokerOrderId: 'brk-opt-old',
        newLimitPriceSubCents: 21_000,
        ackCollarOverride: false,
      }),
    ).rejects.toThrow(/504 Gateway Timeout/);

    const rebound = ledger.findOrderById(localParent.id);
    expect(rebound?.brokerOrderId).toBe('brk-opt-new');
    expect(rebound?.state).toBe('PARTIALLY_FILLED');
    expect(rebound?.filledQuantity).toBe(1);
    expect(rebound?.limitPriceSubCents).toBe(21_000);

    // H-4 Case 2: brk-opt-new is cancelled AND open-orders check throws -> escalates to NEEDS_MANUAL_INTERVENTION!
    getOptionOrders.mockRejectedValueOnce(new Error('503 open orders unavailable'));
    await expect(
      engine.walkOrder({
        brokerOrderId: 'brk-opt-new',
        newLimitPriceSubCents: 21_500,
        ackCollarOverride: false,
      }),
    ).rejects.toThrow(/504 Gateway Timeout/);
    expect(ledger.findOrderById(localParent.id)?.state).toBe('NEEDS_MANUAL_INTERVENTION');

    // M-3: submitOrder preemption cancel returning unexpanded { cancelled: true } starts watchPendingCancelSettlement
    ledger.updateOrder(localParent.id, { state: 'CANCELLED', updatedAtMs: clock.now() });
    let resolveSubmit!: (bo: BrokerOrder) => void;
    let signalSubmitStarted!: () => void;
    const submitStarted = new Promise<void>((r) => {
      signalSubmitStarted = r;
    });
    (mcpClient as unknown as Record<string, unknown>)['placeOptionOrder'] = vi.fn(() => {
      signalSubmitStarted();
      return new Promise<BrokerOrder>((resolve) => {
        resolveSubmit = resolve;
      });
    });
    getOptionOrderById.mockImplementationOnce(async () => ({
      brokerOrderId: 'brk-preempt-watch',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 0,
      limitPriceSubCents: 20_500,
      direction: 'debit',
      timeInForce: 'gfd',
      state: 'cancelled',
      isCancelable: false,
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    }));

    const submitP = engine.submitOrder({
      refId: 'dddddddd-4444-4444-8444-444444444444',
      intent: makeIntent({ limitPriceSubCents: 20_500 }),
    });
    await submitStarted;
    (engine as unknown as { bumpCancelEpoch: (optId?: string) => void }).bumpCancelEpoch(quote.optionId);
    resolveSubmit({
      brokerOrderId: 'brk-preempt-watch',
      refId: 'dddddddd-4444-4444-8444-444444444444',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 1,
      processedQuantity: 0,
      remainingQuantity: 1,
      limitPriceSubCents: 20_500,
      direction: 'debit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isCancelable: true,
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    });
    const submitRes = await submitP;
    expect(submitRes.order.state).toBe('CANCEL_REQUESTED');

    // Advance FakeClock -> watchPendingCancelSettlement polls & settles to CANCELLED!
    await clock.advance(300);
    expect(ledger.findOrderById(submitRes.order.id)?.state).toBe('CANCELLED');

    engine.abortAllActiveChases();
    ledger.close();
  });

  it('second-opinion regression: multi-leg CONTRACT_LOCKED on leg 1+ and ratio/non-leg0 closing inventory deduction', async () => {
    const ledger = new SqliteLedger(':memory:');
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', maxNotionalPerOrderCents: 5_000_000 },
      clock.now(),
    );

    const leg0Id = 'opt-ml-leg0';
    const leg1Id = 'opt-ml-leg1';
    const leg0bId = 'opt-ml-leg0b';
    const leg2Id = 'opt-ml-leg2';
    const quote0 = makeQuote({
      optionId: leg0Id,
      bidSubCents: 20_000,
      askSubCents: 21_000,
      quoteAsOfMs: clock.now(),
    });
    const quote1 = makeQuote({
      optionId: leg1Id,
      bidSubCents: 10_000,
      askSubCents: 11_000,
      quoteAsOfMs: clock.now(),
    });
    const quote2 = makeQuote({
      optionId: leg2Id,
      bidSubCents: 15_000,
      askSubCents: 16_000,
      quoteAsOfMs: clock.now(),
    });

    // Multi-leg order #1 in RECONCILING (a CONTRACT_LOCKING_STATES state) closing
    // ratio 2 of leg0 (STC) and ratio 1 of leg1 (BTC), with order quantity 1.
    ledger.insertOrder(
      {
        id: 'local-ml-lock-close',
        refId: 'eeeeeeee-5555-4555-8555-555555555555',
        payloadHash: 'hash-ml-lock-close',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'ACCT-A',
        assetClass: 'option',
        symbol: 'SPY',
        optionId: leg0Id,
        contractLabel: 'SPY ratio spread',
        action: 'STC',
        orderType: 'limit',
        side: 'sell',
        positionEffect: 'close',
        quantity: 1,
        filledQuantity: 0,
        limitPriceSubCents: 10_000,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: clock.now() - 2_000,
        updatedAtMs: clock.now() - 2_000,
      },
      {
        multiLegLegs: [
          {
            optionId: leg0Id,
            symbol: 'SPY',
            strikeSubCents: 5_500_000,
            expirationDate: '2026-06-26',
            optionType: 'call',
            action: 'STC',
            ratioQuantity: 2,
          },
          {
            optionId: leg1Id,
            symbol: 'SPY',
            strikeSubCents: 5_600_000,
            expirationDate: '2026-06-26',
            optionType: 'call',
            action: 'BTC',
            ratioQuantity: 1,
          },
        ],
      },
    );

    // Multi-leg order #2 in RECONCILING where leg0 is closing (STC) and leg1 (leg2Id) is OPENING (STO).
    ledger.insertOrder(
      {
        id: 'local-ml-lock-mixed',
        refId: 'ffffffff-6666-4666-8666-666666666666',
        payloadHash: 'hash-ml-lock-mixed',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'ACCT-A',
        assetClass: 'option',
        symbol: 'SPY',
        optionId: leg0bId,
        contractLabel: 'SPY roll spread',
        action: 'STC',
        orderType: 'limit',
        side: 'sell',
        positionEffect: 'close',
        quantity: 1,
        filledQuantity: 0,
        limitPriceSubCents: 5_000,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: clock.now() - 2_000,
        updatedAtMs: clock.now() - 2_000,
      },
      {
        multiLegLegs: [
          {
            optionId: leg0bId,
            symbol: 'SPY',
            strikeSubCents: 5_400_000,
            expirationDate: '2026-06-26',
            optionType: 'call',
            action: 'STC',
            ratioQuantity: 1,
          },
          {
            optionId: leg2Id,
            symbol: 'SPY',
            strikeSubCents: 5_700_000,
            expirationDate: '2026-06-26',
            optionType: 'call',
            action: 'STO',
            ratioQuantity: 1,
          },
        ],
      },
    );

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [
        makePosition({
          optionId: leg0Id,
          positionType: 'long',
          quantity: 2,
          availableQty: 2,
          strikeSubCents: 5_500_000,
        }),
        makePosition({
          optionId: leg1Id,
          positionType: 'short',
          quantity: 1,
          availableQty: 1,
          strikeSubCents: 5_600_000,
        }),
        makePosition({
          optionId: leg2Id,
          positionType: 'long',
          quantity: 1,
          availableQty: 1,
          strikeSubCents: 5_700_000,
        }),
      ],
      getBrokerOrders: () => [],
      getQuote: (optId) => (optId === leg1Id ? quote1 : optId === leg2Id ? quote2 : quote0),
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
    } as unknown as OfficialRobinhoodMcpClient;
    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });

    // (1) Single-leg preview targeting leg1 (non-first leg) must trigger BOTH
    //     CONTRACT_LOCKED (remapped multi-leg order not shadowed by leg0 row)
    //     AND EXCEEDS_AVAILABLE_SHORT_QTY (seenIds not poisoned by leg0 row).
    const leg1Preview = await engine.previewOrder(
      makeIntent({
        optionId: leg1Id,
        action: 'BTC',
        quantity: 1,
        limitPriceSubCents: 10_500,
      }),
    );
    const leg1Codes = leg1Preview.evaluation.checks.filter((c) => !c.allowed).map((c) => c.code);
    expect(leg1Codes).toContain(GUARD_CHECK_CODES.CONTRACT_LOCKED);
    expect(leg1Codes).toContain(GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHORT_QTY);

    // (2) Single-leg preview targeting leg0 must deduct ratioQuantity (2 * 1 = 2),
    //     not raw order.quantity (1), so closing 1 more against a 2-contract long fails.
    const leg0Preview = await engine.previewOrder(
      makeIntent({
        optionId: leg0Id,
        action: 'STC',
        quantity: 1,
        limitPriceSubCents: 20_500,
      }),
    );
    const leg0Codes = leg0Preview.evaluation.checks.filter((c) => !c.allowed).map((c) => c.code);
    expect(leg0Codes).toContain(GUARD_CHECK_CODES.CONTRACT_LOCKED);
    expect(leg0Codes).toContain(GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY);

    // (3) Single-leg STC targeting leg2Id where multi-leg #2 has leg0=STC (close) and leg1=STO (open):
    //     must trigger CONTRACT_LOCKED without falsely triggering EXCEEDS_AVAILABLE_LONG_QTY.
    const leg2Preview = await engine.previewOrder(
      makeIntent({
        optionId: leg2Id,
        action: 'STC',
        quantity: 1,
        limitPriceSubCents: 15_500,
      }),
    );
    const leg2Codes = leg2Preview.evaluation.checks.filter((c) => !c.allowed).map((c) => c.code);
    expect(leg2Codes).toContain(GUARD_CHECK_CODES.CONTRACT_LOCKED);
    expect(leg2Codes).not.toContain(GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY);

    // (4) Multi-leg guard evaluation closing both leg0Id (STC) and leg1Id (BTC) must deduct
    //     ratio 2 on leg0Id and ratio 1 on leg1Id from the RECONCILING multi-leg order.
    const multiLegEval = engine.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      quantity: 1,
      limitPriceSubCents: 10_000,
      direction: 'credit',
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: true,
      legs: [
        {
          optionId: leg0Id,
          symbol: 'SPY',
          strikeSubCents: 5_500_000,
          expirationDate: '2026-06-26',
          optionType: 'call',
          action: 'STC',
          ratioQuantity: 1,
        },
        {
          optionId: leg1Id,
          symbol: 'SPY',
          strikeSubCents: 5_600_000,
          expirationDate: '2026-06-26',
          optionType: 'call',
          action: 'BTC',
          ratioQuantity: 1,
        },
      ],
    });
    const multiLegCodes = multiLegEval.checks.filter((c) => !c.allowed).map((c) => c.code);
    expect(multiLegCodes).toContain(GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY);
    expect(multiLegCodes).toContain(GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHORT_QTY);

    engine.abortAllActiveChases();
    ledger.close();
  });

  it('GTH overnightMarkOnly (0x0 NBBO, mark>0) SMART order on XSP submits & walks with regular_curb_hours, suppresses market fallback, persists marketHours, and logs full audit snapshot', async () => {
    // Thu 2026-12-17 23:30 ET (live Cboe GTH overnight EXTENDED_CURB)
    const gthClock = new FakeClock(Date.UTC(2026, 11, 18, 4, 30, 0));
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy(
      { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowMarketOrders: true },
      gthClock.now(),
    );
    const rateGovernor = new RateGovernor({ clock: gthClock });

    const xspQuote = makeQuote({
      optionId: 'opt-gth-xsp-mark-only',
      symbol: 'XSP',
      expirationDate: '2026-12-18',
      strikeSubCents: 6_000_000,
      minTicks: { belowTickSubCents: 100, aboveTickSubCents: 500, cutoffPriceSubCents: 30_000 },
      bidSubCents: 0,
      askSubCents: 0,
      markSubCents: 15_000, // $1.50 live 15s overnight mark
      bidSize: null,
      askSize: null,
      highFillRateBuySubCents: null,
      highFillRateSellSubCents: null,
      overnightMarkOnly: true,
      quoteAsOfMs: gthClock.now(),
    });
    let brokerOrders: BrokerOrder[] = [];
    let replaceSeq = 0;

    const placeSpy = vi.fn(
      async (req: {
        refId: string;
        orderType?: string;
        limitPriceDecimal?: string;
        marketHours?: string;
      }) => {
        const limitSubCents = req.limitPriceDecimal
          ? Math.round(Number(req.limitPriceDecimal) * 10_000)
          : 15_000;
        const ord: BrokerOrder = {
          brokerOrderId: 'brk-gth-xsp-1',
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'XSP',
          direction: 'debit',
          quantity: 1,
          processedQuantity: 0,
          remainingQuantity: 1,
          limitPriceSubCents: limitSubCents,
          averageFillPriceSubCents: null,
          state: 'confirmed',
          isMultiLeg: false,
          orderType: req.orderType === 'market' ? 'market' : 'limit',
          timeInForce: 'gfd',
          isReplaceable: true,
          createdAtMs: gthClock.now(),
          updatedAtMs: gthClock.now(),
          legs: [
            {
              optionId: xspQuote.optionId,
              side: 'buy',
              positionEffect: 'open',
              ratioQuantity: 1,
              strikeSubCents: 6_000_000,
              expirationDate: '2026-12-18',
              optionType: 'call',
            },
          ],
        };
        brokerOrders = [ord];
        return ord;
      },
    );
    const replaceSpy = vi.fn(
      async (req: { brokerOrderId: string; limitPriceDecimal: string }) => {
        replaceSeq += 1;
        const prev = brokerOrders[0]!;
        const nextOrd: BrokerOrder = {
          ...prev,
          brokerOrderId: `brk-gth-xsp-rep-${replaceSeq}`,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
          updatedAtMs: gthClock.now(),
        };
        brokerOrders = [nextOrd];
        return nextOrd;
      },
    );
    const cancelSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(
        async () => new Map([[xspQuote.optionId, { ...xspQuote, quoteAsOfMs: gthClock.now() }]]),
      ),
      placeOptionOrder: placeSpy,
      replaceOptionOrder: replaceSpy,
      cancelOptionOrder: cancelSpy,
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionOrder: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: gthClock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...xspQuote, quoteAsOfMs: gthClock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock: gthClock,
      ignoreMarketClosed: false,
    });

    const res = await engine.submitOrder({
      refId: '55555555-5555-4555-8555-555555555551',
      intent: makeIntent({
        optionId: xspQuote.optionId,
        symbol: 'XSP',
        strikeSubCents: 6_000_000,
        expirationDate: '2026-12-18',
        action: 'BTO',
        orderType: 'smart_chase',
        quantity: 1,
        limitPriceSubCents: 15_000,
        smartFallbackToMarket: true,
        ackWideSpread: true,
      }),
    });

    expect(res.evaluation.allowed).toBe(true);
    expect(res.order.state).toBe('ACCEPTED_WORKING');
    expect(res.order.limitPriceSubCents).toBe(15_000);
    expect(res.order.marketHours).toBe('regular_curb_hours');
    expect(ledger.findOrderById(res.order.id)?.marketHours).toBe('regular_curb_hours');
    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(placeSpy.mock.calls[0]?.[0]?.marketHours).toBe('regular_curb_hours');

    const submittingAudit = ledger
      .listAuditEvents(10)
      .find((e) => e.eventType === 'ORDER_SUBMITTING' && e.orderId === res.order.id);
    expect(submittingAudit?.payload['marketHours']).toBe('regular_curb_hours');
    expect(submittingAudit?.payload['timeInForce']).toBe('gfd');
    expect(submittingAudit?.payload['quoteSnapshot']).toMatchObject({
      overnightMarkOnly: true,
      bidSize: null,
      askSize: null,
      highFillRateBuySubCents: null,
      highFillRateSellSubCents: null,
    });

    // Advance fake clock past GTH adaptive dwells (1500ms + 1200ms + buffer)
    for (let i = 0; i < 8; i++) {
      await new Promise<void>((r) => setImmediate(r));
      await gthClock.advance(600);
    }

    // Must have walked monotonically ($1.50 -> $1.52 -> $1.54 collar cap) and NEVER fired a Market order!
    const walkedPrices = replaceSpy.mock.calls.map((c) => Number(c[0]?.limitPriceDecimal));
    expect(walkedPrices).toEqual([1.52, 1.54]);
    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(cancelSpy).not.toHaveBeenCalled();

    engine.abortAllActiveChases();
    rateGovernor.dispose();
    ledger.close();
  });

  it('Path-B walkOrder clamps favorably to live post-cancel NBBO when bid rises on SELL or ask drops on BUY (12-18 SPY 727P regression)', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 18, 16, 0, 0)); // RTH
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock });

    let liveQuote = makeQuote({
      optionId: 'opt-spy-727p',
      symbol: 'SPY',
      expirationDate: '2026-12-24',
      strikeSubCents: 7_270_000,
      optionType: 'put',
      bidSubCents: 20_000, // $2.00
      askSubCents: 21_000, // $2.10
      markSubCents: 20_500,
      bidSize: 45,
      askSize: 30,
      highFillRateBuySubCents: 20_700,
      highFillRateSellSubCents: 20_300,
      quoteAsOfMs: clock.now(),
    });
    const positions: OptionPosition[] = [
      {
        accountNumber: 'ACCT-A',
        optionId: liveQuote.optionId,
        chainId: 'ch-spy',
        symbol: 'SPY',
        strikeSubCents: 7_270_000,
        expirationDate: '2026-12-24',
        optionType: 'put',
        positionType: 'long',
        quantity: 2,
        availableQty: 2,
        workingCloseQty: 0,
        collateralHeldQty: 0,
        pendingExerciseQty: 0,
        averageOpenPriceSubCents: 18_000,
        markSubCents: 20_500,
        bidSubCents: 20_000,
        askSubCents: 21_000,
        lastTradeSubCents: 20_500,
        multiplier: 100,
        quoteAsOfMs: clock.now(),
      },
    ];
    let brokerOrders: BrokerOrder[] = [
      {
        brokerOrderId: 'brk-stc-727p-1',
        refId: '66666666-6666-4666-8666-666666666661',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        direction: 'credit',
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 20_500,
        averageFillPriceSubCents: null,
        state: 'confirmed',
        isMultiLeg: false,
        orderType: 'limit',
        timeInForce: 'gfd',
        isReplaceable: false, // force Path-B cancel-then-replace!
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
        legs: [
          {
            optionId: liveQuote.optionId,
            side: 'sell',
            positionEffect: 'close',
            ratioQuantity: 1,
            strikeSubCents: 7_270_000,
            expirationDate: '2026-12-24',
            optionType: 'put',
          },
        ],
      },
    ];

    const placeSpy = vi.fn(async (req: { refId: string; limitPriceDecimal?: string; side: 'buy' | 'sell'; positionEffect: 'open' | 'close' }) => {
      const px = Math.round(Number(req.limitPriceDecimal) * 10_000);
      const ord: BrokerOrder = {
        ...brokerOrders[0]!,
        brokerOrderId: `brk-rep-${placeSpy.mock.calls.length}`,
        refId: req.refId,
        direction: req.side === 'buy' ? 'debit' : 'credit',
        limitPriceSubCents: px,
        state: 'confirmed',
        updatedAtMs: clock.now(),
        legs: [{ ...brokerOrders[0]!.legs[0]!, side: req.side, positionEffect: req.positionEffect }],
      };
      brokerOrders = [ord];
      return ord;
    });
    const cancelSpy = vi.fn(async (id: string) => {
      // Simulate market ticking favorably UP during cancel RTT (bid jumps $2.00 -> $2.10!)
      await clock.advance(1_200);
      liveQuote = {
        ...liveQuote,
        bidSubCents: 21_000,
        askSubCents: 21_500,
        markSubCents: 21_250,
        quoteAsOfMs: clock.now(),
      };
      const cancelled: BrokerOrder = {
        ...brokerOrders.find((o) => o.brokerOrderId === id)!,
        state: 'cancelled',
        remainingQuantity: 0,
        updatedAtMs: clock.now(),
      };
      brokerOrders = [cancelled];
      return cancelled;
    });

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getOptionQuotes: vi.fn(async () => new Map([[liveQuote.optionId, { ...liveQuote, quoteAsOfMs: clock.now() }]])),
      getOptionPositions: vi.fn(async () => positions),
      placeOptionOrder: placeSpy,
      cancelOptionOrder: cancelSpy,
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionOrder: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => liveQuote,
      upsertQuote: (q) => {
        liveQuote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    // 1. SELL Path-B walk targeting pre-cancel bid $2.00 -> post-cancel bid rose to $2.10 -> MUST clamp up to $2.10!
    const sellWalk = await engine.walkOrder(
      {
        brokerOrderId: 'brk-stc-727p-1',
        newLimitPriceSubCents: 20_000,
        ackCollarOverride: true,
      },
      { clampToFavorablePostCancelNbbo: true },
    );
    expect(sellWalk.aborted).toBe(false);
    expect(placeSpy).toHaveBeenCalledTimes(1);
    expect(placeSpy.mock.calls[0]?.[0]?.limitPriceDecimal).toBe('2.10');
    expect(sellWalk.order?.limitPriceSubCents).toBe(21_000);

    // Verify enriched quoteAuditSnapshot on live NBBO order
    const subAudit = ledger
      .listAuditEvents(15)
      .find((e) => e.eventType === 'ORDER_SUBMITTING' && e.orderId === sellWalk.order?.id);
    expect(subAudit?.payload['quoteSnapshot']).toMatchObject({
      bidSize: 45,
      askSize: 30,
      highFillRateBuySubCents: 20_700,
      highFillRateSellSubCents: 20_300,
      overnightMarkOnly: false,
    });

    // 2. BUY Path-B walk targeting pre-cancel ask $2.15 -> post-cancel ask drops to $2.05 -> MUST clamp down to $2.05!
    brokerOrders = [
      {
        brokerOrderId: 'brk-bto-727p-2',
        refId: '66666666-6666-4666-8666-666666666662',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        direction: 'debit',
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: 21_200,
        averageFillPriceSubCents: null,
        state: 'confirmed',
        isMultiLeg: false,
        orderType: 'limit',
        timeInForce: 'gfd',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
        legs: [
          {
            optionId: liveQuote.optionId,
            side: 'buy',
            positionEffect: 'open',
            ratioQuantity: 1,
            strikeSubCents: 7_270_000,
            expirationDate: '2026-12-24',
            optionType: 'put',
          },
        ],
      },
    ];
    cancelSpy.mockImplementationOnce(async (id: string) => {
      await clock.advance(1_200);
      liveQuote = {
        ...liveQuote,
        bidSubCents: 20_000,
        askSubCents: 20_500,
        markSubCents: 20_250,
        quoteAsOfMs: clock.now(),
      };
      const cancelled: BrokerOrder = {
        ...brokerOrders.find((o) => o.brokerOrderId === id)!,
        state: 'cancelled',
        remainingQuantity: 0,
        updatedAtMs: clock.now(),
      };
      brokerOrders = [cancelled];
      return cancelled;
    });
    const buyWalk = await engine.walkOrder(
      {
        brokerOrderId: 'brk-bto-727p-2',
        newLimitPriceSubCents: 21_500,
        ackCollarOverride: true,
      },
      { clampToFavorablePostCancelNbbo: true },
    );
    expect(buyWalk.aborted).toBe(false);
    expect(placeSpy).toHaveBeenCalledTimes(2);
    expect(placeSpy.mock.calls[1]?.[0]?.limitPriceDecimal).toBe('2.05');
    expect(buyWalk.order?.limitPriceSubCents).toBe(20_500);

    rateGovernor.dispose();
    ledger.close();
  });

  it('Multi-leg SPX/XSP spreads allow GTH (EXTENDED_CURB) and between-session All-Hours routing with regular_curb_hours while blocking non-GTH SPY', async () => {
    // 1. Live GTH overnight (Thu 23:30 ET) and 2. Between-session All-Hours gap (Thu 20:06 ET)
    const sessions = [
      {
        name: 'GTH overnight (EXTENDED_CURB)',
        nowMs: Date.UTC(2026, 11, 18, 4, 30, 0),
        refId: '77777777-7777-4777-8777-777777777771',
      },
      {
        name: 'All-Hours maintenance gap (CLOSED + isAllHoursIndexOrderEligible)',
        nowMs: Date.UTC(2026, 11, 18, 1, 6, 0), // Thu 20:06 ET
        refId: '77777777-7777-4777-8777-777777777772',
      },
    ];

    for (const session of sessions) {
      const clock = new FakeClock(session.nowMs);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy(
        { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowShortOptions: true },
        clock.now(),
      );
      const rateGovernor = new RateGovernor({ clock });

      const leg1Quote = makeQuote({
        optionId: 'opt-spx-6000c',
        symbol: 'SPX',
        expirationDate: '2026-12-24',
        strikeSubCents: 60_000_000,
        optionType: 'call',
        minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
        bidSubCents: 0,
        askSubCents: 0,
        markSubCents: 50_000,
        overnightMarkOnly: true,
        quoteAsOfMs: clock.now(),
      });
      const leg2Quote = makeQuote({
        optionId: 'opt-spx-6010c',
        symbol: 'SPX',
        expirationDate: '2026-12-24',
        strikeSubCents: 60_100_000,
        optionType: 'call',
        minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
        bidSubCents: 0,
        askSubCents: 0,
        markSubCents: 30_000,
        overnightMarkOnly: true,
        quoteAsOfMs: clock.now(),
      });
      const quoteMap = new Map([
        [leg1Quote.optionId, leg1Quote],
        [leg2Quote.optionId, leg2Quote],
      ]);
      const placeMultiLegSpy = vi.fn(
        async (req: { refId: string; marketHours?: string; limitPriceDecimal: string }) => ({
          brokerOrderId: 'brk-ml-spx-gth',
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPX',
          direction: 'debit' as const,
          quantity: 1,
          processedQuantity: 0,
          remainingQuantity: 1,
          limitPriceSubCents: Math.round(Number(req.limitPriceDecimal) * 10_000),
          averageFillPriceSubCents: null,
          state: 'confirmed',
          isMultiLeg: true,
          orderType: 'limit' as const,
          timeInForce: 'gfd' as const,
          isReplaceable: false,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
          legs: [
            {
              optionId: leg1Quote.optionId,
              side: 'buy' as const,
              positionEffect: 'open' as const,
              ratioQuantity: 1,
              strikeSubCents: 60_000_000,
              expirationDate: '2026-12-24',
              optionType: 'call' as const,
            },
            {
              optionId: leg2Quote.optionId,
              side: 'sell' as const,
              positionEffect: 'open' as const,
              ratioQuantity: 1,
              strikeSubCents: 60_100_000,
              expirationDate: '2026-12-24',
              optionType: 'call' as const,
            },
          ],
        }),
      );

      const mcpClient = {
        getTransportState: () => 'READY' as const,
        getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
        placeMultiLegOptionOrder: placeMultiLegSpy,
      } as unknown as OfficialRobinhoodMcpClient;

      let brokerOrders: BrokerOrder[] = [];
      const stateProvider: BrokerStateProvider = {
        getAccounts: () => [
          {
            accountNumber: 'ACCT-A',
            type: 'margin',
            brokerageAccountType: 'individual',
            agenticAllowed: true,
            optionLevel: 'level_3',
            state: 'active',
          },
        ],
        getActiveAccountNumber: () => 'ACCT-A',
        getPortfolio: () => ({
          accountNumber: 'ACCT-A',
          totalValueCents: 5_000_000,
          equityValueCents: 5_000_000,
          optionsValueCents: 0,
          cashCents: 5_000_000,
          buyingPowerCents: 5_000_000,
          optionsBuyingPowerCents: 5_000_000,
          dayPnlCents: 0,
          dayPnlPct: 0,
          asOfMs: clock.now(),
        }),
        getOptionPositions: () => [],
        getBrokerOrders: () => brokerOrders,
        getQuote: (oid) => quoteMap.get(oid) ?? null,
        upsertQuote: () => {},
        updateBrokerOrders: (orders) => {
          brokerOrders = orders;
        },
        updateOptionPositions: () => {},
      };

      const engine = new ExecutionEngine({
        ledger,
        mcpClient,
        stateProvider,
        rateGovernor,
        clock,
        ignoreMarketClosed: false,
      });

      const res = await engine.submitMultiLegOrder({
        refId: session.refId,
        intent: {
          accountNumber: 'ACCT-A',
          symbol: 'SPX',
          strategy: 'bull_call_spread',
          direction: 'debit',
          quantity: 1,
          limitPriceSubCents: 20_000,
          timeInForce: 'gfd',
          marketHours: 'regular_hours', // must auto-upgrade to regular_curb_hours!
          ack0dte: false,
          ackWideSpread: true,
          legs: [
            {
              optionId: leg1Quote.optionId,
              symbol: 'SPX',
              strikeSubCents: 60_000_000,
              expirationDate: '2026-12-24',
              optionType: 'call',
              action: 'BTO',
              ratioQuantity: 1,
            },
            {
              optionId: leg2Quote.optionId,
              symbol: 'SPX',
              strikeSubCents: 60_100_000,
              expirationDate: '2026-12-24',
              optionType: 'call',
              action: 'STO',
              ratioQuantity: 1,
            },
          ],
        },
      });

      expect(res.evaluation.allowed, session.name).toBe(true);
      expect(
        res.evaluation.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.PRE_MARKET_QUEUED && c.severity === 'WARN',
        ),
        session.name,
      ).toBe(true);
      expect(placeMultiLegSpy, session.name).toHaveBeenCalledTimes(1);
      expect(placeMultiLegSpy.mock.calls[0]?.[0]?.marketHours, session.name).toBe('regular_curb_hours');
      expect(res.order.marketHours, session.name).toBe('regular_curb_hours');

      // Non-GTH SPY spread MUST remain blocked by MARKET_CLOSED outside RTH
      const spyEval = engine.evaluateMultiLegGuards({
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'bull_call_spread',
        direction: 'debit',
        quantity: 1,
        limitPriceSubCents: 10_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: true,
        legs: [
          {
            optionId: 'opt-spy-1',
            symbol: 'SPY',
            strikeSubCents: 6_000_000,
            expirationDate: '2026-12-24',
            optionType: 'call',
            action: 'BTO',
            ratioQuantity: 1,
          },
          {
            optionId: 'opt-spy-2',
            symbol: 'SPY',
            strikeSubCents: 6_050_000,
            expirationDate: '2026-12-24',
            optionType: 'call',
            action: 'STO',
            ratioQuantity: 1,
          },
        ],
      });
      expect(spyEval.allowed, session.name).toBe(false);
      expect(
        spyEval.checks.some((c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED && !c.allowed),
        session.name,
      ).toBe(true);

      // Multi-leg spread with any leg marked overnightStaleRth MUST be blocked by STALE_OVERNIGHT_RTH_QUOTE
      const staleLeg1 = { ...leg1Quote, overnightStaleRth: true };
      quoteMap.set(leg1Quote.optionId, staleLeg1);
      const staleEval = engine.evaluateMultiLegGuards({
        accountNumber: 'ACCT-A',
        symbol: 'SPX',
        strategy: 'bull_call_spread',
        direction: 'debit',
        quantity: 1,
        limitPriceSubCents: 50_000,
        timeInForce: 'gfd',
        marketHours: 'regular_curb_hours',
        ack0dte: false,
        ackWideSpread: true,
        legs: [
          {
            optionId: leg1Quote.optionId,
            symbol: 'SPX',
            strikeSubCents: 60_000_000,
            expirationDate: '2026-12-24',
            optionType: 'call',
            action: 'BTO',
            ratioQuantity: 1,
          },
          {
            optionId: leg2Quote.optionId,
            symbol: 'SPX',
            strikeSubCents: 60_100_000,
            expirationDate: '2026-12-24',
            optionType: 'call',
            action: 'STO',
            ratioQuantity: 1,
          },
        ],
      });
      expect(staleEval.allowed, session.name).toBe(false);
      expect(
        staleEval.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.STALE_OVERNIGHT_RTH_QUOTE && !c.allowed,
        ),
        session.name,
      ).toBe(true);

      rateGovernor.dispose();
      ledger.close();
    }
  });

  it('walkOrder preserves regular_curb_hours when walking a GTC GTH order during RTH', async () => {
    // 1. Submit GTC SPX order during live GTH overnight (Mon 2026-12-21 21:15 EST = 2026-12-22T02:15:00Z)
    const gthMs = Date.UTC(2026, 11, 22, 2, 15, 0);
    const rthMs = Date.UTC(2026, 11, 22, 15, 0, 0); // Tue 2026-12-22 10:00 EST (RTH)
    const clock = new FakeClock(gthMs);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
    const rateGovernor = new RateGovernor({ clock });

    let liveQuote = makeQuote({
      optionId: 'opt-spx-gtc-1',
      symbol: 'SPX',
      expirationDate: '2026-12-24',
      strikeSubCents: 60_000_000,
      optionType: 'call',
      minTicks: { belowTickSubCents: 500, aboveTickSubCents: 1_000, cutoffPriceSubCents: 30_000 },
      bidSubCents: 0,
      askSubCents: 0,
      markSubCents: 50_000,
      overnightMarkOnly: true,
      quoteAsOfMs: clock.now(),
    });
    let brokerOrders: BrokerOrder[] = [];
    let orderSeq = 0;

    const placeSpy = vi.fn(
      async (p: {
        refId: string;
        quantity: number;
        limitPriceDecimal?: string;
        timeInForce?: 'gfd' | 'gtc';
        marketHours?: 'regular_hours' | 'regular_curb_hours';
      }): Promise<BrokerOrder> => {
        orderSeq += 1;
        const bo: BrokerOrder = {
          brokerOrderId: `brk-spx-gtc-${orderSeq}`,
          refId: p.refId,
          accountNumber: 'ACCT-A',
          symbol: 'SPX',
          quantity: p.quantity,
          processedQuantity: 0,
          remainingQuantity: p.quantity,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal ?? '5.00') * 10_000),
          orderType: 'limit',
          timeInForce: p.timeInForce ?? 'gtc',
          state: 'confirmed',
          isReplaceable: false,
          legs: [{ optionId: liveQuote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [bo];
        return bo;
      },
    );

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasMarketOptionOrders: true }),
      getOptionQuotes: vi.fn(async () => new Map([[liveQuote.optionId, { ...liveQuote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: placeSpy,
      cancelOptionOrder: vi.fn(async (id: string): Promise<BrokerOrder> => {
        const cancelled: BrokerOrder = {
          ...brokerOrders.find((o) => o.brokerOrderId === id)!,
          state: 'cancelled',
          remainingQuantity: 0,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [cancelled];
        return cancelled;
      }),
      getOptionOrderById: vi.fn(async (id: string) => brokerOrders.find((o) => o.brokerOrderId === id) ?? null),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionPositions: vi.fn(async () => []),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...liveQuote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: false,
    });

    const submitRes = await engine.submitOrder({
      refId: '99999999-9999-4999-8999-999999999901',
      intent: {
        accountNumber: 'ACCT-A',
        optionId: liveQuote.optionId,
        symbol: 'SPX',
        strikeSubCents: liveQuote.strikeSubCents,
        expirationDate: liveQuote.expirationDate,
        optionType: 'call',
        action: 'BTO',
        orderType: 'limit',
        quantity: 1,
        limitPriceSubCents: 50_000,
        timeInForce: 'gtc',
        marketHours: 'regular_curb_hours',
        skipBrokerReview: true,
        ack0dte: false,
        ackWideSpread: true,
        ackCollarOverride: false,
      },
    });
    expect(submitRes.order.marketHours).toBe('regular_curb_hours');
    expect(placeSpy.mock.calls[0]?.[0]?.marketHours).toBe('regular_curb_hours');

    // 2. Advance clock into RTH (10:00 EST) with normal NBBO and walk the GTC order without explicit marketHours
    await clock.advance(rthMs - gthMs);
    liveQuote = {
      ...liveQuote,
      bidSubCents: 50_000,
      askSubCents: 52_000,
      markSubCents: 51_000,
      overnightMarkOnly: false,
      quoteAsOfMs: clock.now(),
    };
    const walkRes = await engine.walkOrder({
      brokerOrderId: 'brk-spx-gtc-1',
      newLimitPriceSubCents: 51_000,
      ackCollarOverride: true,
    });
    expect(walkRes.aborted).toBe(false);
    expect(placeSpy).toHaveBeenCalledTimes(2);
    expect(placeSpy.mock.calls[1]?.[0]?.marketHours).toBe('regular_curb_hours');
    expect(placeSpy.mock.calls[1]?.[0]?.timeInForce).toBe('gtc');
    expect(walkRes.order?.marketHours).toBe('regular_curb_hours');

    rateGovernor.dispose();
    ledger.close();
  });

  it('Round-3 P1 #1: blocks flattenPosition and walkOrder with 503 STARTUP_RECONCILING before any saga, disarm, or broker cancel', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-r3-startup-gate',
      bidSubCents: 20_000,
      askSubCents: 20_200,
      quoteAsOfMs: clock.now(),
    });
    const openOrder: BrokerOrder = {
      brokerOrderId: 'brk-r3-open-1',
      refId: '11111111-1111-4111-8111-111111111111',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      legs: [{ optionId: quote.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 20_200,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };
    let positions: OptionPosition[] = [
      makePosition({
        optionId: quote.optionId,
        accountNumber: 'ACCT-A',
        positionType: 'long',
        quantity: 2,
        availableQty: 0,
        workingCloseQty: 2,
      }),
    ];
    let brokerOrders: BrokerOrder[] = [openOrder];

    const cancelSpy = vi.fn(async () => ({ ...openOrder, state: 'cancelled', remainingQuantity: 0 }));
    const replaceSpy = vi.fn(async () => ({ ...openOrder, limitPriceSubCents: 20_100 }));
    const placeSpy = vi.fn(async (req: { refId: string; quantity: number }) => ({
      ...openOrder,
      brokerOrderId: 'brk-r3-flat-fill',
      refId: req.refId,
      quantity: req.quantity,
      processedQuantity: req.quantity,
      remainingQuantity: 0,
      state: 'filled',
    }));

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      getOptionPositions: vi.fn(async () => positions),
      getOptionOrders: vi.fn(async () => brokerOrders),
      cancelOptionOrder: cancelSpy,
      replaceOptionOrder: replaceSpy,
      placeOptionOrder: placeSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (next) => {
        brokerOrders = next;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });
    const onBeforeCancelOrders = vi.fn(() => 1);

    engine.beginStartupReconciling();

    await expect(
      engine.flattenPosition(
        { accountNumber: 'ACCT-A', optionId: quote.optionId, aggressionTicks: 1 },
        { onBeforeCancelOrders },
      ),
    ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });

    await expect(
      engine.walkOrder({
        brokerOrderId: openOrder.brokerOrderId,
        newLimitPriceSubCents: 20_100,
        ackCollarOverride: true,
      }),
    ).rejects.toMatchObject({ code: 'STARTUP_RECONCILING', statusCode: 503 });

    // ZERO side effects occurred while startup reconciling was active
    expect(onBeforeCancelOrders).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
    expect(replaceSpy).not.toHaveBeenCalled();
    expect(placeSpy).not.toHaveBeenCalled();
    expect(ledger.listActiveSagasForOption(quote.optionId, 'ACCT-A')).toHaveLength(0);

    // Once startup reconciliation completes, walkOrder succeeds normally
    engine.endStartupReconciling();
    const walkRes = await engine.walkOrder({
      brokerOrderId: openOrder.brokerOrderId,
      newLimitPriceSubCents: 20_100,
      ackCollarOverride: true,
    });
    expect(walkRes.aborted).toBe(false);
    expect(replaceSpy).toHaveBeenCalledTimes(1);

    ledger.close();
  });

  it('Round-3 P1 #2: resolves non-active account portfolio and passes mutated accountNumber to onStateMutated', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const quote = makeQuote({
      optionId: 'opt-r3-multi-acct',
      bidSubCents: 10_000,
      askSubCents: 10_200,
      quoteAsOfMs: clock.now(),
    });
    const portfolios = new Map<string, PortfolioSummary>([
      [
        'ACCT-A',
        {
          accountNumber: 'ACCT-A',
          totalValueCents: 8_000_000,
          equityValueCents: 8_000_000,
          optionsValueCents: 0,
          cashCents: 8_000_000,
          buyingPowerCents: 8_000_000,
          optionsBuyingPowerCents: 8_000_000,
          dayPnlCents: 0,
          dayPnlPct: 0,
          asOfMs: clock.now(),
        },
      ],
      [
        'ACCT-B',
        {
          accountNumber: 'ACCT-B',
          totalValueCents: 10_000,
          equityValueCents: 10_000,
          optionsValueCents: 0,
          cashCents: 10_000,
          buyingPowerCents: 10_000,
          optionsBuyingPowerCents: 10_000,
          dayPnlCents: 0,
          dayPnlPct: 0,
          asOfMs: clock.now(),
        },
      ],
    ]);

    const getPortfolioSpy = vi.fn((acct?: string) => portfolios.get(acct ?? 'ACCT-B') ?? null);
    const onStateMutatedSpy = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: vi.fn(async (req: { refId: string; accountNumber: string; quantity: number }) => ({
        brokerOrderId: 'brk-multi-acct-1',
        refId: req.refId,
        accountNumber: req.accountNumber,
        chainSymbol: 'SPY',
        legs: [{ optionId: quote.optionId, side: 'buy' as const, positionEffect: 'open' as const, ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: req.quantity,
        processedQuantity: req.quantity,
        remainingQuantity: 0,
        limitPriceSubCents: 10_200,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'filled',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
        {
          accountNumber: 'ACCT-B',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-B',
      getPortfolio: getPortfolioSpy,
      getOptionPositions: () => [],
      getBrokerOrders: () => [],
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: () => {},
      updateOptionPositions: () => {},
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      onStateMutated: onStateMutatedSpy,
    });

    // Active account is ACCT-B (only $100 BP), but submitting BTO on ACCT-A ($80k BP) succeeds!
    const res = await engine.submitOrder({
      refId: '22222222-2222-4222-8222-222222222222',
      intent: makeIntent({
        accountNumber: 'ACCT-A',
        optionId: quote.optionId,
        action: 'BTO',
        orderType: 'limit',
        quantity: 1,
        limitPriceSubCents: 10_200,
      }),
    });

    expect(res.order.state).toBe('FILLED');
    expect(getPortfolioSpy).toHaveBeenCalledWith('ACCT-A');
    expect(onStateMutatedSpy).toHaveBeenCalledWith('ACCT-A');

    ledger.close();
  });

  it('P0-1: native replace timeout recovery discovers already-filled brk-new, persists FILLED + ORDER_FILLED, and updates optimistic position', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

    const optionId = 'opt-p0-1-filled-replace';
    const quote = makeQuote({
      optionId,
      symbol: 'SPY',
      strikeSubCents: 6_000_000,
      expirationDate: '2026-12-18',
      optionType: 'call',
      bidSubCents: 20_000,
      askSubCents: 20_500,
      markSubCents: 20_250,
      quoteAsOfMs: clock.now(),
    });
    const brkOldOpen: BrokerOrder = {
      brokerOrderId: 'brk-old-p01',
      refId: '88888888-8888-4888-8888-888888888801',
      accountNumber: 'ACCT-A',
      chainSymbol: 'SPY',
      direction: 'debit',
      quantity: 3,
      processedQuantity: 0,
      remainingQuantity: 3,
      limitPriceSubCents: 20_000,
      averageFillPriceSubCents: null,
      state: 'confirmed',
      isMultiLeg: false,
      orderType: 'limit',
      timeInForce: 'gfd',
      isReplaceable: true,
      createdAtMs: clock.now() - 5_000,
      updatedAtMs: clock.now() - 5_000,
      legs: [
        {
          optionId,
          side: 'buy',
          positionEffect: 'open',
          ratioQuantity: 1,
          strikeSubCents: 6_000_000,
          expirationDate: '2026-12-18',
          optionType: 'call',
        },
      ],
    };

    const localId = 'loc-p0-1-order';
    ledger.insertOrder({
      id: localId,
      refId: brkOldOpen.refId!,
      payloadHash: 'hash-p01',
      brokerOrderId: brkOldOpen.brokerOrderId,
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'ACCT-A',
      assetClass: 'option',
      symbol: 'SPY',
      optionId,
      contractLabel: 'SPY 2026-12-18 $600C',
      action: 'BTO',
      orderType: 'limit',
      side: 'buy',
      positionEffect: 'open',
      quantity: 3,
      filledQuantity: 0,
      limitPriceSubCents: 20_000,
      timeInForce: 'gfd',
      multiplier: 100,
      state: 'ACCEPTED_WORKING',
      rejectReason: null,
      createdAtMs: clock.now() - 5_000,
      updatedAtMs: clock.now() - 5_000,
    });

    let brokerOrders: BrokerOrder[] = [brkOldOpen];
    let positions: OptionPosition[] = [];
    const brkOldCancelled: BrokerOrder = {
      ...brkOldOpen,
      state: 'cancelled',
      remainingQuantity: 0,
      updatedAtMs: clock.now(),
    };
    const brkNewFilled: BrokerOrder = {
      ...brkOldOpen,
      brokerOrderId: 'brk-new-p01-filled',
      refId: undefined,
      limitPriceSubCents: 20_500,
      averageFillPriceSubCents: 20_500,
      processedQuantity: 3,
      remainingQuantity: 0,
      state: 'filled',
      isReplaceable: false,
      createdAtMs: clock.now() + 200,
      updatedAtMs: clock.now() + 250,
    };

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getTransportMessage: () => null,
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasReviewOptionOrder: false }),
      getServerClockOffsetMs: () => 0,
      getOptionQuotes: vi.fn(async () => new Map([[optionId, { ...quote, quoteAsOfMs: clock.now() }]])),
      replaceOptionOrder: vi.fn(async () => {
        // Broker atomically cancelled brk-old and immediately filled brk-new, then MCP timed out!
        brokerOrders = [brkNewFilled, brkOldCancelled];
        throw new Error('MCP request timed out after 15000ms');
      }),
      getOptionOrderById: vi.fn(async (id: string) =>
        brokerOrders.find((o) => o.brokerOrderId === id) ?? null,
      ),
      getOptionOrders: vi.fn(
        async (_acct: string, _lane?: RequestLane, opts?: { stateGroup?: 'open' | 'closed' }) => {
          if (opts?.stateGroup === 'open') {
            return brokerOrders.filter((o) => o.state === 'confirmed' || o.state === 'queued');
          }
          return brokerOrders;
        },
      ),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 10_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: () => {},
      updateBrokerOrders: (next) => {
        brokerOrders = next;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
    });

    await expect(
      engine.walkOrder({
        brokerOrderId: 'brk-old-p01',
        newLimitPriceSubCents: 20_500,
        ackCollarOverride: false,
      }),
    ).rejects.toThrow(/timed out/);

    const recovered = ledger.findOrderById(localId)!;
    expect(recovered.brokerOrderId).toBe('brk-new-p01-filled');
    expect(recovered.state).toBe('FILLED');
    expect(recovered.filledQuantity).toBe(3);

    const auditTypes = ledger
      .listAuditEvents(20)
      .filter((e) => e.orderId === localId)
      .map((e) => e.eventType);
    expect(auditTypes).toContain('ORDER_REPLACE_REBOUND');
    expect(auditTypes).toContain('ORDER_FILLED');

    // Optimistic position synthesized synchronously via applyOptimisticReplaceFillPosition
    expect(positions).toHaveLength(1);
    expect(positions[0]?.optionId).toBe(optionId);
    expect(positions[0]?.quantity).toBe(3);

    ledger.close();
  });

  it('P1-S1: reconcileOnStartup rebinds crashed REPLACING orders to open or filled brk-new and marks NEEDS_MANUAL_INTERVENTION on ambiguity', async () => {
    const runScenario = async (scenario: 'open' | 'filled' | 'ambiguous') => {
      const clock = new FakeClock(OPEN_MARKET_NOW_MS);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());

      const optionId = `opt-p1-s1-${scenario}`;
      const replaceStartedMs = clock.now() - 120_000; // crashed 2 minutes ago
      const sagaId = `saga-replace-${scenario}`;
      ledger.insertSaga({
        id: sagaId,
        sagaType: 'REPLACE',
        accountNumber: 'ACCT-A',
        optionId,
        state: 'RUNNING',
        context: { brokerOrderId: 'brk-old-crash', newLimitPriceSubCents: 20_500 },
        createdAtMs: replaceStartedMs,
        updatedAtMs: replaceStartedMs,
      });

      const localId = `loc-crash-${scenario}`;
      ledger.insertOrder({
        id: localId,
        refId: `99999999-9999-4999-8999-99999999990${scenario === 'open' ? '1' : scenario === 'filled' ? '2' : '3'}`,
        payloadHash: 'hash-crash',
        brokerOrderId: 'brk-old-crash',
        parentOrderId: null,
        sagaId,
        accountNumber: 'ACCT-A',
        assetClass: 'option',
        symbol: 'SPY',
        optionId,
        contractLabel: 'SPY 2026-12-18 $600C',
        action: 'BTO',
        orderType: 'limit',
        side: 'buy',
        positionEffect: 'open',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 20_000,
        timeInForce: 'gfd',
        multiplier: 100,
        state: 'REPLACING',
        rejectReason: null,
        createdAtMs: replaceStartedMs - 5_000,
        updatedAtMs: replaceStartedMs,
      });

      const brkOldCancelled: BrokerOrder = {
        brokerOrderId: 'brk-old-crash',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        direction: 'debit',
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 0,
        limitPriceSubCents: 20_000,
        averageFillPriceSubCents: null,
        state: 'cancelled',
        isMultiLeg: false,
        orderType: 'limit',
        timeInForce: 'gfd',
        isReplaceable: false,
        createdAtMs: replaceStartedMs - 5_000,
        updatedAtMs: replaceStartedMs + 100,
        legs: [
          {
            optionId,
            side: 'buy',
            positionEffect: 'open',
            ratioQuantity: 1,
            strikeSubCents: 6_000_000,
            expirationDate: '2026-12-18',
            optionType: 'call',
          },
        ],
      };

      const brkNewBase: BrokerOrder = {
        ...brkOldCancelled,
        brokerOrderId: `brk-new-${scenario}`,
        limitPriceSubCents: 20_500,
        createdAtMs: replaceStartedMs + 150,
        updatedAtMs: replaceStartedMs + 150,
      };
      const recentList: BrokerOrder[] =
        scenario === 'open'
          ? [{ ...brkNewBase, state: 'confirmed', remainingQuantity: 2, isReplaceable: true }, brkOldCancelled]
          : scenario === 'filled'
            ? [{ ...brkNewBase, state: 'filled', processedQuantity: 2, remainingQuantity: 0, averageFillPriceSubCents: 20_500 }, brkOldCancelled]
            : [
                { ...brkNewBase, brokerOrderId: 'brk-new-ambig-1', state: 'confirmed', remainingQuantity: 2 },
                { ...brkNewBase, brokerOrderId: 'brk-new-ambig-2', state: 'confirmed', remainingQuantity: 2 },
                brkOldCancelled,
              ];

      let positions: OptionPosition[] = [];
      const mcpClient = {
        getTransportState: () => 'READY' as const,
        getCapabilities: () => ({ hasReplaceOptionOrder: true }),
        getServerClockOffsetMs: () => 0,
        getOptionOrderById: vi.fn(async (id: string) =>
          id === 'brk-old-crash' ? brkOldCancelled : null,
        ),
        getOptionOrders: vi.fn(async () => recentList),
      } as unknown as OfficialRobinhoodMcpClient;

      const stateProvider: BrokerStateProvider = {
        getAccounts: () => [],
        getActiveAccountNumber: () => 'ACCT-A',
        getPortfolio: () => null,
        getOptionPositions: () => positions,
        getBrokerOrders: () => [],
        getQuote: () => null,
        upsertQuote: () => {},
        updateBrokerOrders: () => {},
        updateOptionPositions: (next) => {
          positions = next;
        },
      };

      const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });
      await engine.reconcileOnStartup();

      const updated = ledger.findOrderById(localId)!;
      const auditEvents = ledger.listAuditEvents(20).filter((e) => e.orderId === localId);
      ledger.close();
      return { updated, positions, auditEvents };
    };

    const openRes = await runScenario('open');
    expect(openRes.updated.brokerOrderId).toBe('brk-new-open');
    expect(openRes.updated.state).toBe('ACCEPTED_WORKING');

    const filledRes = await runScenario('filled');
    expect(filledRes.updated.brokerOrderId).toBe('brk-new-filled');
    expect(filledRes.updated.state).toBe('FILLED');
    expect(filledRes.updated.filledQuantity).toBe(2);
    expect(filledRes.auditEvents.some((e) => e.eventType === 'ORDER_FILLED')).toBe(true);
    expect(filledRes.positions).toHaveLength(1);
    expect(filledRes.positions[0]?.quantity).toBe(2);

    const ambigRes = await runScenario('ambiguous');
    expect(ambigRes.updated.state).toBe('NEEDS_MANUAL_INTERVENTION');

    // Previously walked order (COMPLETED REPLACE saga) that was later CANCEL_REQUESTED before restart
    // must NOT trigger replace recovery even if an unrelated broker order exists in the old replace window.
    {
      const clock = new FakeClock(OPEN_MARKET_NOW_MS);
      const ledger = new SqliteLedger(':memory:');
      ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE' }, clock.now());
      const optionId = 'opt-p1-s1-completed-walk-cancel';
      const walkTimeMs = clock.now() - 30_000;
      ledger.insertSaga({
        id: 'saga-completed-walk',
        sagaType: 'REPLACE',
        accountNumber: 'ACCT-A',
        optionId,
        state: 'COMPLETED',
        context: { brokerOrderId: 'brk-1', newLimitPriceSubCents: 20_500 },
        createdAtMs: walkTimeMs,
        updatedAtMs: walkTimeMs + 500,
      });
      ledger.insertOrder({
        id: 'loc-cancel-after-walk',
        refId: '99999999-9999-4999-8999-999999999909',
        payloadHash: 'hash-cancel-walk',
        brokerOrderId: 'brk-2-cancelled',
        parentOrderId: null,
        sagaId: 'saga-completed-walk',
        accountNumber: 'ACCT-A',
        assetClass: 'option',
        symbol: 'SPY',
        optionId,
        contractLabel: 'SPY 2026-12-18 $600C',
        action: 'BTO',
        orderType: 'limit',
        side: 'buy',
        positionEffect: 'open',
        quantity: 2,
        filledQuantity: 0,
        limitPriceSubCents: 20_500,
        timeInForce: 'gfd',
        multiplier: 100,
        state: 'CANCEL_REQUESTED',
        rejectReason: null,
        createdAtMs: walkTimeMs - 5_000,
        updatedAtMs: clock.now() - 1_000,
      });
      const brk2Cancelled: BrokerOrder = {
        brokerOrderId: 'brk-2-cancelled',
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        direction: 'debit',
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 0,
        limitPriceSubCents: 20_500,
        averageFillPriceSubCents: null,
        state: 'cancelled',
        isMultiLeg: false,
        orderType: 'limit',
        timeInForce: 'gfd',
        isReplaceable: false,
        createdAtMs: walkTimeMs,
        updatedAtMs: clock.now() - 500,
        legs: [{ optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      };
      const unrelatedMobileOrder: BrokerOrder = {
        ...brk2Cancelled,
        brokerOrderId: 'brk-unrelated-mobile',
        state: 'filled',
        processedQuantity: 2,
        createdAtMs: walkTimeMs + 5_000,
        updatedAtMs: walkTimeMs + 5_000,
      };
      const getOptionOrdersSpy = vi.fn(async () => [unrelatedMobileOrder, brk2Cancelled]);
      const mcpClient = {
        getTransportState: () => 'READY' as const,
        getCapabilities: () => ({ hasReplaceOptionOrder: true }),
        getServerClockOffsetMs: () => 0,
        getOptionOrderById: vi.fn(async () => brk2Cancelled),
        getOptionOrders: getOptionOrdersSpy,
      } as unknown as OfficialRobinhoodMcpClient;
      const stateProvider: BrokerStateProvider = {
        getAccounts: () => [],
        getActiveAccountNumber: () => 'ACCT-A',
        getPortfolio: () => null,
        getOptionPositions: () => [],
        getBrokerOrders: () => [],
        getQuote: () => null,
        upsertQuote: () => {},
        updateBrokerOrders: () => {},
        updateOptionPositions: () => {},
      };
      const engine = new ExecutionEngine({ ledger, mcpClient, stateProvider, clock });
      await engine.reconcileOnStartup();
      const finalOrd = ledger.findOrderById('loc-cancel-after-walk')!;
      expect(finalOrd.state).toBe('CANCELLED');
      expect(finalOrd.brokerOrderId).toBe('brk-2-cancelled');
      expect(getOptionOrdersSpy).not.toHaveBeenCalled();
      ledger.close();
    }
  });

  it('P1-S2: submitMultiLegOrder synchronously updates optionPositions per leg on full and partial ACK, blocking immediate double-close and notifying exit triggers', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowShortOptions: true }, clock.now());

    const optA = 'opt-ml-close-a';
    const optB = 'opt-ml-close-b';
    const quoteA = makeQuote({
      optionId: optA,
      symbol: 'SPY',
      strikeSubCents: 6_000_000,
      expirationDate: '2026-12-18',
      optionType: 'call',
      bidSubCents: 20_000,
      askSubCents: 20_500,
      markSubCents: 20_250,
      quoteAsOfMs: clock.now(),
    });
    const quoteB = makeQuote({
      optionId: optB,
      symbol: 'SPY',
      strikeSubCents: 6_050_000,
      expirationDate: '2026-12-18',
      optionType: 'call',
      bidSubCents: 10_000,
      askSubCents: 10_500,
      markSubCents: 10_250,
      quoteAsOfMs: clock.now(),
    });

    const seedPositions = (): OptionPosition[] => [
      makePosition({
        optionId: optA,
        symbol: 'SPY',
        strikeSubCents: 6_000_000,
        expirationDate: '2026-12-18',
        optionType: 'call',
        positionType: 'long',
        quantity: 5,
        availableQty: 5,
        workingCloseQty: 0,
      }),
      makePosition({
        optionId: optB,
        symbol: 'SPY',
        strikeSubCents: 6_050_000,
        expirationDate: '2026-12-18',
        optionType: 'call',
        positionType: 'short',
        quantity: 5,
        availableQty: 5,
        workingCloseQty: 0,
      }),
    ];

    // 1. Full fill on ACK (processedQuantity: 5, remainingQuantity: 0) with no-op onStateMutated
    let positions = seedPositions();
    let brokerOrders: BrokerOrder[] = [];
    const updateOptionPositionsSpy = vi.fn((next: OptionPosition[]) => {
      positions = next;
    });

    const makeMcp = (ackState: 'filled' | 'partially_filled', processedQty: number, remainingQty: number) =>
      ({
        getTransportState: () => 'READY' as const,
        getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
        getServerClockOffsetMs: () => 0,
        placeMultiLegOptionOrder: vi.fn(async (req: { refId: string }) => ({
          brokerOrderId: `brk-ml-${ackState}`,
          refId: req.refId,
          accountNumber: 'ACCT-A',
          chainSymbol: 'SPY',
          direction: 'credit' as const,
          quantity: 5,
          processedQuantity: processedQty,
          remainingQuantity: remainingQty,
          limitPriceSubCents: 10_000,
          averageFillPriceSubCents: 10_000,
          state: ackState,
          isMultiLeg: true,
          orderType: 'limit' as const,
          timeInForce: 'gfd' as const,
          isReplaceable: false,
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
          legs: [
            { optionId: optA, side: 'sell' as const, positionEffect: 'close' as const, ratioQuantity: 1 },
            { optionId: optB, side: 'buy' as const, positionEffect: 'close' as const, ratioQuantity: 1 },
          ],
        })),
      }) as unknown as OfficialRobinhoodMcpClient;

    const makeProvider = (): BrokerStateProvider => ({
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: (id) => (id === optA ? quoteA : id === optB ? quoteB : null),
      upsertQuote: () => {},
      updateBrokerOrders: (next) => {
        brokerOrders = next;
      },
      updateOptionPositions: updateOptionPositionsSpy,
    });

    const engineFull = new ExecutionEngine({
      ledger,
      mcpClient: makeMcp('filled', 5, 0),
      stateProvider: makeProvider(),
      clock,
      ignoreMarketClosed: true,
      onStateMutated: () => {}, // simulate async post-ACK refresh window not yet finished
    });

    await engineFull.submitMultiLegOrder({
      refId: 'aaaa1111-1111-4111-8111-111111111111',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'bull_call_spread',
        direction: 'credit',
        quantity: 5,
        limitPriceSubCents: 10_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: true,
        legs: [
          { optionId: optA, symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-12-18', optionType: 'call', action: 'STC', ratioQuantity: 1 },
          { optionId: optB, symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-12-18', optionType: 'call', action: 'BTC', ratioQuantity: 1 },
        ],
      },
    });

    // Both closed positions were removed synchronously via stateProvider.updateOptionPositions
    expect(updateOptionPositionsSpy).toHaveBeenCalled();
    expect(positions).toHaveLength(0);

    // Immediate follow-up single-leg STC on optA MUST be blocked (no double-close / accidental flip!)
    await expect(
      engineFull.submitOrder({
        refId: 'aaaa1111-1111-4111-8111-111111111112',
        intent: makeIntent({
          optionId: optA,
          action: 'STC',
          quantity: 1,
          limitPriceSubCents: 20_000,
        }),
      }),
    ).rejects.toMatchObject({
      evaluation: {
        allowed: false,
        checks: expect.arrayContaining([
          expect.objectContaining({ code: GUARD_CHECK_CODES.NO_LONG_POSITION_TO_CLOSE, allowed: false }),
        ]),
      },
    });

    // 2. Partial fill on ACK (3 filled, 2 remaining working): availableQty drops to 0 (not 3!)
    positions = seedPositions();
    brokerOrders = [];
    const enginePartial = new ExecutionEngine({
      ledger,
      mcpClient: makeMcp('partially_filled', 3, 2),
      stateProvider: makeProvider(),
      clock,
      ignoreMarketClosed: true,
      onStateMutated: () => {},
    });

    await enginePartial.submitMultiLegOrder({
      refId: 'aaaa1111-1111-4111-8111-111111111113',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'bull_call_spread',
        direction: 'credit',
        quantity: 5,
        limitPriceSubCents: 10_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: true,
        legs: [
          { optionId: optA, symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-12-18', optionType: 'call', action: 'STC', ratioQuantity: 1 },
          { optionId: optB, symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-12-18', optionType: 'call', action: 'BTC', ratioQuantity: 1 },
        ],
      },
    });

    const posA = positions.find((p) => p.optionId === optA)!;
    const posB = positions.find((p) => p.optionId === optB)!;
    expect(posA.quantity).toBe(2);
    expect(posA.workingCloseQty).toBe(2);
    expect(posA.availableQty).toBe(0);
    expect(posB.quantity).toBe(2);
    expect(posB.workingCloseQty).toBe(2);
    expect(posB.availableQty).toBe(0);

    const followUpEval = enginePartial.evaluateMultiLegGuards({
      accountNumber: 'ACCT-A',
      symbol: 'SPY',
      strategy: 'bull_call_spread',
      direction: 'credit',
      quantity: 1,
      limitPriceSubCents: 10_000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      ack0dte: false,
      ackWideSpread: true,
      legs: [
        { optionId: optA, symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-12-18', optionType: 'call', action: 'STC', ratioQuantity: 1 },
        { optionId: optB, symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-12-18', optionType: 'call', action: 'BTC', ratioQuantity: 1 },
      ],
    });
    expect(followUpEval.allowed).toBe(false);
    expect(followUpEval.checks.some((c) => c.code === GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_LONG_QTY)).toBe(true);
    expect(followUpEval.checks.some((c) => c.code === GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHORT_QTY)).toBe(true);

    // 3. Opening multi-leg fill synthesizes per-leg positions using per-leg mark (NOT net spread price!)
    positions = [];
    brokerOrders = [];
    const engineOpen = new ExecutionEngine({
      ledger,
      mcpClient: makeMcp('filled', 1, 0),
      stateProvider: makeProvider(),
      clock,
      ignoreMarketClosed: true,
      onStateMutated: () => {},
    });
    await engineOpen.submitMultiLegOrder({
      refId: 'aaaa1111-1111-4111-8111-111111111114',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'bull_call_spread',
        direction: 'debit',
        quantity: 1,
        limitPriceSubCents: 10_000, // $1.00 net spread debit
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: true,
        legs: [
          { optionId: optA, symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-12-18', optionType: 'call', action: 'BTO', ratioQuantity: 1 },
          { optionId: optB, symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-12-18', optionType: 'call', action: 'STO', ratioQuantity: 1 },
        ],
      },
    });
    const openPosA = positions.find((p) => p.optionId === optA)!;
    const openPosB = positions.find((p) => p.optionId === optB)!;
    expect(openPosA.averageCostPerShareSubCents).toBe(quoteA.markSubCents);
    expect(openPosB.averageCostPerShareSubCents).toBe(quoteB.markSubCents);

    ledger.close();
  });

  it('S3: submitMultiLegOrder does not double-count workingCloseQty on Leg 2..N when updateOptionPositions reconciles brokerOrders', async () => {
    const clock = new FakeClock(OPEN_MARKET_NOW_MS);
    const ledger = new SqliteLedger(':memory:');
    ledger.saveRiskPolicy({ ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowShortOptions: true }, clock.now());

    const optLong = 'opt-s3-long-5lot';
    const optShort = 'opt-s3-short-5lot';
    const quoteLong = makeQuote({
      optionId: optLong,
      symbol: 'SPY',
      strikeSubCents: 6_000_000,
      expirationDate: '2026-12-18',
      optionType: 'call',
      bidSubCents: 20_000,
      askSubCents: 20_500,
      markSubCents: 20_250,
      quoteAsOfMs: clock.now(),
    });
    const quoteShort = makeQuote({
      optionId: optShort,
      symbol: 'SPY',
      strikeSubCents: 6_050_000,
      expirationDate: '2026-12-18',
      optionType: 'call',
      bidSubCents: 10_000,
      askSubCents: 10_500,
      markSubCents: 10_250,
      quoteAsOfMs: clock.now(),
    });

    let positions: OptionPosition[] = [
      makePosition({
        optionId: optLong,
        symbol: 'SPY',
        strikeSubCents: 6_000_000,
        expirationDate: '2026-12-18',
        optionType: 'call',
        positionType: 'long',
        quantity: 5,
        availableQty: 5,
        workingCloseQty: 0,
      }),
      makePosition({
        optionId: optShort,
        symbol: 'SPY',
        strikeSubCents: 6_050_000,
        expirationDate: '2026-12-18',
        optionType: 'call',
        positionType: 'short',
        quantity: 5,
        availableQty: 5,
        workingCloseQty: 0,
      }),
    ];
    let brokerOrders: BrokerOrder[] = [];

    const mcpClient = {
      getTransportState: () => 'READY' as const,
      getCapabilities: () => ({ hasPlaceMultiLegOptionOrder: true }),
      getServerClockOffsetMs: () => 0,
      placeMultiLegOptionOrder: vi.fn(async (req: { refId: string }) => ({
        brokerOrderId: 'brk-s3-working-2lot',
        refId: req.refId,
        accountNumber: 'ACCT-A',
        chainSymbol: 'SPY',
        direction: 'credit' as const,
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 10_000,
        averageFillPriceSubCents: null,
        state: 'confirmed' as const,
        isMultiLeg: true,
        orderType: 'limit' as const,
        timeInForce: 'gfd' as const,
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
        legs: [
          { optionId: optLong, side: 'sell' as const, positionEffect: 'close' as const, ratioQuantity: 1 },
          { optionId: optShort, side: 'buy' as const, positionEffect: 'close' as const, ratioQuantity: 1 },
        ],
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [
        {
          accountNumber: 'ACCT-A',
          type: 'margin',
          brokerageAccountType: 'individual',
          agenticAllowed: true,
          optionLevel: 'level_3',
          state: 'active',
        },
      ],
      getActiveAccountNumber: () => 'ACCT-A',
      getPortfolio: () => ({
        accountNumber: 'ACCT-A',
        totalValueCents: 5_000_000,
        equityValueCents: 5_000_000,
        optionsValueCents: 0,
        cashCents: 5_000_000,
        buyingPowerCents: 5_000_000,
        optionsBuyingPowerCents: 5_000_000,
        dayPnlCents: 0,
        dayPnlPct: 0,
        asOfMs: clock.now(),
      }),
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: (id) => (id === optLong ? quoteLong : id === optShort ? quoteShort : null),
      upsertQuote: () => {},
      updateBrokerOrders: (next) => {
        brokerOrders = next;
      },
      // Mirror production createApp.ts: reconcileOptionPositionsWorkingClose runs on every updateOptionPositions call
      updateOptionPositions: (next) => {
        positions = reconcileOptionPositionsWorkingClose(next, brokerOrders);
      },
    };

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      clock,
      ignoreMarketClosed: true,
      onStateMutated: () => {},
    });

    await engine.submitMultiLegOrder({
      refId: 'bbbb2222-2222-4222-8222-222222222222',
      intent: {
        accountNumber: 'ACCT-A',
        symbol: 'SPY',
        strategy: 'bull_call_spread',
        direction: 'credit',
        quantity: 2,
        limitPriceSubCents: 10_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        ack0dte: false,
        ackWideSpread: true,
        legs: [
          { optionId: optLong, symbol: 'SPY', strikeSubCents: 6_000_000, expirationDate: '2026-12-18', optionType: 'call', action: 'STC', ratioQuantity: 1 },
          { optionId: optShort, symbol: 'SPY', strikeSubCents: 6_050_000, expirationDate: '2026-12-18', optionType: 'call', action: 'BTC', ratioQuantity: 1 },
        ],
      },
    });

    const posLong = positions.find((p) => p.optionId === optLong)!;
    const posShort = positions.find((p) => p.optionId === optShort)!;
    expect(posLong.quantity).toBe(5);
    expect(posLong.workingCloseQty).toBe(2);
    expect(posLong.availableQty).toBe(3);
    expect(posShort.quantity).toBe(5);
    expect(posShort.workingCloseQty).toBe(2);
    expect(posShort.availableQty).toBe(3);

    ledger.close();
  });
});
