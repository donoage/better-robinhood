import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EQUITY_MIN_TICKS,
  PENNY_MIN_TICKS,
  type Account,
  type BrokerOrder,
  type EquityBrokerOrder,
  type EquityPosition,
  type MinTicks,
  type OptionContractQuote,
  type OptionPosition,
  type PortfolioSummary,
} from '@better-robinhood/shared';
import { FakeClock } from '../clock.js';
import { SqliteLedger } from '../ledger/sqliteLedger.js';
import type { OfficialRobinhoodMcpClient } from '../mcp/officialMcpClient.js';
import { RateGovernor } from '../mcp/rateGovernor.js';
import { EquityExecutionEngine } from './equityExecutionEngine.js';
import type { EquityQuoteSnapshot } from './equityGuardrails.js';
import { ExecutionEngine, type BrokerStateProvider } from './executionEngine.js';
import {
  buildSmartChaseLadder,
  computeAdaptiveSmartDwellMs,
  computeLiveSmartChaseTarget,
  computeQuoteSpreadTicks,
  countSpreadTicks,
} from './smartChasePricing.js';

const tempDirs: string[] = [];

const NICKEL_MIN_TICKS: MinTicks = {
  belowTickSubCents: 500,
  aboveTickSubCents: 1_000,
  cutoffPriceSubCents: 30_000,
};

function createTestLedger(): SqliteLedger {
  const dir = mkdtempSync(join(tmpdir(), 'better-rh-fill-opt-'));
  tempDirs.push(dir);
  const ledger = new SqliteLedger(join(dir, 'ledger.db'));
  ledger.saveRiskPolicy(
    {
      ...ledger.getRiskPolicy(),
      mode: 'LIVE',
      allowMarketOrders: true,
      maxOrderNotionalCents: 100_000_000,
      maxDailyOpenNotionalCents: 500_000_000,
      maxSpreadPctWarning: 50,
      maxSpreadPctBlock: 100,
    },
    1_700_000_000_000,
  );
  return ledger;
}

const TEST_ACCOUNT: Account = {
  accountNumber: 'ACCT-FILL-1',
  accountType: 'margin',
  optionLevel: 3,
  buyingPowerCents: 10_000_000,
  optionsBuyingPowerCents: 10_000_000,
  cashCents: 10_000_000,
  agenticAllowed: true,
};

const TEST_PORTFOLIO: PortfolioSummary = {
  accountNumber: 'ACCT-FILL-1',
  equityCents: 10_000_000,
  buyingPowerCents: 10_000_000,
  optionsBuyingPowerCents: 10_000_000,
  cashCents: 10_000_000,
  dayPnlCents: 0,
  totalPnlCents: 0,
  updatedAtMs: 1_700_000_000_000,
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Round 1: Options SMART Chase pricing, imbalance calibration & stall elimination', () => {
  it('nudges 2 ticks on extreme adverse book imbalance (>0.70) on wide >=6-tick spreads and 1 tick on moderate imbalance', () => {
    // Spread: $1.00 x $1.80 (8 ticks on nickel? No, 16 ticks on $0.05 nickel!). Passive mid = $1.40.
    // Moderate adverse BUY imbalance: bidSize=75, askSize=25 => imbalance = 0.50 -> +1 tick ($1.45)
    const moderateBuy = buildSmartChaseLadder('buy', 10_000, 18_000, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'open',
      bidSize: 75,
      askSize: 25,
    });
    expect(moderateBuy[0]).toBe(14_500);

    // Extreme adverse BUY imbalance: bidSize=90, askSize=10 => imbalance = 0.80 -> +2 ticks ($1.50)
    const extremeBuy = buildSmartChaseLadder('buy', 10_000, 18_000, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'open',
      bidSize: 90,
      askSize: 10,
    });
    expect(extremeBuy[0]).toBe(15_000);

    // Symmetric SELL: bidSize=10, askSize=90 => imbalance = -0.80 -> -2 ticks ($1.30)
    const extremeSell = buildSmartChaseLadder('sell', 10_000, 18_000, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'open',
      bidSize: 10,
      askSize: 90,
    });
    expect(extremeSell[0]).toBe(13_000);
  });

  it('tightens Step-1 HFR cap from 65% to 55% on wide patient opens when book imbalance is strongly favorable', () => {
    // Spread: $1.00 x $2.00 (100c, 20 nickel ticks). HFR buy = $1.80 (80% of spread).
    // Neutral book: 65% cap -> $1.00 + $0.65 = $1.65
    const neutral = buildSmartChaseLadder('buy', 10_000, 20_000, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'open',
      highFillRateBuySubCents: 18_000,
      bidSize: 50,
      askSize: 50,
    });
    expect(neutral[0]).toBe(16_500);

    // Strong favorable book for BUY (heavy ask wall: bidSize=15, askSize=85 => imbalance = -0.70):
    // 55% cap -> $1.00 + $0.55 = $1.55 (saves $0.10/ct vs neutral!)
    const favorable = buildSmartChaseLadder('buy', 10_000, 20_000, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'open',
      highFillRateBuySubCents: 18_000,
      bidSize: 15,
      askSize: 85,
    });
    expect(favorable[0]).toBe(15_500);
    // Step 2 still targets aligned HFR ($1.80) before touch ($2.00)
    expect(favorable[1]).toBe(18_000);
    expect(favorable[2]).toBe(20_000);
  });

  it('eliminates intermediate tick-rounding stall in computeLiveSmartChaseTarget when resting inside touch', () => {
    // Nickel ticks: $1.00 x $1.30 (6 ticks). Resting BUY at $1.25 (1 tick inside ask).
    // stepIndex=0, totalSteps=2 => progress=0.5 => rawProgressive = 1.25 + 0.05*0.5 = 1.275.
    // Previously roundToTick(1.275, nickel, 'down') = $1.25 === resting -> STALLED for full dwell!
    // Now advances 1 tick to $1.30 (bounded by collar).
    const buyTarget = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 10_000,
      liveAskSubCents: 13_000,
      minTicks: NICKEL_MIN_TICKS,
      initialTouchSubCents: 13_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 12_500,
    });
    expect(buyTarget).toBe(13_000);

    // Symmetric SELL: $1.00 x $1.30, resting at $1.05 (1 tick inside bid). Must step to $1.00, not stall at $1.05.
    const sellTarget = computeLiveSmartChaseTarget({
      side: 'sell',
      positionEffect: 'close',
      liveBidSubCents: 10_000,
      liveAskSubCents: 13_000,
      minTicks: NICKEL_MIN_TICKS,
      initialTouchSubCents: 10_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 10_500,
    });
    expect(sellTarget).toBe(10_000);

    // Also verify penny ticks: $1.00 x $1.03, resting BUY at $1.02, stepIndex=0, totalSteps=2
    const pennyTarget = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 10_000,
      liveAskSubCents: 10_300,
      minTicks: PENNY_MIN_TICKS,
      initialTouchSubCents: 10_300,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 10_200,
    });
    expect(pennyTarget).toBe(10_300);
  });

  it('uses fast touch-verify dwell (<=110ms) for post-touch fallback checks', () => {
    const postTouchDwell = computeAdaptiveSmartDwellMs({
      positionEffect: 'open',
      spreadTicks: 8,
      stepIndex: 2,
      brokerRttEwmaMs: 40,
      isTouchRepriceCheck: true,
    });
    expect(postTouchDwell).toBeLessThanOrEqual(110);
    expect(postTouchDwell).toBeGreaterThanOrEqual(90);
  });

  it('handles sub-$1.00 / sub-penny equities accurately with EQUITY_MIN_TICKS (belowTickSubCents=1)', () => {
    // Sub-$1.00 stock: $0.4500 x $0.4506 = 6 sub-penny ticks ($0.0001 each)
    expect(countSpreadTicks(4_500, 4_506, EQUITY_MIN_TICKS)).toBe(6);

    const buyLadder = buildSmartChaseLadder('buy', 4_500, 4_506, EQUITY_MIN_TICKS, 3, {
      positionEffect: 'open',
    });
    expect(buyLadder[0]).toBe(4_503);
    expect(buyLadder[buyLadder.length - 1]).toBe(4_506);
    expect(buyLadder.length).toBe(3);

    // Tight 1 sub-penny tick spread ($0.4500 x $0.4501) -> direct touch [$0.4501]
    const tightSubPenny = buildSmartChaseLadder('buy', 4_500, 4_501, EQUITY_MIN_TICKS, 3);
    expect(tightSubPenny).toEqual([4_501]);

    // Sub-penny live chase target stays below $1.00 and respects 1 sub-cent floor
    const target = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 4_500,
      liveAskSubCents: 4_506,
      minTicks: EQUITY_MIN_TICKS,
      initialTouchSubCents: 4_506,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 4_503,
    });
    expect(target).toBeGreaterThan(4_503);
    expect(target).toBeLessThanOrEqual(4_506);

    // Very low sub-penny price ($0.0050 x $0.0054) is NOT floored up to $0.01 (100 sub-cents)
    expect(countSpreadTicks(50, 54, EQUITY_MIN_TICKS)).toBe(4);
    const lowLadder = buildSmartChaseLadder('buy', 50, 54, EQUITY_MIN_TICKS, 2);
    expect(lowLadder).toEqual([52, 54]);
    expect(
      computeQuoteSpreadTicks({
        optionId: 'sub-penny',
        chainId: 'c',
        symbol: 'PENNY',
        expirationDate: '2026-12-18',
        strikeSubCents: 10_000,
        optionType: 'call',
        multiplier: 1,
        minTicks: EQUITY_MIN_TICKS,
        bidSubCents: 50,
        askSubCents: 54,
        markSubCents: 52,
        lastTradeSubCents: 52,
        priorCloseSubCents: 50,
        quoteAsOfMs: 1_700_000_000_000,
      }),
    ).toBe(4);
  });
});

