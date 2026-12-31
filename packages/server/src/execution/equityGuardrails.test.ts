import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RISK_POLICY,
  EQUITY_MIN_TICKS,
  EquityOrderIntentSchema,
  GUARD_CHECK_CODES,
  formatSubCentsToBrokerPrice,
  getEquityMarketSessionStatus,
  getStartOfEasternDayMs,
  isValidTickPrice,
  roundToTick,
  stepPriceByTicks,
  type Account,
  type EquityPosition,
  type PortfolioSummary,
} from '@better-robinhood/shared';
import { FakeRobinhoodMcpServer } from '@better-robinhood/fake-mcp';
import { createApp } from '../api/createApp.js';
import { InMemoryTokenStore } from '../auth/tokenStore.js';
import { FakeClock } from '../clock.js';
import {
  evaluateEquityOrderGuards,
  isEquityBrokerOrderOpen,
  reconcileEquityPositionsWorkingClose,
  sumOpenWorkingEquitySellQty,
  sumUnmatchedLocalEquitySellQty,
} from './equityGuardrails.js';

async function settleWithFakeClock<T>(
  clock: FakeClock,
  promise: Promise<T>,
  stepMs = 50,
  maxWallMs = 15_000,
): Promise<T> {
  let done = false;
  let val!: T;
  let err: unknown;
  let failed = false;
  promise.then(
    (v) => {
      val = v;
      done = true;
    },
    (e) => {
      err = e;
      failed = true;
      done = true;
    },
  );
  const deadlineMs = performance.now() + maxWallMs;
  while (!done) {
    await new Promise<void>((r) => setImmediate(r));
    if (!done && clock.pendingCount() > 0) {
      await clock.advance(stepMs);
    }
    if (!done && performance.now() > deadlineMs) {
      throw new Error(`settleWithFakeClock exceeded ${maxWallMs}ms wall-clock budget`);
    }
  }
  if (failed) throw err;
  return val;
}

const BASE_ACCOUNT: Account = {
  accountNumber: 'RH-AG-4821',
  type: 'margin',
  brokerageAccountType: 'agentic',
  agenticAllowed: true,
  optionLevel: 'level_3',
  state: 'active',
};

const BASE_PORTFOLIO: PortfolioSummary = {
  accountNumber: 'RH-AG-4821',
  totalValueCents: 100_000_00, // $100,000
  equityValueCents: 40_000_00,
  optionsValueCents: 10_000_00,
  cashCents: 50_000_00,
  buyingPowerCents: 80_000_00, // $80,000 Equity BP
  optionsBuyingPowerCents: 40_000_00,
  dayPnlCents: 500_00,
  dayPnlPct: 0.5,
  asOfMs: Date.UTC(2026, 11, 16, 15, 0, 0), // Wed 10:00 ET (RTH)
};

// Wed Dec 16 2026 10:00 ET (15:00 UTC)
const RTH_NOW_MS = Date.UTC(2026, 11, 16, 15, 0, 0);
// Wed Dec 16 2026 08:00 ET (13:00 UTC) -> Pre-Market Extended
const PRE_MARKET_MS = Date.UTC(2026, 11, 16, 13, 0, 0);
// Wed Dec 16 2026 17:30 ET (22:30 UTC) -> After-Hours Extended
const AFTER_HOURS_MS = Date.UTC(2026, 11, 16, 22, 30, 0);
// Wed Dec 16 2026 22:00 ET (Dec 17 03:00 UTC) -> 24-Hour Market
const OVERNIGHT_24H_MS = Date.UTC(2026, 11, 17, 3, 0, 0);
// Sat Dec 19 2026 12:00 ET (17:00 UTC) -> Closed Weekend
const WEEKEND_CLOSED_MS = Date.UTC(2026, 11, 19, 17, 0, 0);