describe('Round 2: Equity SMART Chase & Lane 0 execution speed parity', () => {
  it('submits 1-tick ($0.01) equity SMART Chase BUY directly at touch for 1-RTT immediate fill + telemetry', async () => {
    const ledger = createTestLedger();
    const clock = new FakeClock(1_700_000_000_000);
    const rateGovernor = new RateGovernor({ clock });
    const quote: EquityQuoteSnapshot = {
      symbol: 'AAPL',
      lastPriceSubCents: 2_000_050,
      bidSubCents: 2_000_000, // $200.00
      askSubCents: 2_000_100, // $200.01 (1-tick tight spread!)
      quoteAsOfMs: clock.now(),
    };
    const placeEquityOrder = vi.fn(async (params: { limitPriceDecimal?: string; refId: string }): Promise<EquityBrokerOrder> => ({
      brokerOrderId: 'EQ-1TICK-1',
      refId: params.refId,
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AAPL',
      side: 'buy',
      orderType: 'limit',
      state: 'filled',
      quantity: 10,
      processedQuantity: 10,
      remainingQuantity: 0,
      limitPriceSubCents: Math.round(Number(params.limitPriceDecimal) * 10_000),
      averageFillPriceSubCents: Math.round(Number(params.limitPriceDecimal) * 10_000),
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    }));

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      getRateGovernor: () => rateGovernor,
      placeEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [];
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

    const res = await engine.submitEquityOrder({
      refId: '00000000-0000-4000-8000-000000000101',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 10,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
      },
    });

    expect(placeEquityOrder).toHaveBeenCalledTimes(1);
    expect(placeEquityOrder.mock.calls[0]?.[0]?.limitPriceDecimal).toBe('200.01');
    expect(res.order.state).toBe('FILLED');
    expect(res.order.limitPriceSubCents).toBe(2_000_100);

    const filledAudit = ledger.listAuditEvents(10).find((e) => e.eventType === 'ORDER_FILLED');
    expect(filledAudit).toBeDefined();
    expect(filledAudit?.payload['chaseSteps']).toBe(0);
    expect(filledAudit?.payload['executionStyle']).toBe('smart_chase');
    expect(filledAudit?.payload['timeToFirstAckMs']).toBeGreaterThanOrEqual(1);

    engine.close();
    rateGovernor.dispose();
    ledger.close();
  });

  it('wide-spread equity SMART Chase acquires urgentSaga, honors partial-fill momentum grace, walks progressively, and emits price-improvement toast', async () => {
    const ledger = createTestLedger();
    const clock = new FakeClock(1_700_000_000_000);
    const rateGovernor = new RateGovernor({ clock });
    const sagaDepthSnapshots: number[] = [];
    const toasts: Array<{ title: string; detail?: string }> = [];

    let liveQuote: EquityQuoteSnapshot = {
      symbol: 'NVDA',
      lastPriceSubCents: 1_000_500,
      bidSubCents: 1_000_000, // $100.00
      askSubCents: 1_001_000, // $100.10 (10-tick spread)
      quoteAsOfMs: clock.now(),
    };

    let currentBrokerOrder: EquityBrokerOrder = {
      brokerOrderId: 'EQ-WIDE-1',
      refId: '00000000-0000-4000-8000-000000000202',
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'NVDA',
      side: 'buy',
      orderType: 'limit',
      state: 'confirmed',
      quantity: 20,
      processedQuantity: 0,
      remainingQuantity: 20,
      limitPriceSubCents: 1_000_500, // $100.05 midpoint
      averageFillPriceSubCents: null,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      isReplaceable: true,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    let statusPollCount = 0;
    const getEquityOrderById = vi.fn(async () => {
      sagaDepthSnapshots.push(rateGovernor.getMetrics().urgentSagaDepth);
      statusPollCount += 1;
      if (statusPollCount === 1) {
        // First poll: partial fill of 8 shares at $100.05 -> triggers 1 momentum grace window!
        currentBrokerOrder = {
          ...currentBrokerOrder,
          state: 'partially_filled',
          processedQuantity: 8,
          remainingQuantity: 12,
          averageFillPriceSubCents: 1_000_500,
          updatedAtMs: clock.now(),
        };
      } else if (statusPollCount === 2) {
        // Grace poll: remaining 12 shares swept at $100.05 midpoint!
        currentBrokerOrder = {
          ...currentBrokerOrder,
          state: 'filled',
          processedQuantity: 20,
          remainingQuantity: 0,
          averageFillPriceSubCents: 1_000_500,
          updatedAtMs: clock.now(),
        };
      }
      return currentBrokerOrder;
    });

    const replaceEquityOrder = vi.fn();

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      getRateGovernor: () => rateGovernor,
      placeEquityOrder: vi.fn(async () => currentBrokerOrder),
      getEquityOrderById,
      replaceEquityOrder,
    } as unknown as OfficialRobinhoodMcpClient;

    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [];
    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => liveQuote,
      fetchFreshEquityQuote: async () => {
        liveQuote = { ...liveQuote, quoteAsOfMs: clock.now() };
        return liveQuote;
      },
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
      onToast: (t) => toasts.push({ title: t.title, detail: t.detail }),
    });

    await engine.submitEquityOrder({
      refId: '00000000-0000-4000-8000-000000000202',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'NVDA',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 20,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
      },
    });

    // Urgent saga must be active immediately while SMART chase is running
    expect(rateGovernor.getMetrics().urgentSagaDepth).toBe(1);

    // Advance past Step 1 dwell (<=700ms) -> triggers partial-fill momentum grace
    await clock.advance(750);
    expect(statusPollCount).toBe(1);
    expect(replaceEquityOrder).not.toHaveBeenCalled();

    // Advance past grace window (<=350ms) -> fills remaining 12sh at $100.05 without replacing!
    await clock.advance(400);
    expect(statusPollCount).toBe(2);
    expect(replaceEquityOrder).not.toHaveBeenCalled();
    expect(sagaDepthSnapshots.every((d) => d >= 1)).toBe(true);
    expect(rateGovernor.getMetrics().urgentSagaDepth).toBe(0);

    // Price improvement toast: saved $0.05/sh ($1.00 total) vs $100.10 touch!
    const fillToast = toasts.find((t) => t.title.includes('SMART Filled'));
    expect(fillToast?.detail).toContain('Saved $0.05/ct ($1.00 total) vs Touch');

    engine.close();
    rateGovernor.dispose();
    ledger.close();
  });

  it('flattenEquityPosition runs refreshEquityPositions and fetchFreshEquityQuote in parallel and avoids duplicate quote fetch', async () => {
    const ledger = createTestLedger();
    const clock = new FakeClock(1_700_000_000_000);
    const rateGovernor = new RateGovernor({ clock });

    let posStarted = false;
    let quoteStarted = false;
    let bothInFlightConcurrently = false;
    let quoteFetchCount = 0;

    let resolvePos!: (positions: EquityPosition[]) => void;
    let resolveQuote!: (q: EquityQuoteSnapshot) => void;

    const heldPos: EquityPosition = {
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'MSFT',
      instrumentId: 'inst-msft',
      quantity: 10,
      availableQty: 10,
      workingCloseQty: 2, // triggers needsPosRefresh=true
      collateralHeldQty: 0,
      pendingOptionsEventsQty: 0,
      averageCostSubCents: 4_000_000,
      lastPriceSubCents: 4_100_000,
      bidSubCents: 4_099_900,
      askSubCents: 4_100_100,
      dayPnlCents: 0,
      totalPnlCents: 10_000,
      totalPnlPct: 2.5,
      marketValueCents: 410_000,
      tradable: true,
    };

    let cachedQuote: EquityQuoteSnapshot = {
      symbol: 'MSFT',
      lastPriceSubCents: 4_100_000,
      bidSubCents: 4_099_900,
      askSubCents: 4_100_100,
      quoteAsOfMs: clock.now() - 2_000, // stale relative to 1,000ms urgent threshold
    };

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: true,
        hasGetEquityOrders: true,
      }),
      getRateGovernor: () => rateGovernor,
      placeEquityOrder: vi.fn(async (params: { refId: string }): Promise<EquityBrokerOrder> => ({
        brokerOrderId: 'EQ-FLAT-1',
        refId: params.refId,
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'MSFT',
        side: 'sell',
        orderType: 'market',
        state: 'filled',
        quantity: 10,
        processedQuantity: 10,
        remainingQuantity: 0,
        limitPriceSubCents: null,
        averageFillPriceSubCents: 4_099_900,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        isReplaceable: false,
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [heldPos];
    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => cachedQuote,
      fetchFreshEquityQuote: async () => {
        quoteFetchCount += 1;
        quoteStarted = true;
        if (posStarted && quoteStarted) bothInFlightConcurrently = true;
        return new Promise<EquityQuoteSnapshot>((resolve) => {
          resolveQuote = resolve;
        });
      },
      refreshEquityPositions: async () => {
        posStarted = true;
        if (posStarted && quoteStarted) bothInFlightConcurrently = true;
        return new Promise<EquityPosition[]>((resolve) => {
          resolvePos = resolve;
        });
      },
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    const flattenPromise = engine.flattenEquityPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'MSFT',
    });

    // Yield microtasks so both parallel calls initiate
    await Promise.resolve();
    await Promise.resolve();

    expect(bothInFlightConcurrently).toBe(true);
    expect(rateGovernor.getMetrics().urgentSagaDepth).toBe(1);

    cachedQuote = { ...cachedQuote, quoteAsOfMs: clock.now() };
    const updatedPositions = [{ ...heldPos, workingCloseQty: 0 }];
    eqPositions = updatedPositions;
    resolvePos(updatedPositions);
    resolveQuote(cachedQuote);

    const res = await flattenPromise;
    expect(res.order.state).toBe('FILLED');
    // Quote was fetched ONCE in parallel with position refresh and reused by submitEquityOrder!
    expect(quoteFetchCount).toBe(1);
    expect(rateGovernor.getMetrics().urgentSagaDepth).toBe(0);

    engine.close();
    rateGovernor.dispose();
    ledger.close();
  });

  it('confirmCancelledRemainingQty polls getEquityOrderById with adaptive backoff until pending_cancel settles', async () => {
    const ledger = createTestLedger();
    const clock = new FakeClock(1_700_000_000_000);
    const rateGovernor = new RateGovernor({ clock });

    let liveQuote: EquityQuoteSnapshot = {
      symbol: 'AMD',
      lastPriceSubCents: 1_500_500,
      bidSubCents: 1_500_000, // $150.00
      askSubCents: 1_501_000, // $150.10 (10-tick spread)
      quoteAsOfMs: clock.now(),
    };

    const initialBrokerOrder: EquityBrokerOrder = {
      brokerOrderId: 'EQ-CAN-1',
      refId: '00000000-0000-4000-8000-000000000303',
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'AMD',
      side: 'buy',
      orderType: 'limit',
      state: 'confirmed',
      quantity: 10,
      processedQuantity: 0,
      remainingQuantity: 10,
      limitPriceSubCents: 1_500_500,
      averageFillPriceSubCents: null,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      isReplaceable: false, // Force Path-B cancel-and-replace
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    let pollNum = 0;
    const getEquityOrderById = vi.fn(async (): Promise<EquityBrokerOrder> => {
      pollNum += 1;
      // Poll 1 is the pre-walk status check (confirmed);
      // Poll 2 is first cancel-confirm poll (pending_cancel);
      // Poll 3 is second cancel-confirm poll (cancelled, remaining 10)
      if (pollNum === 1) return initialBrokerOrder;
      if (pollNum === 2) return { ...initialBrokerOrder, state: 'pending_cancel' };
      return { ...initialBrokerOrder, state: 'cancelled', remainingQuantity: 0 };
    });

    const placeEquityOrder = vi
      .fn()
      .mockResolvedValueOnce(initialBrokerOrder)
      .mockImplementationOnce(async (params: { refId: string; limitPriceDecimal?: string }): Promise<EquityBrokerOrder> => ({
        ...initialBrokerOrder,
        brokerOrderId: 'EQ-CAN-2',
        refId: params.refId,
        state: 'filled',
        processedQuantity: 10,
        remainingQuantity: 0,
        limitPriceSubCents: Math.round(Number(params.limitPriceDecimal) * 10_000),
        averageFillPriceSubCents: Math.round(Number(params.limitPriceDecimal) * 10_000),
      }));

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: false,
        hasGetEquityOrders: true,
      }),
      getRateGovernor: () => rateGovernor,
      placeEquityOrder,
      cancelEquityOrder: vi.fn(async () => ({ cancelled: true, brokerOrderId: 'EQ-CAN-1' })),
      getEquityOrderById,
    } as unknown as OfficialRobinhoodMcpClient;

    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [];
    const engine = new EquityExecutionEngine({
      mcpClient,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => liveQuote,
      fetchFreshEquityQuote: async () => {
        liveQuote = { ...liveQuote, quoteAsOfMs: clock.now() };
        return liveQuote;
      },
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    await engine.submitEquityOrder({
      refId: '00000000-0000-4000-8000-000000000303',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'AMD',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 10,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
      },
    });

    // Advance past Step 1 dwell (700ms) + 1st cancel-confirm backoff (60ms)
    await clock.advance(750);
    await clock.advance(100);

    expect(pollNum).toBe(3);
    expect(placeEquityOrder).toHaveBeenCalledTimes(2);
    // Replacement stepped progressively toward $150.10 (strictly > $150.05)
    expect(Number(placeEquityOrder.mock.calls[1]?.[0]?.limitPriceDecimal)).toBeGreaterThan(150.05);
    expect(rateGovernor.getMetrics().urgentSagaDepth).toBe(0);

    engine.close();
    rateGovernor.dispose();
    ledger.close();
  });

  it('Path-B cancel-race fill does not double-count shares/savings and multi-leg partial fill records combined VWAP telemetry', async () => {
    const ledger = createTestLedger();
    const clock = new FakeClock(1_700_000_000_000);
    const rateGovernor = new RateGovernor({ clock });
    const toasts: Array<{ title: string; detail?: string }> = [];

    let liveQuote: EquityQuoteSnapshot = {
      symbol: 'META',
      lastPriceSubCents: 5_000_500,
      bidSubCents: 5_000_000, // $500.00
      askSubCents: 5_001_000, // $500.10 (10-tick spread, mid = $500.05)
      quoteAsOfMs: clock.now(),
    };

    const leg1Order: EquityBrokerOrder = {
      brokerOrderId: 'EQ-VWAP-1',
      refId: '00000000-0000-4000-8000-000000000404',
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'META',
      side: 'buy',
      orderType: 'limit',
      state: 'confirmed',
      quantity: 10,
      processedQuantity: 0,
      remainingQuantity: 10,
      limitPriceSubCents: 5_000_500, // $500.05
      averageFillPriceSubCents: null,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      isReplaceable: false,
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    };

    // Case A: Path-B cancel race fills all 10 shares on leg 1 -> must report 10sh (NOT 20sh)
    const mcpClientRace = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: false,
        hasGetEquityOrders: true,
      }),
      getRateGovernor: () => rateGovernor,
      placeEquityOrder: vi.fn(async () => leg1Order),
      getEquityOrderById: vi.fn(async () => leg1Order),
      cancelEquityOrder: vi.fn(async (): Promise<EquityBrokerOrder> => ({
        ...leg1Order,
        state: 'filled',
        processedQuantity: 10,
        remainingQuantity: 0,
        averageFillPriceSubCents: 5_000_500,
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    let eqOrders: EquityBrokerOrder[] = [];
    let eqPositions: EquityPosition[] = [];
    const engineRace = new EquityExecutionEngine({
      mcpClient: mcpClientRace,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => liveQuote,
      fetchFreshEquityQuote: async () => {
        liveQuote = { ...liveQuote, quoteAsOfMs: clock.now() };
        return liveQuote;
      },
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
      onToast: (t) => toasts.push({ title: t.title, detail: t.detail }),
    });

    await engineRace.submitEquityOrder({
      refId: '00000000-0000-4000-8000-000000000404',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'META',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 10,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
      },
    });
    await clock.advance(750);

    const raceToast = toasts.find((t) => t.title.includes('SMART Filled'));
    expect(raceToast?.detail).toContain('Filled 10sh');
    expect(raceToast?.detail).toContain('($0.50 total)');
    expect(raceToast?.detail).not.toContain('20sh');

    const raceFilled = ledger.listAuditEvents(10).find((e) => e.eventType === 'ORDER_FILLED');
    expect(raceFilled?.payload['filledQuantity']).toBe(10);
    expect(raceFilled?.payload['averageFillPriceSubCents']).toBe(5_000_500);
    expect(raceFilled?.payload['slippageVsMidSubCents']).toBe(0);

    engineRace.close();

    // Case B: Path-B multi-leg partial fill (4sh @ $500.05 on leg 1 + 6sh @ $500.07 on leg 2)
    // Combined VWAP = (4*5000500 + 6*5000700)/10 = 5000620 ($500.062), slippage vs mid ($500.05) = +120 subcents
    const leg1Partial: EquityBrokerOrder = {
      ...leg1Order,
      brokerOrderId: 'EQ-VWAP-2',
      refId: '00000000-0000-4000-8000-000000000505',
    };
    const mcpClientMulti = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({
        hasPlaceEquityOrder: true,
        hasReplaceEquityOrder: false,
        hasGetEquityOrders: true,
      }),
      getRateGovernor: () => rateGovernor,
      placeEquityOrder: vi
        .fn()
        .mockResolvedValueOnce(leg1Partial)
        .mockImplementationOnce(async (params: { refId: string }): Promise<EquityBrokerOrder> => ({
          ...leg1Partial,
          brokerOrderId: 'EQ-VWAP-2B',
          refId: params.refId,
          state: 'filled',
          quantity: 6,
          processedQuantity: 6,
          remainingQuantity: 0,
          limitPriceSubCents: 5_000_700,
          averageFillPriceSubCents: 5_000_700,
        })),
      getEquityOrderById: vi.fn(async () => leg1Partial),
      cancelEquityOrder: vi.fn(async (): Promise<EquityBrokerOrder> => ({
        ...leg1Partial,
        state: 'cancelled',
        processedQuantity: 4,
        remainingQuantity: 6,
        averageFillPriceSubCents: 5_000_500,
      })),
    } as unknown as OfficialRobinhoodMcpClient;

    const engineMulti = new EquityExecutionEngine({
      mcpClient: mcpClientMulti,
      ledger,
      clock,
      ignoreMarketClosed: true,
      getAccount: () => TEST_ACCOUNT,
      getPortfolio: () => TEST_PORTFOLIO,
      getEquityQuote: () => liveQuote,
      fetchFreshEquityQuote: async () => {
        liveQuote = { ...liveQuote, quoteAsOfMs: clock.now() };
        return liveQuote;
      },
      getEquityPositions: () => eqPositions,
      getEquityOrders: () => eqOrders,
      setEquityOrders: (o) => {
        eqOrders = o;
      },
      setEquityPositions: (p) => {
        eqPositions = p;
      },
    });

    await engineMulti.submitEquityOrder({
      refId: '00000000-0000-4000-8000-000000000505',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'META',
        side: 'buy',
        orderType: 'smart_chase',
        quantity: 10,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
      },
    });
    await clock.advance(750);

    const multiFilled = ledger
      .listAuditEvents(10)
      .find((e) => e.eventType === 'ORDER_FILLED' && e.payload['brokerOrderId'] === 'EQ-VWAP-2B');
    expect(multiFilled).toBeDefined();
    expect(multiFilled?.payload['filledQuantity']).toBe(10);
    expect(multiFilled?.payload['averageFillPriceSubCents']).toBe(5_000_620);
    expect(multiFilled?.payload['slippageVsMidSubCents']).toBe(120);

    engineMulti.close();
    rateGovernor.dispose();
    ledger.close();
  });
});

describe('GTH overnightMarkOnly SMART Auto-Walk pricing & adaptive dwell', () => {
  it('buildSmartChaseLadder builds strictly monotonic, tick-valid, collar-bounded ladders for XSP BTO and SPX STC on 0x0 overnightMarkOnly quotes', () => {
    // 1. XSP BTO open: mark=$1.50 (15_000), penny ticks (100), collar = max(2*100, round(15000*0.03)=450) = 450 -> collarCap $1.54
    const xspBto = buildSmartChaseLadder('buy', 0, 0, PENNY_MIN_TICKS, 3, {
      positionEffect: 'open',
      overnightMarkOnly: true,
      markSubCents: 15_000,
    });
    expect(xspBto).toEqual([15_000, 15_100, 15_400]);

    // 2. XSP BTO open with small mark=$0.40 -> collar = 2 ticks ($0.42), step3 clamped to collar
    const xspSmallBto = buildSmartChaseLadder('buy', 0, 0, PENNY_MIN_TICKS, 3, {
      positionEffect: 'open',
      overnightMarkOnly: true,
      markSubCents: 4_000,
    });
    expect(xspSmallBto).toEqual([4_000, 4_100, 4_200]);

    // 3. SPX STC close: mark=$12.00 (120_000), nickel/dime ticks (aboveTick=1000 >= $3.00)
    //    anchorMark >= 10*tick -> step2 advances 2 ticks ($11.80), step3 advances 6 ticks ($11.40, within 15% collar $10.20)
    const spxStc = buildSmartChaseLadder('sell', 0, 0, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'close',
      overnightMarkOnly: true,
      markSubCents: 120_000,
    });
    expect(spxStc).toEqual([120_000, 118_000, 114_000]);

    // 4. Cheap SPX STC close: mark=$0.20 (2_000), nickel ticks (500) -> stub floor protects >= $0.10 (2*tick & 50% of $0.20)
    const spxCheapStc = buildSmartChaseLadder('sell', 0, 0, NICKEL_MIN_TICKS, 3, {
      positionEffect: 'close',
      overnightMarkOnly: true,
      markSubCents: 2_000,
    });
    expect(spxCheapStc).toEqual([2_000, 1_500, 1_000]);

    // 5. Non-overnightMarkOnly 0x0 or mark<=0 returns []
    expect(
      buildSmartChaseLadder('buy', 0, 0, PENNY_MIN_TICKS, 3, {
        positionEffect: 'open',
        overnightMarkOnly: false,
        markSubCents: 15_000,
      }),
    ).toEqual([]);
    expect(
      buildSmartChaseLadder('buy', 0, 0, PENNY_MIN_TICKS, 3, {
        positionEffect: 'open',
        overnightMarkOnly: true,
        markSubCents: 0,
      }),
    ).toEqual([]);
  });

  it('computeLiveSmartChaseTarget walks progressively on 0x0 liveOvernightMarkOnly quotes, respects collar/stub floor, and never walks backwards', () => {
    // 1. XSP BTO open: initial=$1.50, resting=$1.50, collarCap=$1.54
    const step1 = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 0,
      liveAskSubCents: 0,
      minTicks: PENNY_MIN_TICKS,
      initialTouchSubCents: 15_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 15_000,
      liveOvernightMarkOnly: true,
      liveMarkSubCents: 15_000,
    });
    expect(step1).toBe(15_200);

    const step2 = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 0,
      liveAskSubCents: 0,
      minTicks: PENNY_MIN_TICKS,
      initialTouchSubCents: 15_000,
      stepIndex: 1,
      totalSteps: 2,
      currentRestingPriceSubCents: 15_200,
      liveOvernightMarkOnly: true,
      liveMarkSubCents: 15_000,
    });
    expect(step2).toBe(15_400);

    // 2. Runaway mark spike above collarCap ($1.90) is clamped at collarCap ($1.54)
    const clampedBuy = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 0,
      liveAskSubCents: 0,
      minTicks: PENNY_MIN_TICKS,
      initialTouchSubCents: 15_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 15_000,
      liveOvernightMarkOnly: true,
      liveMarkSubCents: 19_000,
    });
    expect(clampedBuy).toBe(15_400);

    // 3. Favorable mark drop below resting ($1.40 < $1.52) never moves backwards below resting
    const noBackwardsBuy = computeLiveSmartChaseTarget({
      side: 'buy',
      positionEffect: 'open',
      liveBidSubCents: 0,
      liveAskSubCents: 0,
      minTicks: PENNY_MIN_TICKS,
      initialTouchSubCents: 15_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 15_200,
      liveOvernightMarkOnly: true,
      liveMarkSubCents: 14_000,
    });
    expect(noBackwardsBuy).toBeGreaterThan(15_200);
    expect(noBackwardsBuy).toBeLessThanOrEqual(15_400);

    // 4. SPX STC close: initial=$10.00 (100_000), collarFloor=$8.50 (85_000)
    const sellStep1 = computeLiveSmartChaseTarget({
      side: 'sell',
      positionEffect: 'close',
      liveBidSubCents: 0,
      liveAskSubCents: 0,
      minTicks: NICKEL_MIN_TICKS,
      initialTouchSubCents: 100_000,
      stepIndex: 0,
      totalSteps: 2,
      currentRestingPriceSubCents: 100_000,
      liveOvernightMarkOnly: true,
      liveMarkSubCents: 100_000,
    });
    expect(sellStep1).toBe(93_000);

    // 5. Cheap SPX STC close stub-floor protection ($0.20 anchor -> floor $0.10 even if mark crashes to $0.05)
    const stubProtectedSell = computeLiveSmartChaseTarget({
      side: 'sell',
      positionEffect: 'close',
      liveBidSubCents: 0,
      liveAskSubCents: 0,
      minTicks: NICKEL_MIN_TICKS,
      initialTouchSubCents: 2_000,
      stepIndex: 1,
      totalSteps: 2,
      currentRestingPriceSubCents: 1_500,
      liveOvernightMarkOnly: true,
      liveMarkSubCents: 500,
    });
    expect(stubProtectedSell).toBe(1_000);

    // 6. Regular 0x0 without liveOvernightMarkOnly still returns null
    expect(
      computeLiveSmartChaseTarget({
        side: 'buy',
        positionEffect: 'open',
        liveBidSubCents: 0,
        liveAskSubCents: 0,
        minTicks: PENNY_MIN_TICKS,
        initialTouchSubCents: 15_000,
        stepIndex: 0,
        totalSteps: 2,
        currentRestingPriceSubCents: 15_000,
      }),
    ).toBeNull();
  });

  it('computeAdaptiveSmartDwellMs uses GTH-appropriate dwells for isOvernightMarkOnly with wire-flight credit', () => {
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        isOvernightMarkOnly: true,
      }),
    ).toBe(1_500);

    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 1,
        isOvernightMarkOnly: true,
      }),
    ).toBe(1_200);

    // Wire-flight credit subtracts 0.45 * RTT and respects 600ms open floor
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        brokerRttEwmaMs: 400,
        isOvernightMarkOnly: true,
      }),
    ).toBe(1_320);

    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 1,
        brokerRttEwmaMs: 2_000,
        isOvernightMarkOnly: true,
      }),
    ).toBe(600);

    // Close / smartFastPace: 900ms base, 500ms floor
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'close',
        spreadTicks: 2,
        stepIndex: 0,
        isOvernightMarkOnly: true,
      }),
    ).toBe(900);

    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        smartFastPace: true,
        brokerRttEwmaMs: 1_500,
        isOvernightMarkOnly: true,
      }),
    ).toBe(500);

    // Explicit caller override still takes precedence
    expect(
      computeAdaptiveSmartDwellMs({
        explicitIntervalMs: 350,
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        isOvernightMarkOnly: true,
      }),
    ).toBe(350);
  });
});