describe('Shares (Equities) tick math, sessions & guardrails', () => {
  it('supports SEC Rule 612 sub-dollar $0.0001 ticks below $1.00 and $0.01 at/above $1.00', () => {
    expect(isValidTickPrice(4525, EQUITY_MIN_TICKS)).toBe(true); // $0.4525
    expect(formatSubCentsToBrokerPrice(4525, EQUITY_MIN_TICKS)).toBe('0.4525');
    expect(isValidTickPrice(10_000, EQUITY_MIN_TICKS)).toBe(true); // $1.00
    expect(isValidTickPrice(10_050, EQUITY_MIN_TICKS)).toBe(false); // $1.005 invalid >= $1.00
    expect(roundToTick(10_050, EQUITY_MIN_TICKS, 'nearest')).toBe(10_100);
    expect(stepPriceByTicks(10_000, -1, EQUITY_MIN_TICKS)).toBe(9_999); // $1.00 -> $0.9999
    expect(formatSubCentsToBrokerPrice(141_8000, EQUITY_MIN_TICKS)).toBe('141.80');
  });

  it('classifies US equity sessions across RTH, Pre-Market, After-Hours, 24-Hour Market, and Closed', () => {
    expect(getEquityMarketSessionStatus(RTH_NOW_MS).state).toBe('REGULAR_OPEN');
    expect(getEquityMarketSessionStatus(PRE_MARKET_MS).state).toBe('PRE_MARKET');
    expect(getEquityMarketSessionStatus(AFTER_HOURS_MS).state).toBe('AFTER_HOURS');
    expect(getEquityMarketSessionStatus(OVERNIGHT_24H_MS).state).toBe('OVERNIGHT_24H');
    expect(getEquityMarketSessionStatus(WEEKEND_CLOSED_MS).state).toBe('CLOSED');
  });

  it('blocks selling shares locked as covered-call collateral with explicit SHARES_LOCKED_FOR_COLLATERAL code', () => {
    const pos: EquityPosition = {
      accountNumber: 'RH-AG-4821',
      symbol: 'NVDA',
      quantity: 120,
      availableQty: 20,
      workingCloseQty: 0,
      collateralHeldQty: 100,
      pendingOptionsEventsQty: 0,
      averageCostSubCents: 130_0000,
      lastPriceSubCents: 141_8000,
      bidSubCents: 141_7900,
      askSubCents: 141_8100,
      dayPnlCents: 0,
      totalPnlCents: 0,
      totalPnlPct: 0,
      marketValueCents: 17_016_00,
      tradable: true,
    };

    const res = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'NVDA',
        side: 'sell',
        orderType: 'limit',
        quantity: 50,
        limitPriceSubCents: 141_8000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: {
        symbol: 'NVDA',
        lastPriceSubCents: 141_8000,
        bidSubCents: 141_7900,
        askSubCents: 141_8100,
        quoteAsOfMs: RTH_NOW_MS - 500,
      },
      position: pos,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });

    expect(res.allowed).toBe(false);
    expect(res.checks.some((c) => c.code === GUARD_CHECK_CODES.SHARES_LOCKED_FOR_COLLATERAL)).toBe(true);
  });

  it('emits a non-blocking WARN (never BLOCK) on wide equity bid/ask spread', () => {
    const res = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'NVDA',
        side: 'buy',
        orderType: 'limit',
        quantity: 5,
        limitPriceSubCents: 141_0000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE', equitySpreadWarningBps: 75 },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: {
        symbol: 'NVDA',
        lastPriceSubCents: 141_0000,
        bidSubCents: 140_0000,
        askSubCents: 142_0000, // ~142 bps > 75 bps threshold
        quoteAsOfMs: RTH_NOW_MS - 200,
      },
      position: null,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });

    expect(res.allowed).toBe(true);
    expect(
      res.checks.some(
        (c) =>
          c.code === GUARD_CHECK_CODES.WIDE_SPREAD_ACKNOWLEDGED &&
          c.severity === 'WARN' &&
          c.allowed,
      ),
    ).toBe(true);
    expect(res.checks.some((c) => c.code === GUARD_CHECK_CODES.WIDE_SPREAD_ACK_REQUIRED)).toBe(
      false,
    );
  });

  it('enforces Limit-only and blocks fractional shares during Extended & 24-Hour sessions', () => {
    const mktExt = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'SPY',
        side: 'buy',
        orderType: 'market',
        quantity: 5,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'extended_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: {
        symbol: 'SPY',
        lastPriceSubCents: 598_4200,
        bidSubCents: 598_4000,
        askSubCents: 598_4400,
        quoteAsOfMs: AFTER_HOURS_MS - 200,
      },
      position: null,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: AFTER_HOURS_MS,
      hasPlaceEquityOrder: true,
    });
    expect(mktExt.allowed).toBe(false);
    expect(mktExt.checks.some((c) => c.code === GUARD_CHECK_CODES.EXTENDED_HOURS_LIMIT_ONLY)).toBe(true);

    const frac24h = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'SPY',
        side: 'buy',
        orderType: 'limit',
        quantity: 1.5,
        limitPriceSubCents: 598_4400,
        timeInForce: 'gfd',
        marketHours: 'all_day_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: {
        symbol: 'SPY',
        lastPriceSubCents: 598_4200,
        bidSubCents: 598_4000,
        askSubCents: 598_4400,
        quoteAsOfMs: OVERNIGHT_24H_MS - 200,
      },
      position: null,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: OVERNIGHT_24H_MS,
      hasPlaceEquityOrder: true,
    });
    expect(frac24h.allowed).toBe(false);
    expect(frac24h.checks.some((c) => c.code === GUARD_CHECK_CODES.FRACTIONAL_EXTENDED_HOURS_BLOCKED)).toBe(true);
  });

  it('executes end-to-end equity buy, fractional buy, passive limit walk/cancel, and flatten via EquityExecutionEngine', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'brh-eq-test-'));
    const fixedNow = Date.now();
    const clock = new FakeClock(fixedNow);
    const sim = new FakeRobinhoodMcpServer({
      host: '127.0.0.1',
      port: 0,
      nowMs: fixedNow,
      devBypassToken: 'eq-test-tok',
    });
    const simAddr = await sim.start();
    const ctx = createApp({
      host: '127.0.0.1',
      port: 0,
      mcpUrl: simAddr.mcpUrl,
      isSimServer: true,
      dbPath: join(tempDir, 'eq.sqlite'),
      clock,
      tokenStore: new InMemoryTokenStore({
        accessToken: 'eq-test-tok',
        refreshToken: null,
        expiresAtMs: fixedNow + 3_600_000,
        clientId: 'eq-test',
        redirectUri: 'http://127.0.0.1:41973/oauth/callback',
        issuer: simAddr.baseUrl,
      }),
      allowLoopbackAutoSession: true,
      ignoreMarketClosed: true,
      disableBackgroundPolling: true,
      logLevel: 'silent',
    });

    const settle = <T>(p: Promise<T>) => settleWithFakeClock(clock, p);

    try {
      await settle(ctx.initializeConnection());
      ctx.ledger.saveRiskPolicy({ ...ctx.ledger.getRiskPolicy(), mode: 'LIVE' }, clock.now());

      // 1. Buy 2.5 fractional shares of AAPL at market
      const beforeAapl = ctx.buildSnapshot().equityPositions.find((p) => p.symbol === 'AAPL')!.quantity;
      const buyRes = await settle(
        ctx.equityExecutionEngine.submitEquityOrder({
          refId: '11111111-1111-4111-8111-111111111111',
          intent: {
            accountNumber: 'RH-AG-4821',
            symbol: 'AAPL',
            side: 'buy',
            orderType: 'market',
            quantity: 2.5,
            limitPriceSubCents: 0,
            timeInForce: 'gfd',
            marketHours: 'regular_hours',
            skipBrokerReview: true,
            ackWideSpread: false,
            ackCollarOverride: false,
          },
        }),
      );
      expect(buyRes.order.assetClass).toBe('equity');
      expect(buyRes.order.state).toBe('FILLED');
      expect(buyRes.order.filledQuantity).toBe(2.5);
      const afterAapl = ctx.buildSnapshot().equityPositions.find((p) => p.symbol === 'AAPL')!.quantity;
      expect(afterAapl).toBeCloseTo(beforeAapl + 2.5, 4);

      // 2. Passive limit order -> rests open -> cancel cleanly
      const passiveRes = await settle(
        ctx.equityExecutionEngine.submitEquityOrder({
          refId: '22222222-2222-4222-8222-222222222222',
          intent: {
            accountNumber: 'RH-AG-4821',
            symbol: 'AAPL',
            side: 'buy',
            orderType: 'limit',
            quantity: 5,
            limitPriceSubCents: 240_0000, // below $246.50 ask
            timeInForce: 'gfd',
            marketHours: 'regular_hours',
            skipBrokerReview: true,
            ackWideSpread: false,
            ackCollarOverride: false,
          },
        }),
      );
      expect(passiveRes.order.state).toBe('ACCEPTED_WORKING');
      expect(passiveRes.brokerOrder?.brokerOrderId).toBeTruthy();
      await settle(
        ctx.equityExecutionEngine.cancelEquityOrder(passiveRes.brokerOrder!.brokerOrderId, 'RH-AG-4821'),
      );
      const persisted = ctx.ledger.findOrderById(passiveRes.order.id);
      expect(persisted?.state).toBe('CANCELLED');

      // 3. Reconciling local order gets resolved cleanly by syncBrokerOrdersToLedger
      const recOrder = {
        ...passiveRes.order,
        id: '33333333-3333-4333-8333-333333333333',
        refId: '44444444-4444-4444-8444-444444444444',
        brokerOrderId: null,
        state: 'RECONCILING' as const,
      };
      ctx.ledger.insertOrder(recOrder, { orderType: 'limit', openingExposureCents: 0 });
      ctx.equityExecutionEngine.syncBrokerOrdersToLedger([
        {
          brokerOrderId: 'eq-reconciled-1',
          refId: recOrder.refId,
          accountNumber: 'RH-AG-4821',
          symbol: 'AAPL',
          side: 'buy',
          orderType: 'limit',
          state: 'filled',
          quantity: 5,
          processedQuantity: 5,
          remainingQuantity: 0,
          limitPriceSubCents: 240_0000,
          stopPriceSubCents: null,
          averageFillPriceSubCents: 240_0000,
          notionalCents: null,
          timeInForce: 'gfd',
          marketHours: 'regular_hours',
          isCancelable: false,
          isReplaceable: false,
          rejectReason: null,
          createdAtMs: Date.now(),
          updatedAtMs: Date.now(),
        },
      ]);
      const reconciled = ctx.ledger.findOrderById(recOrder.id);
      expect(reconciled?.state).toBe('FILLED');
      expect(reconciled?.brokerOrderId).toBe('eq-reconciled-1');

      // 4. Flatten AAPL shares completely
      const flatRes = await settle(
        ctx.equityExecutionEngine.flattenEquityPosition({
          accountNumber: 'RH-AG-4821',
          symbol: 'AAPL',
          aggressionTicks: 1,
        }),
      );
      expect(flatRes.order.state).toBe('FILLED');
      expect(ctx.buildSnapshot().equityPositions.find((p) => p.symbol === 'AAPL')).toBeUndefined();
    } finally {
      await ctx.close();
      await sim.stop();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('enforces XOR/dust validation, intent.marketHours extended rules, safe walk availableShares, and daily opening notional cap', () => {
    // 1. Schema XOR & dust quantity rejection
    expect(
      EquityOrderIntentSchema.safeParse({
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        quantity: 1,
        notionalCents: 100_00,
      }).success,
    ).toBe(false);
    expect(
      EquityOrderIntentSchema.safeParse({
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        quantity: 0.0000001,
      }).success,
    ).toBe(false);

    // 2. Explicit intent.marketHours='extended_hours' during RTH still enforces extended rules
    const extRes = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'market',
        quantity: 1.5,
        limitPriceSubCents: 0,
        timeInForce: 'gfd',
        marketHours: 'extended_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE', allowEquityExtendedHours: true },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: { symbol: 'AAPL', lastPriceSubCents: 200_0000, bidSubCents: 199_9900, askSubCents: 200_0100, quoteAsOfMs: RTH_NOW_MS },
      position: null,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(extRes.allowed).toBe(false);
    expect(extRes.checks.some((c) => c.code === GUARD_CHECK_CODES.EXTENDED_HOURS_LIMIT_ONLY)).toBe(true);
    expect(extRes.checks.some((c) => c.code === GUARD_CHECK_CODES.FRACTIONAL_EXTENDED_HOURS_BLOCKED)).toBe(true);

    // 3. Walk/replace sell does NOT double-credit replacingSellQty when workingCloseQty=0
    const walkPos: EquityPosition = {
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      quantity: 100,
      availableQty: 100,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      averageCostPerShareSubCents: 190_0000,
      lastPriceSubCents: 200_0000,
      bidSubCents: 199_9900,
      askSubCents: 200_0100,
      marketValueCents: 20_000_00,
      unrealizedPnlCents: 1_000_00,
      unrealizedPnlPct: 5.26,
      tradable: true,
    };
    const overSellWalk = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 150, // exceeds 100 held even though replacingSellQty=100!
        limitPriceSubCents: 200_0000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: { symbol: 'AAPL', lastPriceSubCents: 200_0000, bidSubCents: 199_9900, askSubCents: 200_0100, quoteAsOfMs: RTH_NOW_MS },
      position: walkPos,
      equityOrders: [],
      lockingLocalOrders: [],
      replacingSellQty: 100,
      replacingBrokerOrderId: 'old-sell-1',
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(overSellWalk.allowed).toBe(false);
    expect(overSellWalk.checks.some((c) => c.code === GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES)).toBe(true);

    // 4. Eastern start-of-day helper returns exact 00:00 ET (05:00 UTC in Dec EST)
    expect(getStartOfEasternDayMs(RTH_NOW_MS)).toBe(Date.UTC(2026, 11, 16, 5, 0, 0));
  });

  it('Round-2 H-5: treats open dollar-notional equity orders with quantity=0 and remainingQuantity=0 as open until processed or terminal', () => {
    const baseNotionalOrder = {
      brokerOrderId: 'eq-notional-1',
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      side: 'buy' as const,
      orderType: 'market' as const,
      quantity: 0,
      processedQuantity: 0,
      remainingQuantity: 0,
      notionalCents: 25_000, // $250.00 dollar-notional order
      limitPriceSubCents: null,
      timeInForce: 'gfd' as const,
      marketHours: 'regular_hours' as const,
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: RTH_NOW_MS,
      updatedAtMs: RTH_NOW_MS,
    };

    expect(isEquityBrokerOrderOpen(baseNotionalOrder)).toBe(true);
    expect(isEquityBrokerOrderOpen({ ...baseNotionalOrder, state: 'queued' })).toBe(true);
    expect(isEquityBrokerOrderOpen({ ...baseNotionalOrder, processedQuantity: 1.25 })).toBe(false);
    expect(isEquityBrokerOrderOpen({ ...baseNotionalOrder, notionalCents: 0 })).toBe(false);
    expect(isEquityBrokerOrderOpen({ ...baseNotionalOrder, state: 'filled' })).toBe(false);
    expect(isEquityBrokerOrderOpen({ ...baseNotionalOrder, state: 'cancelled' })).toBe(false);
  });

  it('merges lockingLocalOrders sell orders into unmatched local close accounting to prevent over-selling', () => {
    const pos: EquityPosition = {
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      quantity: 100,
      availableQty: 100,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      averageCostPerShareSubCents: 190_0000,
      lastPriceSubCents: 200_0000,
      bidSubCents: 199_9900,
      askSubCents: 200_0100,
      marketValueCents: 20_000_00,
      unrealizedPnlCents: 1_000_00,
      unrealizedPnlPct: 5.26,
      tradable: true,
    };
    const res = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 60,
        limitPriceSubCents: 200_0000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: { symbol: 'AAPL', lastPriceSubCents: 200_0000, bidSubCents: 199_9900, askSubCents: 200_0100, quoteAsOfMs: RTH_NOW_MS },
      position: pos,
      equityOrders: [],
      // Local in-flight sell in lockingLocalOrders (not passed via localClosingOrders)
      lockingLocalOrders: [
        {
          id: 'loc-sell-lock-1',
          refId: 'ref-sell-lock-1',
          payloadHash: 'hash',
          brokerOrderId: null,
          parentOrderId: null,
          sagaId: null,
          accountNumber: 'RH-AG-4821',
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
          limitPriceSubCents: 200_0000,
          timeInForce: 'gfd',
          multiplier: 1,
          state: 'SUBMITTING',
          rejectReason: null,
          createdAtMs: RTH_NOW_MS,
          updatedAtMs: RTH_NOW_MS,
        },
      ],
      localClosingOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(res.allowed).toBe(false);
    expect(res.checks.some((c) => c.code === GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES)).toBe(true);
  });

  it('P1-S5: reserves conservative shares for open dollar-notional equity sell orders without double-counting matched local orders', () => {
    const pos: EquityPosition = {
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      quantity: 2,
      availableQty: 2,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      averageCostPerShareSubCents: 1_900_000,
      lastPriceSubCents: 2_000_000, // $200.00
      bidSubCents: 2_000_000,
      askSubCents: 2_000_100,
      marketValueCents: 40_000,
      unrealizedPnlCents: 2_000,
      unrealizedPnlPct: 5.26,
      tradable: true,
    };

    const openNotionalBrokerSell = {
      brokerOrderId: 'eq-notional-sell-1',
      refId: 'ref-notional-sell-1',
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      side: 'sell' as const,
      orderType: 'market' as const,
      quantity: 0,
      processedQuantity: 0,
      remainingQuantity: 0,
      notionalCents: 25_000, // $250 / $200 = 1.25 shares
      limitPriceSubCents: null,
      timeInForce: 'gfd' as const,
      marketHours: 'regular_hours' as const,
      state: 'confirmed',
      isReplaceable: false,
      createdAtMs: RTH_NOW_MS,
      updatedAtMs: RTH_NOW_MS,
    };

    const matchingLocalOrder = {
      id: 'loc-notional-sell-1',
      refId: 'ref-notional-sell-1',
      payloadHash: 'hash',
      brokerOrderId: 'eq-notional-sell-1',
      parentOrderId: null,
      sagaId: null,
      accountNumber: 'RH-AG-4821',
      assetClass: 'equity' as const,
      symbol: 'AAPL',
      optionId: 'eq:AAPL',
      contractLabel: 'AAPL $250',
      action: 'STC' as const,
      orderType: 'market' as const,
      side: 'sell' as const,
      positionEffect: 'close' as const,
      quantity: 1.25,
      filledQuantity: 0,
      limitPriceSubCents: 0,
      notionalCents: 25_000,
      timeInForce: 'gfd' as const,
      multiplier: 1,
      state: 'ACCEPTED_WORKING' as const,
      rejectReason: null,
      createdAtMs: RTH_NOW_MS,
      updatedAtMs: RTH_NOW_MS,
    };

    // 1. Direct helper estimates 1.25 shares at $200 reference price
    expect(
      sumOpenWorkingEquitySellQty([openNotionalBrokerSell], 'AAPL', undefined, 'RH-AG-4821', 2_000_000),
    ).toBe(1.25);

    // 2. When reference price is omitted, sumUnmatchedLocalEquitySellQty preserves local qty (does not suppress it)
    expect(
      sumUnmatchedLocalEquitySellQty([matchingLocalOrder], [openNotionalBrokerSell], 'AAPL', undefined, 'RH-AG-4821'),
    ).toBe(1.25);
    // When reference price IS provided (broker side already counted 1.25), matched local is NOT double-counted
    expect(
      sumUnmatchedLocalEquitySellQty(
        [matchingLocalOrder],
        [openNotionalBrokerSell],
        'AAPL',
        undefined,
        'RH-AG-4821',
        2_000_000,
      ),
    ).toBe(0);

    // 3. Unmatched local SUBMITTING notional sell with quantity=0 estimates locked shares from notionalCents
    expect(
      sumUnmatchedLocalEquitySellQty(
        [{ ...matchingLocalOrder, id: 'loc-sub-notional', brokerOrderId: null, refId: 'ref-sub-notional', quantity: 0, state: 'SUBMITTING' }],
        [],
        'AAPL',
        undefined,
        'RH-AG-4821',
        2_000_000,
      ),
    ).toBe(1.25);

    // 4. reconcileEquityPositionsWorkingClose updates workingCloseQty=1.25, availableQty=0.75
    const reconciledPos = reconcileEquityPositionsWorkingClose([pos], [openNotionalBrokerSell])[0]!;
    expect(reconciledPos.workingCloseQty).toBe(1.25);
    expect(reconciledPos.availableQty).toBe(0.75);

    // 5. evaluateEquityOrderGuards blocks selling 2 shares (only 0.75 available) and allows selling 0.75 shares
    const oversell = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 2,
        limitPriceSubCents: 2_000_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: { symbol: 'AAPL', lastPriceSubCents: 2_000_000, bidSubCents: 2_000_000, askSubCents: 2_000_100, quoteAsOfMs: RTH_NOW_MS },
      position: pos,
      equityOrders: [openNotionalBrokerSell],
      lockingLocalOrders: [],
      localClosingOrders: [matchingLocalOrder],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(oversell.allowed).toBe(false);
    expect(oversell.checks.some((c) => c.code === GUARD_CHECK_CODES.EXCEEDS_AVAILABLE_SHARES)).toBe(true);

    const allowedRemainder = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 0.75,
        limitPriceSubCents: 2_000_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote: { symbol: 'AAPL', lastPriceSubCents: 2_000_000, bidSubCents: 2_000_000, askSubCents: 2_000_100, quoteAsOfMs: RTH_NOW_MS },
      position: pos,
      equityOrders: [openNotionalBrokerSell],
      lockingLocalOrders: [],
      localClosingOrders: [matchingLocalOrder],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(allowedRemainder.allowed).toBe(true);
  });

  it('anchors stop_limit fat-finger collar to stopPriceSubCents while keeping limit orders anchored to NBBO', () => {
    // Spot NBBO: $100.00 x $100.02
    const quote = {
      symbol: 'AAPL',
      lastPriceSubCents: 1_000_000,
      bidSubCents: 1_000_000,
      askSubCents: 1_000_200,
      quoteAsOfMs: RTH_NOW_MS - 200,
    };
    const pos: EquityPosition = {
      accountNumber: 'RH-AG-4821',
      symbol: 'AAPL',
      quantity: 100,
      availableQty: 100,
      workingCloseQty: 0,
      collateralHeldQty: 0,
      pendingOptionsEventsQty: 0,
      averageCostSubCents: 950_000,
      lastPriceSubCents: 1_000_000,
      bidSubCents: 1_000_000,
      askSubCents: 1_000_200,
      dayPnlCents: 0,
      totalPnlCents: 0,
      totalPnlPct: 0,
      marketValueCents: 10_000_00,
      tradable: true,
    };

    // 1. Protective Sell Stop-Limit at -7% below spot: stop $93.00, limit $92.50 (within 5% of $93 stop -> allowed)
    const protectiveSell = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'stop_limit',
        quantity: 10,
        stopPriceSubCents: 930_000,
        limitPriceSubCents: 925_000,
        timeInForce: 'gtc',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote,
      position: pos,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(protectiveSell.allowed).toBe(true);
    expect(protectiveSell.checks.some((c) => c.code === GUARD_CHECK_CODES.COLLAR_BREACH)).toBe(false);

    // 2. Breakout Buy Stop-Limit at +6% above spot: stop $106.00, limit $107.00 (within 5% of $106 stop -> allowed)
    const breakoutBuy = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'stop_limit',
        quantity: 10,
        stopPriceSubCents: 1_060_000,
        limitPriceSubCents: 1_070_000,
        timeInForce: 'gtc',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote,
      position: pos,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(breakoutBuy.allowed).toBe(true);
    expect(breakoutBuy.checks.some((c) => c.code === GUARD_CHECK_CODES.COLLAR_BREACH)).toBe(false);

    // 3. Fat-finger Sell Stop-Limit: stop $93.00, limit $85.00 (< $88.35 = 95% of stop) -> COLLAR_BREACH
    const fatFingerSellStopLimit = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'stop_limit',
        quantity: 10,
        stopPriceSubCents: 930_000,
        limitPriceSubCents: 850_000,
        timeInForce: 'gtc',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote,
      position: pos,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(fatFingerSellStopLimit.allowed).toBe(false);
    expect(
      fatFingerSellStopLimit.checks.some(
        (c) => c.code === GUARD_CHECK_CODES.COLLAR_BREACH && c.requiresAck === 'COLLAR',
      ),
    ).toBe(true);

    // 4. Fat-finger Buy Stop-Limit: stop $106.00, limit $115.00 (> $111.30 = 105% of stop) -> COLLAR_BREACH
    const fatFingerBuyStopLimit = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'buy',
        orderType: 'stop_limit',
        quantity: 10,
        stopPriceSubCents: 1_060_000,
        limitPriceSubCents: 1_150_000,
        timeInForce: 'gtc',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote,
      position: pos,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(fatFingerBuyStopLimit.allowed).toBe(false);
    expect(
      fatFingerBuyStopLimit.checks.some(
        (c) => c.code === GUARD_CHECK_CODES.COLLAR_BREACH && c.requiresAck === 'COLLAR',
      ),
    ).toBe(true);

    // 5. Regular limit sell at $92.50 (-7.5% vs $100 NBBO) remains blocked by NBBO collar
    const plainLimitSell = evaluateEquityOrderGuards({
      intent: {
        accountNumber: 'RH-AG-4821',
        symbol: 'AAPL',
        side: 'sell',
        orderType: 'limit',
        quantity: 10,
        limitPriceSubCents: 925_000,
        timeInForce: 'gfd',
        marketHours: 'regular_hours',
        skipBrokerReview: true,
        ackWideSpread: false,
        ackCollarOverride: false,
      },
      policy: { ...DEFAULT_RISK_POLICY, mode: 'LIVE' },
      transportState: 'READY',
      account: BASE_ACCOUNT,
      portfolio: BASE_PORTFOLIO,
      quote,
      position: pos,
      equityOrders: [],
      lockingLocalOrders: [],
      dailyOpenNotionalUsedCents: 0,
      nowMs: RTH_NOW_MS,
      hasPlaceEquityOrder: true,
    });
    expect(plainLimitSell.allowed).toBe(false);
    expect(plainLimitSell.checks.some((c) => c.code === GUARD_CHECK_CODES.COLLAR_BREACH)).toBe(true);
  });
});