describe('Fill Speed & Smart Protective Flatten optimizations', () => {
  it('computeAdaptiveSmartDwellMs adds Path-B midpoint-capture dwell ONLY on patient opening Step 1 (2–5 ticks)', () => {
    // 2-tick opening Step 1 without native replace gets +140ms (320 -> 460ms) to avoid 1.5s cancel-replace gap
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        hasNativeReplace: false,
      }),
    ).toBe(460);

    // With live 386ms RTT EWMA, stays ~286ms local dwell instead of prematurely cancelling at 146ms
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        brokerRttEwmaMs: 386,
        hasNativeReplace: false,
      }),
    ).toBe(286);

    // Closing exits and smartFastPace remain blazing fast even without native replace
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'close',
        spreadTicks: 2,
        stepIndex: 0,
        hasNativeReplace: false,
      }),
    ).toBe(250);
    expect(
      computeAdaptiveSmartDwellMs({
        positionEffect: 'open',
        spreadTicks: 2,
        stepIndex: 0,
        smartFastPace: true,
        hasNativeReplace: false,
      }),
    ).toBe(Math.round(320 * 0.72));
  });

  it('smartProtective flatten submits Step 1 at live Touch (zero worse-than-touch charity) and escalates 1 tick through touch after 180ms if still resting', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 21, 16, 0, 0));
    const ledger = createTestLedger();
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });

    const wideQuote: OptionContractQuote = {
      optionId: 'OPT-NVDA-141C',
      symbol: 'NVDA',
      strikeSubCents: 1_410_000,
      expirationDate: '2026-12-24',
      optionType: 'call',
      bidSubCents: 55_000, // $5.50
      askSubCents: 60_000, // $6.00 (10-tick spread)
      markSubCents: 57_500,
      lastTradeSubCents: 57_500,
      volume: 100,
      openInterest: 500,
      delta: 0.5,
      gamma: 0.04,
      theta: -0.1,
      vega: 0.1,
      impliedVolatility: 0.4,
      minTicks: NICKEL_MIN_TICKS,
      multiplier: 100,
      quoteAsOfMs: clock.now(),
    };
    const pos: OptionPosition = {
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: wideQuote.optionId,
      symbol: 'NVDA',
      strikeSubCents: wideQuote.strikeSubCents,
      expirationDate: wideQuote.expirationDate,
      optionType: 'call',
      positionType: 'long',
      quantity: 2,
      availableQty: 2,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
      averageCostPerShareSubCents: 50_000,
      markSubCents: 57_500,
      bidSubCents: 55_000,
      askSubCents: 60_000,
      unrealizedPnlCents: 15_000,
      unrealizedPnlPct: 15,
      marketValueCents: 115_000,
      multiplier: 100,
      minTicks: NICKEL_MIN_TICKS,
      dte: 3,
      delta: 0.5,
      gamma: 0.04,
      theta: -0.1,
      vega: 0.1,
      tradable: true,
    };

    const placedPrices: string[] = [];
    let brokerOrders: BrokerOrder[] = [];
    let positions: OptionPosition[] = [pos];

    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [TEST_ACCOUNT],
      getActiveAccountNumber: () => TEST_ACCOUNT.accountNumber,
      getPortfolio: () => TEST_PORTFOLIO,
      getOptionPositions: () => positions,
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...wideQuote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: (next) => {
        positions = next;
      },
    };

    let orderSeq = 0;
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasMarketOptionOrders: true }),
      getOptionPositions: vi.fn(async () => positions),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionQuotes: vi.fn(async () => new Map([[wideQuote.optionId, { ...wideQuote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: vi.fn(async (p: { limitPriceDecimal?: string; refId: string; quantity: number }) => {
        orderSeq += 1;
        placedPrices.push(p.limitPriceDecimal ?? '');
        const bo: BrokerOrder = {
          brokerOrderId: `FLAT-ORD-${orderSeq}`,
          refId: p.refId,
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'NVDA',
          quantity: p.quantity,
          processedQuantity: 0,
          remainingQuantity: p.quantity,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          orderType: 'limit',
          timeInForce: 'gfd',
          state: 'confirmed',
          isReplaceable: true,
          legs: [
            {
              optionId: wideQuote.optionId,
              side: 'sell',
              positionEffect: 'close',
              ratioQuantity: 1,
            },
          ],
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [bo];
        return bo;
      }),
      getOptionOrderById: vi.fn(async () => brokerOrders[0] ?? null),
      replaceOptionOrder: vi.fn(async (p: { brokerOrderId: string; limitPriceDecimal: string }) => {
        placedPrices.push(p.limitPriceDecimal);
        const filled: BrokerOrder = {
          ...brokerOrders[0]!,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          averageFillPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          processedQuantity: 2,
          remainingQuantity: 0,
          state: 'filled',
          isReplaceable: false,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [filled];
        return filled;
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    const flatRes = await engine.flattenPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: wideQuote.optionId,
      aggressionTicks: 1,
      smartProtective: true,
    });
    expect(flatRes.haltedForManual).toBe(false);
    // Step 1 submits right at live Touch ($5.50), NOT $5.40 below bid!
    expect(placedPrices).toEqual(['5.50']);

    // Still unfilled after 180ms -> protective escalation walks 1 tick through live bid ($5.40 for >=$3 nickel/dime ticks)
    await clock.advance(200);
    expect(placedPrices).toEqual(['5.50', '5.40']);

    engine.abortAllActiveChases();
    rateGovernor.dispose();
    ledger.close();
  });

  it('watchFastFillSettlement confirms unconfirmed marketable orders in 1 single-order RTT when enableFastFillWatch is true', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 21, 16, 0, 0));
    const ledger = createTestLedger();
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });

    const quote: OptionContractQuote = {
      optionId: 'OPT-SPY-730C',
      symbol: 'SPY',
      strikeSubCents: 7_300_000,
      expirationDate: '2026-12-24',
      optionType: 'call',
      bidSubCents: 10_000,
      askSubCents: 10_100,
      markSubCents: 10_050,
      lastTradeSubCents: 10_050,
      volume: 1000,
      openInterest: 5000,
      delta: 0.5,
      gamma: 0.05,
      theta: -0.05,
      vega: 0.05,
      impliedVolatility: 0.2,
      minTicks: PENNY_MIN_TICKS,
      multiplier: 100,
      quoteAsOfMs: clock.now(),
    };
    let brokerOrders: BrokerOrder[] = [];
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [TEST_ACCOUNT],
      getActiveAccountNumber: () => TEST_ACCOUNT.accountNumber,
      getPortfolio: () => TEST_PORTFOLIO,
      getOptionPositions: () => [],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...quote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const getByIdSpy = vi.fn(async (): Promise<BrokerOrder> => ({
      brokerOrderId: 'FAST-FILL-1',
      refId: '00000000-0000-4000-8000-000000000901',
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'SPY',
      quantity: 1,
      processedQuantity: 1,
      remainingQuantity: 0,
      limitPriceSubCents: 10_100,
      averageFillPriceSubCents: 10_000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'filled',
      isReplaceable: false,
      legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
      createdAtMs: clock.now(),
      updatedAtMs: clock.now(),
    }));
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: false, hasMarketOptionOrders: true }),
      placeOptionOrder: vi.fn(async (p: { refId: string }): Promise<BrokerOrder> => ({
        brokerOrderId: 'FAST-FILL-1',
        refId: p.refId,
        accountNumber: TEST_ACCOUNT.accountNumber,
        symbol: 'SPY',
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: 10_100,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'unconfirmed',
        isReplaceable: false,
        legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'open', ratioQuantity: 1 }],
        createdAtMs: clock.now(),
        updatedAtMs: clock.now(),
      })),
      getOptionOrderById: getByIdSpy,
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
      enableFastFillWatch: true,
    });

    const submitRes = await engine.submitOrder({
      refId: '00000000-0000-4000-8000-000000000901',
      intent: {
        accountNumber: TEST_ACCOUNT.accountNumber,
        optionId: quote.optionId,
        symbol: 'SPY',
        strikeSubCents: quote.strikeSubCents,
        expirationDate: quote.expirationDate,
        optionType: 'call',
        action: 'BTO',
        orderType: 'limit',
        quantity: 1,
        limitPriceSubCents: 10_100,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: false,
      },
    });
    expect(submitRes.order.state).toBe('ACCEPTED_WORKING');

    await clock.advance(350);
    expect(getByIdSpy).toHaveBeenCalledTimes(1);
    expect(ledger.findOrderById(submitRes.order.id)?.state).toBe('FILLED');

    engine.abortAllActiveChases();
    rateGovernor.dispose();
    ledger.close();
  });

  it('watchProtectiveFlattenEscalation caps unfloored buy-side ask spikes and skips escalation when live quote is stale', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 21, 16, 0, 0));
    const ledger = createTestLedger();
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });

    let quote: OptionContractQuote = {
      optionId: 'OPT-SHORT-SPIKE',
      symbol: 'SPY',
      strikeSubCents: 7_300_000,
      expirationDate: '2026-12-24',
      optionType: 'call',
      bidSubCents: 9_800,
      askSubCents: 10_000,
      markSubCents: 9_900,
      lastTradeSubCents: 9_900,
      volume: 500,
      openInterest: 2000,
      delta: 0.5,
      gamma: 0.05,
      theta: -0.05,
      vega: 0.05,
      impliedVolatility: 0.2,
      minTicks: PENNY_MIN_TICKS,
      multiplier: 100,
      quoteAsOfMs: clock.now(),
    };
    const shortPos: OptionPosition = {
      optionId: quote.optionId,
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'SPY',
      strikeSubCents: quote.strikeSubCents,
      expirationDate: quote.expirationDate,
      optionType: 'call',
      positionType: 'short',
      quantity: 2,
      availableQty: 2,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
      averageCostPerShareSubCents: 10_000,
      markSubCents: 9_900,
      bidSubCents: 9_800,
      askSubCents: 10_000,
      unrealizedPnlCents: 200,
      unrealizedPnlPct: 1,
      marketValueCents: -19_800,
      minTicks: PENNY_MIN_TICKS,
      multiplier: 100,
      dte: 3,
      delta: -0.5,
      gamma: -0.05,
      theta: 0.05,
      vega: -0.05,
      tradable: true,
    };

    let brokerOrders: BrokerOrder[] = [];
    const placedPrices: string[] = [];
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [TEST_ACCOUNT],
      getActiveAccountNumber: () => TEST_ACCOUNT.accountNumber,
      getPortfolio: () => TEST_PORTFOLIO,
      getOptionPositions: () => [shortPos],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => quote,
      upsertQuote: (q) => {
        quote = q;
      },
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    let simulateStaleQuote = false;
    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasMarketOptionOrders: true }),
      getOptionPositions: vi.fn(async () => [shortPos]),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionQuotes: vi.fn(async () => {
        if (simulateStaleQuote) {
          return new Map();
        }
        return new Map([[quote.optionId, { ...quote, quoteAsOfMs: clock.now() }]]);
      }),
      placeOptionOrder: vi.fn(async (p: { refId: string; quantity: number; limitPriceDecimal?: string }) => {
        placedPrices.push(p.limitPriceDecimal ?? '');
        const bo: BrokerOrder = {
          brokerOrderId: `FLAT-SHORT-${placedPrices.length}`,
          refId: p.refId,
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'SPY',
          quantity: p.quantity,
          processedQuantity: 0,
          remainingQuantity: p.quantity,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          orderType: 'limit',
          timeInForce: 'gfd',
          state: 'confirmed',
          isReplaceable: true,
          legs: [{ optionId: quote.optionId, side: 'buy', positionEffect: 'close', ratioQuantity: 1 }],
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [bo];
        return bo;
      }),
      getOptionOrderById: vi.fn(async () => brokerOrders[0] ?? null),
      replaceOptionOrder: vi.fn(async (p: { limitPriceDecimal: string }) => {
        placedPrices.push(p.limitPriceDecimal);
        const filled: BrokerOrder = {
          ...brokerOrders[0]!,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          averageFillPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          processedQuantity: 2,
          remainingQuantity: 0,
          state: 'filled',
          isReplaceable: false,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [filled];
        return filled;
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    await engine.flattenPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: quote.optionId,
      aggressionTicks: 1,
      smartProtective: true,
    });
    expect(placedPrices).toEqual(['1.00']);

    // During 180ms dwell, live ask spikes to $3.00 -> unfloored buy-side flash-ask ceiling clamps at $1.00 + 15% = $1.15
    quote = { ...quote, askSubCents: 30_000, markSubCents: 20_000, quoteAsOfMs: clock.now() };
    await clock.advance(200);
    expect(placedPrices).toEqual(['1.00', '1.15']);

    // Case 2: if escalation quote refresh returns nothing and cached quote is stale, skip escalation cleanly
    placedPrices.length = 0;
    brokerOrders = [];
    quote = { ...quote, askSubCents: 10_000, markSubCents: 9_900, quoteAsOfMs: clock.now() };
    await engine.flattenPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: quote.optionId,
      aggressionTicks: 1,
      smartProtective: true,
    });
    expect(placedPrices).toEqual(['1.00']);
    simulateStaleQuote = true;
    quote = { ...quote, quoteAsOfMs: clock.now() - 30_000 };
    await clock.advance(200);
    expect(placedPrices).toEqual(['1.00']);

    engine.abortAllActiveChases();
    rateGovernor.dispose();
    ledger.close();
  });

  it('watchProtectiveFlattenEscalation threads panicFloorSubCents through walkOrder so Step 2 passes collar guards', async () => {
    const clock = new FakeClock(Date.UTC(2026, 11, 21, 16, 0, 0));
    const ledger = createTestLedger();
    const rateGovernor = new RateGovernor({ clock, totalRatePerSec: 100, totalBurst: 100 });

    // Wide spread where bid ($5.00) is far below midpoint ($6.50 -> 23% collar breach without panicFloorSubCents)
    const wideSellQuote: OptionContractQuote = {
      optionId: 'OPT-FLOOR-1',
      symbol: 'NVDA',
      strikeSubCents: 1_400_000,
      expirationDate: '2026-12-24',
      optionType: 'call',
      bidSubCents: 50_000,
      askSubCents: 80_000,
      markSubCents: 65_000,
      lastTradeSubCents: 65_000,
      volume: 100,
      openInterest: 500,
      delta: 0.5,
      gamma: 0.04,
      theta: -0.1,
      vega: 0.1,
      impliedVolatility: 0.4,
      minTicks: NICKEL_MIN_TICKS,
      multiplier: 100,
      quoteAsOfMs: clock.now(),
    };
    const longPos: OptionPosition = {
      optionId: wideSellQuote.optionId,
      accountNumber: TEST_ACCOUNT.accountNumber,
      symbol: 'NVDA',
      strikeSubCents: wideSellQuote.strikeSubCents,
      expirationDate: wideSellQuote.expirationDate,
      optionType: 'call',
      positionType: 'long',
      quantity: 1,
      availableQty: 1,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      pendingExerciseQty: 0,
      averageCostPerShareSubCents: 60_000,
      markSubCents: 65_000,
      bidSubCents: 50_000,
      askSubCents: 80_000,
      unrealizedPnlCents: 5_000,
      unrealizedPnlPct: 8,
      marketValueCents: 65_000,
      multiplier: 100,
      minTicks: NICKEL_MIN_TICKS,
      dte: 3,
      delta: 0.5,
      gamma: 0.04,
      theta: -0.1,
      vega: 0.1,
      tradable: true,
    };

    let brokerOrders: BrokerOrder[] = [];
    const placedPrices: string[] = [];
    const stateProvider: BrokerStateProvider = {
      getAccounts: () => [TEST_ACCOUNT],
      getActiveAccountNumber: () => TEST_ACCOUNT.accountNumber,
      getPortfolio: () => TEST_PORTFOLIO,
      getOptionPositions: () => [longPos],
      getBrokerOrders: () => brokerOrders,
      getQuote: () => ({ ...wideSellQuote, quoteAsOfMs: clock.now() }),
      upsertQuote: () => {},
      updateBrokerOrders: (orders) => {
        brokerOrders = orders;
      },
      updateOptionPositions: () => {},
    };

    const mcpClient = {
      getTransportState: () => 'READY',
      getCapabilities: () => ({ hasReplaceOptionOrder: true, hasMarketOptionOrders: true }),
      getOptionPositions: vi.fn(async () => [longPos]),
      getOptionOrders: vi.fn(async () => brokerOrders),
      getOptionQuotes: vi.fn(async () => new Map([[wideSellQuote.optionId, { ...wideSellQuote, quoteAsOfMs: clock.now() }]])),
      placeOptionOrder: vi.fn(async (p: { refId: string; quantity: number; limitPriceDecimal?: string }) => {
        placedPrices.push(p.limitPriceDecimal ?? '');
        const bo: BrokerOrder = {
          brokerOrderId: 'FLAT-FLOOR-1',
          refId: p.refId,
          accountNumber: TEST_ACCOUNT.accountNumber,
          symbol: 'NVDA',
          quantity: p.quantity,
          processedQuantity: 0,
          remainingQuantity: p.quantity,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          orderType: 'limit',
          timeInForce: 'gfd',
          state: 'confirmed',
          isReplaceable: true,
          legs: [{ optionId: wideSellQuote.optionId, side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
          createdAtMs: clock.now(),
          updatedAtMs: clock.now(),
        };
        brokerOrders = [bo];
        return bo;
      }),
      getOptionOrderById: vi.fn(async () => brokerOrders[0] ?? null),
      replaceOptionOrder: vi.fn(async (p: { limitPriceDecimal: string }) => {
        placedPrices.push(p.limitPriceDecimal);
        const filled: BrokerOrder = {
          ...brokerOrders[0]!,
          limitPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          averageFillPriceSubCents: Math.round(Number(p.limitPriceDecimal) * 10_000),
          processedQuantity: 1,
          remainingQuantity: 0,
          state: 'filled',
          isReplaceable: false,
          updatedAtMs: clock.now(),
        };
        brokerOrders = [filled];
        return filled;
      }),
    } as unknown as OfficialRobinhoodMcpClient;

    const engine = new ExecutionEngine({
      ledger,
      mcpClient,
      stateProvider,
      rateGovernor,
      clock,
      ignoreMarketClosed: true,
    });

    await engine.flattenPosition({
      accountNumber: TEST_ACCOUNT.accountNumber,
      optionId: wideSellQuote.optionId,
      aggressionTicks: 1,
      smartProtective: true,
      panicFloorSubCents: 48_000, // $4.80 floor covers both $5.00 touch and $4.90 Step-2 escalation
    });
    expect(placedPrices).toEqual(['5.00']);

    await clock.advance(200);
    // Step 2 must walk cleanly to $4.90 (>= $4.80 floor) without being rejected by COLLAR_BREACH!
    expect(placedPrices).toEqual(['5.00', '4.90']);

    engine.abortAllActiveChases();
    rateGovernor.dispose();
    ledger.close();
  });
});
