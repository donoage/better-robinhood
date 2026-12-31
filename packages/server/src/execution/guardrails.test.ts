import { describe, expect, it } from 'vitest';
import {
  ChartBoundsSchema,
  DEFAULT_RISK_POLICY,
  GUARD_CHECK_CODES,
  PENNY_MIN_TICKS,
  STANDARD_MIN_TICKS,
  WORKING_ORDER_STATE_SET,
  computeMidSubCents,
  computeSideFavorableMidSubCents,
  is24HourMarketOpen,
  resolveEffectiveRiskCaps,
  type Account,
  type BrokerOrder,
  type LocalOrderRecord,
  type OptionContractQuote,
  type OptionPosition,
  type PortfolioSummary,
  type RiskPolicy,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import { evaluateOrderGuards, isBrokerOrderOpen, type GuardrailInput } from './guardrails.js';

// Tuesday, 2026-06-16 11:00:00 AM ET (15:00:00 UTC) — regular US options market open
const OPEN_MARKET_NOW_MS = Date.UTC(2026, 5, 16, 15, 0, 0);
// Sunday, 2026-06-14 11:00:00 AM ET — weekend closed
const WEEKEND_NOW_MS = Date.UTC(2026, 5, 14, 15, 0, 0);
// 2026-06-19 — Juneteenth US market holiday
const HOLIDAY_NOW_MS = Date.UTC(2026, 5, 19, 15, 0, 0);

function makeLivePolicy(overrides?: Partial<RiskPolicy>): RiskPolicy {
  return {
    ...DEFAULT_RISK_POLICY,
    mode: 'LIVE',
    ...overrides,
  };
}

function makeAccount(overrides?: Partial<Account>): Account {
  return {
    accountNumber: 'RH-AG-1001',
    type: 'margin',
    brokerageAccountType: 'individual',
    agenticAllowed: true,
    optionLevel: 'level_3',
    state: 'active',
    dayTradeCount: 0,
    ...overrides,
  };
}

function makePortfolio(totalValueDollars: number, optBpDollars = totalValueDollars * 0.6): PortfolioSummary {
  return {
    accountNumber: 'RH-AG-1001',
    totalValueCents: Math.round(totalValueDollars * 100),
    equityValueCents: Math.round(totalValueDollars * 0.5 * 100),
    optionsValueCents: Math.round(totalValueDollars * 0.1 * 100),
    cashCents: Math.round(totalValueDollars * 0.4 * 100),
    buyingPowerCents: Math.round(optBpDollars * 100),
    optionsBuyingPowerCents: Math.round(optBpDollars * 100),
    dayPnlCents: 0,
    dayPnlPct: 0,
    asOfMs: OPEN_MARKET_NOW_MS,
  };
}

function makeQuote(overrides?: Partial<OptionContractQuote>): OptionContractQuote {
  return {
    optionId: 'opt-spy-550c',
    chainId: 'chain-spy',
    symbol: 'SPY',
    expirationDate: '2026-06-26',
    strikeSubCents: 5_500_000, // $550.00
    optionType: 'call',
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 24_800, // $2.48
    askSubCents: 25_200, // $2.52 -> mid $2.50, spread ~160 bps
    markSubCents: 25_000,
    lastTradeSubCents: 25_000,
    priorCloseSubCents: 24_000,
    bidSize: 50,
    askSize: 40,
    delta: 0.45,
    gamma: 0.03,
    theta: -0.08,
    vega: 0.12,
    impliedVolatility: 0.18,
    openInterest: 5000,
    volume: 1200,
    quoteAsOfMs: OPEN_MARKET_NOW_MS - 1_000,
    ...overrides,
  };
}

function makeIntent(overrides?: Partial<SingleLegOrderIntent>): SingleLegOrderIntent {
  return {
    accountNumber: 'RH-AG-1001',
    optionId: 'opt-spy-550c',
    symbol: 'SPY',
    strikeSubCents: 5_500_000,
    expirationDate: '2026-06-26',
    optionType: 'call',
    action: 'BTO',
    quantity: 2,
    limitPriceSubCents: 25_000, // $2.50 -> $500 total notional
    timeInForce: 'gfd',
    marketHours: 'regular_hours',
    skipBrokerReview: false,
    ack0dte: false,
    ackWideSpread: false,
    ackCollarOverride: false,
    ...overrides,
  };
}

function makePosition(overrides?: Partial<OptionPosition>): OptionPosition {
  return {
    optionId: 'opt-spy-550c',
    chainId: 'chain-spy',
    accountNumber: 'RH-AG-1001',
    symbol: 'SPY',
    strikeSubCents: 5_500_000,
    expirationDate: '2026-06-26',
    optionType: 'call',
    positionType: 'long',
    quantity: 5,
    availableQty: 5,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    averageCostPerShareSubCents: 24_000,
    multiplier: 100,
    minTicks: PENNY_MIN_TICKS,
    bidSubCents: 24_800,
    askSubCents: 25_200,
    markSubCents: 25_000,
    lastTradeSubCents: 25_000,
    priorCloseSubCents: 24_000,
    unrealizedPnlCents: 5_000,
    unrealizedPnlPct: 4.17,
    marketValueCents: 125_000,
    quoteAsOfMs: OPEN_MARKET_NOW_MS - 1_000,
    dte: 10,
    tradable: true,
    ...overrides,
  };
}

function makeBaseInput(overrides?: Partial<GuardrailInput>): GuardrailInput {
  return {
    intent: makeIntent(),
    policy: makeLivePolicy(),
    transportState: 'READY',
    account: makeAccount(),
    portfolio: makePortfolio(100_000, 60_000),
    quote: makeQuote(),
    position: null,
    brokerOrders: [],
    lockingLocalOrders: [],
    dailyOpenNotionalUsedCents: 0,
    nowMs: OPEN_MARKET_NOW_MS,
    ...overrides,
  };
}

describe('evaluateOrderGuards', () => {
  describe('mode, transport, account, and hard contract lock gates', () => {
    it('allows a clean LIVE BTO order within all limits', () => {
      const res = evaluateOrderGuards(makeBaseInput());
      expect(res.allowed).toBe(true);
      expect(res.estimatedNotionalCents).toBe(50_000); // 2 * $2.50 * 100 = $500
      expect(res.checks.filter((c) => c.severity === 'BLOCK')).toHaveLength(0);
    });

    it('blocks when policy mode is READ_ONLY', () => {
      const res = evaluateOrderGuards(makeBaseInput({ policy: makeLivePolicy({ mode: 'READ_ONLY' }) }));
      expect(res.allowed).toBe(false);
      expect(res.checks.some((c) => c.code === 'READ_ONLY_MODE')).toBe(true);
    });

    it('blocks when transport is SCHEMA_MISMATCH or DISCONNECTED', () => {
      const schemaRes = evaluateOrderGuards(makeBaseInput({ transportState: 'SCHEMA_MISMATCH' }));
      expect(schemaRes.allowed).toBe(false);
      expect(schemaRes.checks.some((c) => c.code === 'SCHEMA_MISMATCH')).toBe(true);

      const discRes = evaluateOrderGuards(makeBaseInput({ transportState: 'DISCONNECTED' }));
      expect(discRes.allowed).toBe(false);
      expect(discRes.checks.some((c) => c.code === 'TRANSPORT_NOT_READY')).toBe(true);
    });

    it('blocks when account has agenticAllowed = false', () => {
      const res = evaluateOrderGuards(makeBaseInput({ account: makeAccount({ agenticAllowed: false }) }));
      expect(res.allowed).toBe(false);
      expect(res.checks.some((c) => c.code === 'AGENTIC_TRADING_DISABLED')).toBe(true);
    });

    it('blocks when SQLite has a locking non-terminal local order on the same optionId', () => {
      const lockingOrder: LocalOrderRecord = {
        id: 'local-1',
        refId: '00000000-0000-4000-8000-000000000001',
        payloadHash: 'abc',
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'RH-AG-1001',
        optionId: 'opt-spy-550c',
        contractLabel: 'SPY 2026-06-26 $550C',
        action: 'BTO',
        side: 'buy',
        positionEffect: 'open',
        quantity: 1,
        filledQuantity: 0,
        limitPriceSubCents: 25_000,
        multiplier: 100,
        state: 'RECONCILING',
        rejectReason: null,
        createdAtMs: OPEN_MARKET_NOW_MS - 5_000,
        updatedAtMs: OPEN_MARKET_NOW_MS - 5_000,
      };
      const res = evaluateOrderGuards(makeBaseInput({ lockingLocalOrders: [lockingOrder] }));
      expect(res.allowed).toBe(false);
      expect(res.checks.some((c) => c.code === 'CONTRACT_LOCKED')).toBe(true);
    });
  });

  describe('account-size-proportional exposure caps (opening only; closing exempt)', () => {
    it('scales opening order cap dynamically for $10k vs $100k vs $1M accounts', () => {
      // $10k account (25% = $2,500 cap, OptBP 50% of $6k = $3,000 -> effective cap $2,500)
      const smallBlocked = evaluateOrderGuards(
        makeBaseInput({
          portfolio: makePortfolio(10_000, 6_000),
          intent: makeIntent({ quantity: 12, limitPriceSubCents: 25_000 }), // $3,000 > $2,500
        }),
      );
      expect(smallBlocked.allowed).toBe(false);
      expect(smallBlocked.effectiveMaxOrderNotionalCents).toBe(250_000);
      expect(smallBlocked.checks.some((c) => c.code === 'MAX_ORDER_NOTIONAL_EXCEEDED')).toBe(true);

      // Same $3,000 order passes easily on $100k account (cap $25,000)
      const medAllowed = evaluateOrderGuards(
        makeBaseInput({
          portfolio: makePortfolio(100_000, 60_000),
          intent: makeIntent({ quantity: 12, limitPriceSubCents: 25_000 }),
        }),
      );
      expect(medAllowed.allowed).toBe(true);
      expect(medAllowed.effectiveMaxOrderNotionalCents).toBe(2_500_000);

      // $1M account gets $250,000 per-order cap (25% of $1M, vs 50% of $600k OptBP = $300k)
      const largeAllowed = evaluateOrderGuards(
        makeBaseInput({
          portfolio: makePortfolio(1_000_000, 600_000),
          intent: makeIntent({ quantity: 800, limitPriceSubCents: 25_000 }), // $200,000 <= $250,000
        }),
      );
      expect(largeAllowed.allowed).toBe(true);
      expect(largeAllowed.effectiveMaxOrderNotionalCents).toBe(25_000_000);
    });

    it('ALWAYS exempts STC and BTC closing orders from notional, contract, and daily caps', () => {
      // Tiny $10k account + tiny FIXED cap of $500 and maxContractsPerOrder = 1 + daily cap maxed out
      const tinyPolicy = makeLivePolicy({
        capSizingMode: 'FIXED',
        maxNotionalPerOrderCents: 50_000, // $500
        maxContractsPerOrder: 1,
        maxDailyGrossNotionalCents: 50_000,
      });

      // Closing 20 long contracts ($5,000 notional >> $500 cap & 20 >> 1 max contracts) MUST be allowed!
      const stcRes = evaluateOrderGuards(
        makeBaseInput({
          policy: tinyPolicy,
          portfolio: makePortfolio(10_000, 1_000),
          position: makePosition({ positionType: 'long', quantity: 20, availableQty: 20 }),
          intent: makeIntent({ action: 'STC', quantity: 20, limitPriceSubCents: 25_000 }),
          dailyOpenNotionalUsedCents: 100_000,
        }),
      );
      expect(stcRes.allowed).toBe(true);
      expect(stcRes.checks.some((c) => c.code === 'CLOSING_EXEMPT_FROM_CAPS')).toBe(true);

      // Closing 20 short contracts via BTC MUST also be allowed!
      const btcRes = evaluateOrderGuards(
        makeBaseInput({
          policy: tinyPolicy,
          portfolio: makePortfolio(10_000, 1_000),
          position: makePosition({ positionType: 'short', quantity: 20, availableQty: 20 }),
          intent: makeIntent({ action: 'BTC', quantity: 20, limitPriceSubCents: 25_000 }),
          dailyOpenNotionalUsedCents: 100_000,
        }),
      );
      expect(btcRes.allowed).toBe(true);
      expect(btcRes.checks.some((c) => c.code === 'CLOSING_EXEMPT_FROM_CAPS')).toBe(true);
    });

    it('does NOT block opening orders on cumulative daily opening exposure', () => {
      const res = evaluateOrderGuards(
        makeBaseInput({
          portfolio: makePortfolio(10_000, 10_000),
          intent: makeIntent({ action: 'BTO', quantity: 1 }),
          dailyOpenNotionalUsedCents: 5_000_000, // $50,000 cumulative today
        }),
      );
      expect(res.allowed).toBe(true);
      expect(res.checks.some((c) => c.code === 'MAX_DAILY_OPEN_NOTIONAL_EXCEEDED')).toBe(false);
    });
  });

  describe('4-way BTO/STC/STO/BTC flip prevention and short option rules', () => {
    it('blocks STC when requested qty exceeds available long qty after working close orders and collateral', () => {
      const openSellOrder: BrokerOrder = {
        brokerOrderId: 'brk-1',
        accountNumber: 'RH-AG-1001',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 26_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: OPEN_MARKET_NOW_MS - 30_000,
        updatedAtMs: OPEN_MARKET_NOW_MS - 30_000,
      };

      // Hold 5 long, 1 collateral held, 2 open broker sell-to-close -> only 2 available!
      const pos = makePosition({
        positionType: 'long',
        quantity: 5,
        availableQty: 4, // even if broker position snapshot hasn't deducted openSellOrder yet
        workingCloseQty: 0,
        collateralHeldQty: 1,
      });

      const blocked = evaluateOrderGuards(
        makeBaseInput({
          position: pos,
          brokerOrders: [openSellOrder],
          intent: makeIntent({ action: 'STC', quantity: 3 }),
        }),
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.checks.some((c) => c.code === 'EXCEEDS_AVAILABLE_LONG_QTY')).toBe(true);

      const allowed = evaluateOrderGuards(
        makeBaseInput({
          position: pos,
          brokerOrders: [openSellOrder],
          intent: makeIntent({ action: 'STC', quantity: 2 }),
        }),
      );
      expect(allowed.allowed).toBe(true);
    });

    it('blocks BTC when no short position is held or qty exceeds available short qty', () => {
      // Holding LONG -> BTC must be blocked to prevent accidental long flip
      const wrongSide = evaluateOrderGuards(
        makeBaseInput({
          position: makePosition({ positionType: 'long', quantity: 5, availableQty: 5 }),
          intent: makeIntent({ action: 'BTC', quantity: 1 }),
        }),
      );
      expect(wrongSide.allowed).toBe(false);
      expect(wrongSide.checks.some((c) => c.code === 'NO_SHORT_POSITION_TO_CLOSE')).toBe(true);

      // Holding SHORT 3, with 1 working buy-to-close -> only 2 available
      const openBuyClose: BrokerOrder = {
        brokerOrderId: 'brk-2',
        accountNumber: 'RH-AG-1001',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-spy-550c', side: 'buy', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 1,
        processedQuantity: 0,
        remainingQuantity: 1,
        limitPriceSubCents: 24_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: OPEN_MARKET_NOW_MS - 10_000,
        updatedAtMs: OPEN_MARKET_NOW_MS - 10_000,
      };

      const exceeds = evaluateOrderGuards(
        makeBaseInput({
          position: makePosition({ positionType: 'short', quantity: 3, availableQty: 3 }),
          brokerOrders: [openBuyClose],
          intent: makeIntent({ action: 'BTC', quantity: 3 }),
        }),
      );
      expect(exceeds.allowed).toBe(false);
      expect(exceeds.checks.some((c) => c.code === 'EXCEEDS_AVAILABLE_SHORT_QTY')).toBe(true);
    });

    it('enforces allowShortOptions and computes estimated collateral on STO', () => {
      const putQuote = makeQuote({
        optionId: 'opt-f-10p',
        symbol: 'F',
        optionType: 'put',
        strikeSubCents: 100_000, // $10.00 strike -> $1,000 CSP collateral minus credit
        bidSubCents: 4_800,
        askSubCents: 5_000,
        markSubCents: 4_900,
      });
      const stoIntent = makeIntent({
        optionId: 'opt-f-10p',
        symbol: 'F',
        optionType: 'put',
        strikeSubCents: 100_000,
        action: 'STO',
        quantity: 2,
        limitPriceSubCents: 4_900, // $0.49 credit -> $98 credit, $1,902 collateral
      });

      const disabled = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({ allowShortOptions: false }),
          quote: putQuote,
          intent: stoIntent,
        }),
      );
      expect(disabled.allowed).toBe(false);
      expect(disabled.checks.some((c) => c.code === 'SHORT_OPTIONS_DISABLED')).toBe(true);

      const allowed = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({ allowShortOptions: true }),
          quote: putQuote,
          intent: stoIntent,
        }),
      );
      expect(allowed.allowed).toBe(true);
      expect(allowed.estimatedNotionalCents).toBe(9_800); // $98 credit
      expect(allowed.estimatedCollateralCents).toBe(190_200); // $2,000 - $98 = $1,902
    });
  });

  describe('3-field min_ticks and contract multiplier notional', () => {
    it('enforces below_tick ($0.05) below $3.00 and above_tick ($0.10) at/above $3.00', () => {
      const stdQuote = makeQuote({
        minTicks: STANDARD_MIN_TICKS, // $0.05 < $3.00, $0.10 >= $3.00
        bidSubCents: 28_500, // $2.85
        askSubCents: 29_500, // $2.95
        markSubCents: 29_000,
      });

      // $2.92 violates $0.05 tick below $3.00
      const badBelow = evaluateOrderGuards(
        makeBaseInput({ quote: stdQuote, intent: makeIntent({ limitPriceSubCents: 29_200 }) }),
      );
      expect(badBelow.allowed).toBe(false);
      expect(badBelow.checks.some((c) => c.code === 'INVALID_TICK_INCREMENT')).toBe(true);

      // $2.95 is valid below $3.00
      const goodBelow = evaluateOrderGuards(
        makeBaseInput({ quote: stdQuote, intent: makeIntent({ limitPriceSubCents: 29_500 }) }),
      );
      expect(goodBelow.allowed).toBe(true);

      // $3.05 violates $0.10 tick at/above $3.00
      const aboveQuote = makeQuote({
        minTicks: STANDARD_MIN_TICKS,
        bidSubCents: 31_000,
        askSubCents: 32_000,
        markSubCents: 31_500,
      });
      const badAbove = evaluateOrderGuards(
        makeBaseInput({ quote: aboveQuote, intent: makeIntent({ limitPriceSubCents: 31_500 }) }),
      );
      expect(badAbove.allowed).toBe(false);
      expect(badAbove.checks.some((c) => c.code === 'INVALID_TICK_INCREMENT')).toBe(true);

      // $3.20 is valid at/above $3.00
      const goodAbove = evaluateOrderGuards(
        makeBaseInput({ quote: aboveQuote, intent: makeIntent({ limitPriceSubCents: 32_000 }) }),
      );
      expect(goodAbove.allowed).toBe(true);
    });

    it('computes notional using the contract trade_value_multiplier (e.g., mini option multiplier=10)', () => {
      const miniQuote = makeQuote({ multiplier: 10 });
      const res = evaluateOrderGuards(
        makeBaseInput({ quote: miniQuote, intent: makeIntent({ quantity: 2, limitPriceSubCents: 25_000 }) }),
      );
      expect(res.allowed).toBe(true);
      expect(res.estimatedNotionalCents).toBe(5_000); // 2 * $2.50 * 10 = $50.00
    });
  });

  describe('tiered fat-finger limit collar', () => {
    it('applies max(25%, 2*minTick) below $1.00 and respects ackCollarOverride / panicFloor / panicCeiling', () => {
      // Mid = $0.40 (4,000 subCents), penny tick = $0.01 -> band = max($0.10, $0.02) = $0.10
      const subDollarQuote = makeQuote({
        bidSubCents: 3_900,
        askSubCents: 4_100,
        markSubCents: 4_000,
      });

      // $0.55 is +$0.15 > $0.10 collar -> blocked
      const blocked = evaluateOrderGuards(
        makeBaseInput({
          quote: subDollarQuote,
          intent: makeIntent({ action: 'BTO', limitPriceSubCents: 5_500 }),
        }),
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.checks.some((c) => c.code === 'COLLAR_BREACH' && c.requiresAck === 'COLLAR')).toBe(true);

      // Same order allowed with explicit ackCollarOverride
      const overridden = evaluateOrderGuards(
        makeBaseInput({
          quote: subDollarQuote,
          intent: makeIntent({ action: 'BTO', limitPriceSubCents: 5_500, ackCollarOverride: true }),
        }),
      );
      expect(overridden.allowed).toBe(true);

      // Aggressive STC panic exit at $0.25 allowed when covered by tick-valid panicFloorSubCents ($0.20)
      const panicSell = evaluateOrderGuards(
        makeBaseInput({
          quote: subDollarQuote,
          position: makePosition({ positionType: 'long', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'STC',
            quantity: 2,
            limitPriceSubCents: 2_500,
            panicFloorSubCents: 2_000,
          }),
        }),
      );
      expect(panicSell.allowed).toBe(true);

      // Aggressive BTC panic exit at $0.60 allowed when covered by tick-valid panicCeilingSubCents ($0.65)
      const panicBuy = evaluateOrderGuards(
        makeBaseInput({
          quote: subDollarQuote,
          position: makePosition({ positionType: 'short', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'BTC',
            quantity: 2,
            limitPriceSubCents: 6_000,
            panicCeilingSubCents: 6_500,
          }),
        }),
      );
      expect(panicBuy.allowed).toBe(true);
    });

    it('applies max(15%, $0.15) at/above $1.00', () => {
      // Mid = $2.50 -> 15% = $0.375 -> collar band = $0.375 ($2.125..$2.875)
      const blocked = evaluateOrderGuards(
        makeBaseInput({ intent: makeIntent({ limitPriceSubCents: 30_000 }) }), // $3.00 > $2.875
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(true);

      const allowed = evaluateOrderGuards(
        makeBaseInput({ intent: makeIntent({ limitPriceSubCents: 28_500 }) }), // $2.85 <= $2.875
      );
      expect(allowed.allowed).toBe(true);
    });

    it('is one-sided on adverse pricing: allows favorable resting option limits while blocking adverse limits unless ackCollarOverride is true', () => {
      // Mark/Mid = $2.00 (20,000) -> 15% collar band = $0.30 (3,000)
      // Adverse BUY > $2.30, Adverse SELL < $1.70
      const quote = makeQuote({
        bidSubCents: 19_500,
        askSubCents: 20_500,
        markSubCents: 20_000,
      });

      // Favorable resting STC at $2.50 (above $2.00 mark) -> allowed without override
      const favStc = evaluateOrderGuards(
        makeBaseInput({
          quote,
          position: makePosition({ positionType: 'long', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'STC',
            quantity: 2,
            limitPriceSubCents: 25_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(favStc.allowed).toBe(true);
      expect(favStc.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(false);

      // Favorable resting STO at $2.50 (above $2.00 mark) -> allowed without override
      const favSto = evaluateOrderGuards(
        makeBaseInput({
          quote,
          policy: makeLivePolicy({ allowShortOptions: true }),
          intent: makeIntent({
            action: 'STO',
            quantity: 1,
            limitPriceSubCents: 25_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(favSto.allowed).toBe(true);
      expect(favSto.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(false);

      // Favorable resting BTO at $1.50 (below $2.00 mark) -> allowed without override
      const favBto = evaluateOrderGuards(
        makeBaseInput({
          quote,
          intent: makeIntent({
            action: 'BTO',
            quantity: 1,
            limitPriceSubCents: 15_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(favBto.allowed).toBe(true);
      expect(favBto.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(false);

      // Favorable resting BTC at $1.50 (below $2.00 mark) -> allowed without override
      const favBtc = evaluateOrderGuards(
        makeBaseInput({
          quote,
          position: makePosition({ positionType: 'short', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'BTC',
            quantity: 2,
            limitPriceSubCents: 15_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(favBtc.allowed).toBe(true);
      expect(favBtc.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(false);

      // Adverse STC at $1.50 (< $1.70) -> blocked with COLLAR_BREACH unless ackCollarOverride: true
      const adverseStcBlocked = evaluateOrderGuards(
        makeBaseInput({
          quote,
          position: makePosition({ positionType: 'long', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'STC',
            quantity: 2,
            limitPriceSubCents: 15_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(adverseStcBlocked.allowed).toBe(false);
      expect(
        adverseStcBlocked.checks.some(
          (c) => c.code === 'COLLAR_BREACH' && c.requiresAck === 'COLLAR',
        ),
      ).toBe(true);

      const adverseStcOverridden = evaluateOrderGuards(
        makeBaseInput({
          quote,
          position: makePosition({ positionType: 'long', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'STC',
            quantity: 2,
            limitPriceSubCents: 15_000,
            ackCollarOverride: true,
          }),
        }),
      );
      expect(adverseStcOverridden.allowed).toBe(true);
      expect(adverseStcOverridden.checks.some((c) => c.code === 'COLLAR_OVERRIDE_ACCEPTED')).toBe(
        true,
      );

      // Adverse BTO at $2.50 (> $2.30) -> blocked with COLLAR_BREACH unless ackCollarOverride: true
      const adverseBtoBlocked = evaluateOrderGuards(
        makeBaseInput({
          quote,
          intent: makeIntent({
            action: 'BTO',
            quantity: 1,
            limitPriceSubCents: 25_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(adverseBtoBlocked.allowed).toBe(false);
      expect(
        adverseBtoBlocked.checks.some(
          (c) => c.code === 'COLLAR_BREACH' && c.requiresAck === 'COLLAR',
        ),
      ).toBe(true);

      const adverseBtoOverridden = evaluateOrderGuards(
        makeBaseInput({
          quote,
          intent: makeIntent({
            action: 'BTO',
            quantity: 1,
            limitPriceSubCents: 25_000,
            ackCollarOverride: true,
          }),
        }),
      );
      expect(adverseBtoOverridden.allowed).toBe(true);
    });
  });

  describe('decoupled quote freshness, liquidity warnings, market hours, and 0DTE ack', () => {
    it('warns on stale quotes (5-15s) and hard-blocks on frozen quotes (>15s)', () => {
      const stale = evaluateOrderGuards(
        makeBaseInput({ quote: makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 8_000 }) }),
      );
      expect(stale.allowed).toBe(true);
      expect(stale.checks.some((c) => c.code === 'QUOTE_STALE' && c.severity === 'WARN')).toBe(true);

      const frozen = evaluateOrderGuards(
        makeBaseInput({ quote: makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 20_000 }) }),
      );
      expect(frozen.allowed).toBe(false);
      expect(frozen.checks.some((c) => c.code === 'QUOTE_FROZEN' && c.severity === 'BLOCK')).toBe(true);
    });

    it('keeps zero-bid & wide-spread liquidity warnings decoupled from quote staleness', () => {
      const illiquidFreshQuote = makeQuote({
        bidSubCents: 0,
        askSubCents: 1_000,
        markSubCents: 500,
        quoteAsOfMs: OPEN_MARKET_NOW_MS - 500, // 0.5s fresh!
      });

      const warned = evaluateOrderGuards(
        makeBaseInput({
          quote: illiquidFreshQuote,
          intent: makeIntent({ limitPriceSubCents: 500, ackWideSpread: false }),
        }),
      );
      expect(warned.allowed).toBe(true);
      expect(warned.checks.some((c) => c.code === 'QUOTE_STALE' || c.code === 'QUOTE_FROZEN')).toBe(false);
      expect(warned.checks.some((c) => c.code === 'ZERO_BID_ILLIQUID' && c.severity === 'WARN')).toBe(true);
      expect(
        warned.checks.some(
          (c) =>
            c.code === GUARD_CHECK_CODES.WIDE_SPREAD_ACKNOWLEDGED &&
            c.severity === 'WARN' &&
            c.allowed,
        ),
      ).toBe(true);
      expect(warned.checks.some((c) => c.code === GUARD_CHECK_CODES.WIDE_SPREAD_ACK_REQUIRED)).toBe(
        false,
      );
    });

    it('blocks when market is closed (weekend or holiday) and warns non-blockingly on 0DTE', () => {
      const weekend = evaluateOrderGuards(
        makeBaseInput({
          nowMs: WEEKEND_NOW_MS,
          quote: makeQuote({ quoteAsOfMs: WEEKEND_NOW_MS - 500 }),
        }),
      );
      expect(weekend.allowed).toBe(false);
      expect(weekend.checks.some((c) => c.code === 'MARKET_CLOSED')).toBe(true);

      const holiday = evaluateOrderGuards(
        makeBaseInput({
          nowMs: HOLIDAY_NOW_MS,
          quote: makeQuote({ quoteAsOfMs: HOLIDAY_NOW_MS - 500 }),
        }),
      );
      expect(holiday.allowed).toBe(false);
      expect(holiday.checks.some((c) => c.code === 'MARKET_CLOSED')).toBe(true);

      // 0DTE contract on 2026-06-16 emits a non-blocking warning even without ack0dte and with persisted require0dteAck=true
      const zeroDteWarnOnly = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({ require0dteAck: true }),
          quote: makeQuote({ expirationDate: '2026-06-16' }),
          intent: makeIntent({ expirationDate: '2026-06-16', ack0dte: false }),
        }),
      );
      expect(zeroDteWarnOnly.allowed).toBe(true);
      expect(
        zeroDteWarnOnly.checks.some(
          (c) => c.code === 'ZERO_DTE_ACKNOWLEDGED' && c.severity === 'WARN' && c.allowed,
        ),
      ).toBe(true);
      expect(zeroDteWarnOnly.checks.some((c) => c.code === 'ZERO_DTE_ACK_REQUIRED')).toBe(false);

      const zeroDteAllowed = evaluateOrderGuards(
        makeBaseInput({
          quote: makeQuote({ expirationDate: '2026-06-16' }),
          intent: makeIntent({ expirationDate: '2026-06-16', ack0dte: true }),
        }),
      );
      expect(zeroDteAllowed.allowed).toBe(true);
    });
  });

  describe('hardening regressions (C2, C3, C5, H8)', () => {
    it('C2: credits replacingCloseQty and excludes replacingBrokerOrderId when walking a fully encumbered closing order', () => {
      const workingCloseOrder: BrokerOrder = {
        brokerOrderId: 'brk-close-all',
        accountNumber: 'RH-AG-1001',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 5,
        processedQuantity: 0,
        remainingQuantity: 5,
        limitPriceSubCents: 26_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: OPEN_MARKET_NOW_MS - 10_000,
        updatedAtMs: OPEN_MARKET_NOW_MS - 10_000,
      };
      const encumberedPos = makePosition({
        positionType: 'long',
        quantity: 5,
        availableQty: 0,
        workingCloseQty: 5,
      });

      // Without replacement credit, submitting another STC 5x is blocked
      const blocked = evaluateOrderGuards(
        makeBaseInput({
          position: encumberedPos,
          brokerOrders: [workingCloseOrder],
          intent: makeIntent({ action: 'STC', quantity: 5 }),
        }),
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.checks.some((c) => c.code === 'EXCEEDS_AVAILABLE_LONG_QTY')).toBe(true);

      // Walking brk-close-all with replacingCloseQty=5 & replacingBrokerOrderId succeeds
      const walkAllowed = evaluateOrderGuards(
        makeBaseInput({
          position: encumberedPos,
          brokerOrders: [workingCloseOrder],
          replacingCloseQty: 5,
          replacingBrokerOrderId: 'brk-close-all',
          intent: makeIntent({ action: 'STC', quantity: 5 }),
        }),
      );
      expect(walkAllowed.allowed).toBe(true);
    });

    it('C3: blocks rapid double-close via non-terminal localClosingOrders before async refresh', () => {
      const stalePos = makePosition({ positionType: 'long', quantity: 5, availableQty: 5, workingCloseQty: 0 });
      const inFlightLocalClose: LocalOrderRecord = {
        id: 'local-close-1',
        refId: '00000000-0000-4000-8000-000000000099',
        payloadHash: 'hash',
        brokerOrderId: 'brk-unseen-yet',
        parentOrderId: null,
        sagaId: null,
        accountNumber: 'RH-AG-1001',
        optionId: 'opt-spy-550c',
        contractLabel: 'SPY 2026-06-26 $550C',
        action: 'STC',
        side: 'sell',
        positionEffect: 'close',
        quantity: 4,
        filledQuantity: 0,
        limitPriceSubCents: 25_000,
        multiplier: 100,
        state: 'ACCEPTED_WORKING',
        rejectReason: null,
        createdAtMs: OPEN_MARKET_NOW_MS - 100,
        updatedAtMs: OPEN_MARKET_NOW_MS - 100,
      };
      const blocked = evaluateOrderGuards(
        makeBaseInput({
          position: stalePos,
          brokerOrders: [],
          localClosingOrders: [inFlightLocalClose],
          intent: makeIntent({ action: 'STC', quantity: 2 }),
        }),
      );
      expect(blocked.allowed).toBe(false);
      expect(blocked.checks.some((c) => c.code === 'EXCEEDS_AVAILABLE_LONG_QTY')).toBe(true);
    });

    it('C5: smart_chase ignores caller limitPriceSubCents and enforces opening caps against live NBBO ask/bid touch', () => {
      // $10k account -> 25% cap = $2,500; ask = $3.00 -> 10x BTO costs $3,000 (> $2,500 cap!)
      const res = evaluateOrderGuards(
        makeBaseInput({
          portfolio: makePortfolio(10_000, 6_000),
          quote: makeQuote({ bidSubCents: 28_000, askSubCents: 30_000, markSubCents: 29_000 }),
          intent: makeIntent({
            action: 'BTO',
            orderType: 'smart_chase',
            quantity: 10,
            limitPriceSubCents: 100, // spoofed $0.01 must be ignored!
            ackWideSpread: true,
          }),
        }),
      );
      expect(res.allowed).toBe(false);
      expect(res.estimatedNotionalCents).toBe(300_000); // 10 * $3.00 * 100 = $3,000
      expect(res.checks.some((c) => c.code === 'MAX_ORDER_NOTIONAL_EXCEEDED')).toBe(true);
    });

    it('H8: blocks market buy orders when quote ask is $0.00 (MARKET_BUY_ZERO_ASK)', () => {
      const res = evaluateOrderGuards(
        makeBaseInput({
          quote: makeQuote({ bidSubCents: 0, askSubCents: 0, markSubCents: 0 }),
          intent: makeIntent({
            action: 'BTO',
            orderType: 'market',
            quantity: 1,
            limitPriceSubCents: 0,
            ackWideSpread: true,
          }),
        }),
      );
      expect(res.allowed).toBe(false);
      expect(res.checks.some((c) => c.code === 'MARKET_BUY_ZERO_ASK')).toBe(true);
    });

    it('blocks smart_chase orders when live NBBO touch is $0.00 (SMART_CHASE_NO_VALID_QUOTE)', () => {
      const res = evaluateOrderGuards(
        makeBaseInput({
          quote: makeQuote({ bidSubCents: 0, askSubCents: 0, markSubCents: 0 }),
          intent: makeIntent({
            action: 'BTO',
            orderType: 'smart_chase',
            quantity: 100,
            limitPriceSubCents: 5_000_000, // arbitrary caller price must never slip through
            ackWideSpread: true,
          }),
        }),
      );
      expect(res.allowed).toBe(false);
      expect(res.checks.some((c) => c.code === 'SMART_CHASE_NO_VALID_QUOTE')).toBe(true);
    });
  });

  describe('Pass-1 audit fixes & best-price primitives', () => {
    it('unifies WORKING_ORDER_STATE_SET with awaiting_broker_approval & pending_cancelled', () => {
      expect(WORKING_ORDER_STATE_SET.has('awaiting_broker_approval')).toBe(true);
      expect(WORKING_ORDER_STATE_SET.has('pending_cancelled')).toBe(true);
      expect(WORKING_ORDER_STATE_SET.has('pending_canceled')).toBe(true);
      expect(WORKING_ORDER_STATE_SET.has('cancelling')).toBe(true);
      expect(WORKING_ORDER_STATE_SET.has('canceling')).toBe(true);
      const baseOrder: BrokerOrder = {
        brokerOrderId: 'brk-approval',
        accountNumber: 'RH-AG-1001',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 2,
        processedQuantity: 0,
        remainingQuantity: 2,
        limitPriceSubCents: 25_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'awaiting_broker_approval',
        isReplaceable: false,
        createdAtMs: OPEN_MARKET_NOW_MS,
        updatedAtMs: OPEN_MARKET_NOW_MS,
      };
      expect(isBrokerOrderOpen({ ...baseOrder, state: 'pending_canceled' })).toBe(true);
      expect(isBrokerOrderOpen({ ...baseOrder, state: ' cancelling ' })).toBe(true);
      expect(isBrokerOrderOpen(baseOrder)).toBe(true);
      expect(isBrokerOrderOpen({ ...baseOrder, state: 'pending_cancelled' })).toBe(true);
      expect(isBrokerOrderOpen({ ...baseOrder, state: 'filled', remainingQuantity: 0 })).toBe(false);
    });

    it('fails closed with PORTFOLIO_UNAVAILABLE on opening BTO/STO when portfolio is null, while allowing STC/BTC exits', () => {
      const bto = evaluateOrderGuards(makeBaseInput({ portfolio: null, intent: makeIntent({ action: 'BTO' }) }));
      expect(bto.allowed).toBe(false);
      expect(bto.checks.some((c) => c.code === 'PORTFOLIO_UNAVAILABLE' && c.severity === 'BLOCK')).toBe(true);

      const sto = evaluateOrderGuards(makeBaseInput({ portfolio: null, intent: makeIntent({ action: 'STO' }) }));
      expect(sto.allowed).toBe(false);
      expect(sto.checks.some((c) => c.code === 'PORTFOLIO_UNAVAILABLE' && c.severity === 'BLOCK')).toBe(true);

      const stc = evaluateOrderGuards(
        makeBaseInput({
          portfolio: null,
          position: makePosition({ positionType: 'long', quantity: 5, availableQty: 5 }),
          intent: makeIntent({ action: 'STC', quantity: 2 }),
        }),
      );
      expect(stc.allowed).toBe(true);
    });

    it('resolveEffectiveRiskCaps honors $0 options BP without falling back to NetLiq and honors explicit sub-$100 user caps', () => {
      const zeroBp = resolveEffectiveRiskCaps(DEFAULT_RISK_POLICY, {
        totalValueCents: 10_000_000, // $100k NetLiq
        optionsBuyingPowerCents: 0,  // legitimate $0 BP
      });
      // Must NOT fall back to 25% of $100k ($25k = 2_500_000 cents)!
      expect(zeroBp.maxOrderNotionalCents).toBe(10_000);

      // Explicit user cap below $100 ($50 = 5_000 cents) must be honored, NOT raised to $100
      const subHundred = resolveEffectiveRiskCaps(
        { ...DEFAULT_RISK_POLICY, maxNotionalPerOrderCents: 5_000 },
        { totalValueCents: 10_000_000, optionsBuyingPowerCents: 6_000_000 },
      );
      expect(subHundred.maxOrderNotionalCents).toBe(5_000);
    });

    it('computes side-aware midpoint favoring passive side on odd-tick spreads and supports 24_5 chart bounds', () => {
      // Odd-tick $2.00 / $2.03 -> BUY rounds down to $2.01, SELL rounds up to $2.02
      expect(computeSideFavorableMidSubCents('buy', 20_000, 20_300, PENNY_MIN_TICKS)).toBe(20_100);
      expect(computeSideFavorableMidSubCents('sell', 20_000, 20_300, PENNY_MIN_TICKS)).toBe(20_200);
      expect(computeMidSubCents(20_000, 20_300, PENNY_MIN_TICKS, 'buy')).toBe(20_100);
      expect(computeMidSubCents(20_000, 20_300, PENNY_MIN_TICKS, 'sell')).toBe(20_200);

      // 1-tick $2.00 / $2.01 -> BUY $2.00, SELL $2.01
      expect(computeSideFavorableMidSubCents('buy', 20_000, 20_100, PENNY_MIN_TICKS)).toBe(20_000);
      expect(computeSideFavorableMidSubCents('sell', 20_000, 20_100, PENNY_MIN_TICKS)).toBe(20_100);

      // 24_5 bounds schema & Sun 20:00 ET -> Fri 20:00 ET schedule
      expect(ChartBoundsSchema.parse('24_5')).toBe('24_5');
      // Sunday 2026-06-14 20:30 ET (Monday 00:30 UTC) -> open
      expect(is24HourMarketOpen(Date.UTC(2026, 5, 15, 0, 30, 0))).toBe(true);
      // Saturday 2026-06-13 12:00 ET -> closed
      expect(is24HourMarketOpen(Date.UTC(2026, 5, 13, 16, 0, 0))).toBe(false);
    });

    it('Pass-2: allows conservative panicFloor >= refSubCents and panicCeiling <= refSubCents without spurious COLLAR_BREACH', () => {
      // Mid = $2.05 (20_500), 15% collar = $0.3075 -> $2.50 is outside collar band,
      // but is a conservative SELL protected by panicFloor = $2.50 (>= ref).
      const quote = makeQuote({ bidSubCents: 20_000, askSubCents: 21_000, markSubCents: 20_500 });
      const conservativeSell = evaluateOrderGuards(
        makeBaseInput({
          quote,
          position: makePosition({ positionType: 'long', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'STC',
            quantity: 2,
            limitPriceSubCents: 25_000,
            panicFloorSubCents: 25_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(conservativeSell.allowed).toBe(true);
      expect(conservativeSell.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(false);

      // Symmetrically, conservative BUY at $1.50 with panicCeiling = $1.50 (<= ref $2.05)
      const conservativeBuy = evaluateOrderGuards(
        makeBaseInput({
          quote,
          position: makePosition({ positionType: 'short', quantity: 2, availableQty: 2 }),
          intent: makeIntent({
            action: 'BTC',
            quantity: 2,
            limitPriceSubCents: 15_000,
            panicCeilingSubCents: 15_000,
            ackCollarOverride: false,
          }),
        }),
      );
      expect(conservativeBuy.allowed).toBe(true);
      expect(conservativeBuy.checks.some((c) => c.code === 'COLLAR_BREACH')).toBe(false);
    });

    it('Round-1 audit: smart_chase sizes against tick-rounded ask/bid, reports MARKET_ORDERS_DISABLED without quote, and isolates working close qty by account', () => {
      // 1. Off-tick ask $2.99 on STANDARD_MIN_TICKS rounds up to $3.00 -> 1x notional = $300 (> $299.50 FIXED cap!)
      const tickRoundedSmart = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({ capSizingMode: 'FIXED', maxNotionalPerOrderCents: 29_950 }),
          quote: makeQuote({
            minTicks: STANDARD_MIN_TICKS,
            bidSubCents: 29_000,
            askSubCents: 29_900, // rounds up to $3.00 (30_000) in buildSmartChaseLadder!
            markSubCents: 29_500,
          }),
          intent: makeIntent({
            action: 'BTO',
            orderType: 'smart_chase',
            quantity: 1,
            limitPriceSubCents: 0,
            ackWideSpread: true,
          }),
        }),
      );
      expect(tickRoundedSmart.estimatedNotionalCents).toBe(30_000);
      expect(tickRoundedSmart.allowed).toBe(false);
      expect(tickRoundedSmart.checks.some((c) => c.code === 'MAX_ORDER_NOTIONAL_EXCEEDED')).toBe(true);

      // 2. Market order disabled still reported when quote is null
      const mktNoQuote = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({ allowMarketOrders: false }),
          quote: null,
          intent: makeIntent({ orderType: 'market', limitPriceSubCents: 0 }),
        }),
      );
      expect(mktNoQuote.allowed).toBe(false);
      expect(mktNoQuote.checks.some((c) => c.code === 'MARKET_ORDERS_DISABLED')).toBe(true);
      expect(mktNoQuote.checks.some((c) => c.code === 'QUOTE_UNAVAILABLE')).toBe(true);

      // 3. Working close orders on a DIFFERENT account never reduce closeable qty for RH-AG-1001
      const otherAcctBrokerOrder: BrokerOrder = {
        brokerOrderId: 'brk-other-acct',
        accountNumber: 'RH-OTHER-9999',
        chainSymbol: 'SPY',
        legs: [{ optionId: 'opt-spy-550c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
        isMultiLeg: false,
        quantity: 5,
        processedQuantity: 0,
        remainingQuantity: 5,
        limitPriceSubCents: 25_000,
        orderType: 'limit',
        timeInForce: 'gfd',
        state: 'confirmed',
        isReplaceable: false,
        createdAtMs: OPEN_MARKET_NOW_MS,
        updatedAtMs: OPEN_MARKET_NOW_MS,
      };
      const crossAcctClose = evaluateOrderGuards(
        makeBaseInput({
          position: makePosition({ accountNumber: 'RH-AG-1001', positionType: 'long', quantity: 5, availableQty: 5 }),
          brokerOrders: [otherAcctBrokerOrder],
          intent: makeIntent({ accountNumber: 'RH-AG-1001', action: 'STC', quantity: 5 }),
        }),
      );
      expect(crossAcctClose.allowed).toBe(true);
    });

    it('Round-3 #3/#8: blocks conflicting open side (STO vs long, BTO vs short) and exports canonical GUARD_CHECK_CODES', () => {
      // 1. Canonical GUARD_CHECK_CODES exported from @better-robinhood/shared
      expect(GUARD_CHECK_CODES.MAX_DAILY_OPEN_NOTIONAL_EXCEEDED).toBe('MAX_DAILY_OPEN_NOTIONAL_EXCEEDED');
      expect(GUARD_CHECK_CODES.INSUFFICIENT_OPTIONS_BUYING_POWER).toBe('INSUFFICIENT_OPTIONS_BUYING_POWER');
      expect(GUARD_CHECK_CODES.MAX_CONTRACTS_EXCEEDED).toBe('MAX_CONTRACTS_EXCEEDED');
      expect(GUARD_CHECK_CODES.MARKET_CLOSED).toBe('MARKET_CLOSED');
      expect(GUARD_CHECK_CODES.CONTRACT_LOCKED).toBe('CONTRACT_LOCKED');
      expect(GUARD_CHECK_CODES.READ_ONLY_MODE).toBe('READ_ONLY_MODE');
      expect(GUARD_CHECK_CODES.ZERO_DTE_ACK_REQUIRED).toBe('ZERO_DTE_ACK_REQUIRED');
      expect(GUARD_CHECK_CODES.WIDE_SPREAD_ACK_REQUIRED).toBe('WIDE_SPREAD_ACK_REQUIRED');
      expect(GUARD_CHECK_CODES.NO_LONG_POSITION_TO_CLOSE).toBe('NO_LONG_POSITION_TO_CLOSE');
      expect(GUARD_CHECK_CODES.NO_SHORT_POSITION_TO_CLOSE).toBe('NO_SHORT_POSITION_TO_CLOSE');
      expect(GUARD_CHECK_CODES.CONFLICTING_OPEN_SIDE_EXISTING_LONG).toBe('CONFLICTING_OPEN_SIDE_EXISTING_LONG');
      expect(GUARD_CHECK_CODES.CONFLICTING_OPEN_SIDE_EXISTING_SHORT).toBe('CONFLICTING_OPEN_SIDE_EXISTING_SHORT');

      // 2. STO against existing long position in same contract/account -> BLOCK
      const stoVsLong = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({ allowShortOptions: true, maxNotionalPerOrderCents: 20_000_000 }),
          portfolio: makePortfolio(500_000, 300_000),
          position: makePosition({ positionType: 'long', quantity: 3, availableQty: 3 }),
          intent: makeIntent({ action: 'STO', quantity: 1 }),
        }),
      );
      expect(stoVsLong.allowed).toBe(false);
      expect(
        stoVsLong.checks.some(
          (c) =>
            c.code === GUARD_CHECK_CODES.CONFLICTING_OPEN_SIDE_EXISTING_LONG &&
            c.severity === 'BLOCK' &&
            !c.allowed,
        ),
      ).toBe(true);

      // 3. BTO against existing short position in same contract/account -> BLOCK
      const btoVsShort = evaluateOrderGuards(
        makeBaseInput({
          position: makePosition({ positionType: 'short', quantity: 2, availableQty: 2 }),
          intent: makeIntent({ action: 'BTO', quantity: 1 }),
        }),
      );
      expect(btoVsShort.allowed).toBe(false);
      expect(
        btoVsShort.checks.some(
          (c) =>
            c.code === GUARD_CHECK_CODES.CONFLICTING_OPEN_SIDE_EXISTING_SHORT &&
            c.severity === 'BLOCK' &&
            !c.allowed,
        ),
      ).toBe(true);

      // 4. Adding to same-side position remains allowed (BTO with long, STO with short)
      const btoAddLong = evaluateOrderGuards(
        makeBaseInput({
          position: makePosition({ positionType: 'long', quantity: 3, availableQty: 3 }),
          intent: makeIntent({ action: 'BTO', quantity: 1 }),
        }),
      );
      expect(btoAddLong.allowed).toBe(true);

      const stoAddShort = evaluateOrderGuards(
        makeBaseInput({
          policy: makeLivePolicy({
            allowShortOptions: true,
            capSizingMode: 'FIXED',
            maxNotionalPerOrderCents: 20_000_000,
          }),
          portfolio: makePortfolio(500_000, 300_000),
          position: makePosition({ positionType: 'short', quantity: 2, availableQty: 2 }),
          intent: makeIntent({ action: 'STO', quantity: 1 }),
        }),
      );
      expect(stoAddShort.allowed).toBe(true);

      // 5. AM-settled index contract (settleOnOpen=true) is blocked as MARKET_CLOSED on expiration Friday morning
      const friAmExpired = evaluateOrderGuards(
        makeBaseInput({
          nowMs: Date.UTC(2026, 11, 18, 15, 0, 0), // Fri 2026-12-18 10:00 ET
          quote: makeQuote({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            settleOnOpen: true,
            quoteAsOfMs: Date.UTC(2026, 11, 18, 15, 0, 0),
          }),
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'BTO',
            quantity: 1,
            ack0dte: true,
          }),
        }),
      );
      expect(friAmExpired.allowed).toBe(false);
      expect(
        friAmExpired.checks.some((c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED && !c.allowed),
      ).toBe(true);

      // 6. Cboe GTH/Curb extended-hours session (SPX, XSP, VIX, RUT):
      //    Morning GTH (Thu 2026-12-17 08:50 ET) and Curb (Thu 2026-12-17 16:25 ET, non-expiring)
      //    ALLOW Limit & SMART orders (with WARN) while BLOCKING raw Market orders (EXTENDED_HOURS_MARKET_ORDER_BLOCKED).
      const gthMorningMs = Date.UTC(2026, 11, 17, 13, 50, 0); // Thu 2026-12-17 08:50 ET
      const curbMs = Date.UTC(2026, 11, 17, 21, 25, 0); // Thu 2026-12-17 16:25 ET

      for (const sessionMs of [gthMorningMs, curbMs]) {
        for (const sym of ['SPX', 'XSP', 'VIX', 'RUT']) {
          const quote = makeQuote({
            symbol: sym,
            expirationDate: '2026-12-18',
            quoteAsOfMs: sessionMs - 500,
          });

          const smartRes = evaluateOrderGuards(
            makeBaseInput({
              nowMs: sessionMs,
              quote,
              intent: makeIntent({
                symbol: sym,
                expirationDate: '2026-12-18',
                action: 'BTO',
                orderType: 'smart_chase',
                quantity: 1,
              }),
            }),
          );
          expect(smartRes.allowed).toBe(true);
          expect(
            smartRes.checks.some(
              (c) => c.code === GUARD_CHECK_CODES.PRE_MARKET_QUEUED && c.allowed && c.severity === 'WARN',
            ),
          ).toBe(true);

          const limitRes = evaluateOrderGuards(
            makeBaseInput({
              nowMs: sessionMs,
              quote,
              intent: makeIntent({
                symbol: sym,
                expirationDate: '2026-12-18',
                action: 'BTO',
                orderType: 'limit',
                quantity: 1,
              }),
            }),
          );
          expect(limitRes.allowed).toBe(true);
          expect(
            limitRes.checks.some(
              (c) => c.code === GUARD_CHECK_CODES.PRE_MARKET_QUEUED && c.allowed && c.severity === 'WARN',
            ),
          ).toBe(true);

          const mktRes = evaluateOrderGuards(
            makeBaseInput({
              nowMs: sessionMs,
              policy: makeLivePolicy({ allowMarketOrders: true }),
              quote,
              intent: makeIntent({
                symbol: sym,
                expirationDate: '2026-12-18',
                action: 'BTO',
                orderType: 'market',
                quantity: 1,
              }),
            }),
          );
          expect(mktRes.allowed).toBe(false);
          expect(
            mktRes.checks.some(
              (c) =>
                c.code === GUARD_CHECK_CODES.EXTENDED_HOURS_MARKET_ORDER_BLOCKED &&
                !c.allowed &&
                c.severity === 'BLOCK',
            ),
          ).toBe(true);
        }

        // Non-GTH symbols (SPY, NDX, MRUT) are strictly CLOSED outside 9:30–16:15 ET
        for (const closedSym of ['SPY', 'NDX', 'MRUT']) {
          const closedQuote = makeQuote({
            symbol: closedSym,
            expirationDate: '2026-12-18',
            quoteAsOfMs: sessionMs - 500,
          });
          for (const ot of ['limit', 'smart_chase'] as const) {
            const closedRes = evaluateOrderGuards(
              makeBaseInput({
                nowMs: sessionMs,
                quote: closedQuote,
                intent: makeIntent({
                  symbol: closedSym,
                  expirationDate: '2026-12-18',
                  action: 'BTO',
                  orderType: ot,
                  quantity: 1,
                }),
              }),
            );
            expect(closedRes.allowed).toBe(false);
            expect(
              closedRes.checks.some(
                (c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED && !c.allowed && c.severity === 'BLOCK',
              ),
            ).toBe(true);
          }
        }
      }

      // All-hours Cboe index routing (Weekend, Holiday, and 20:06 ET between Curb & GTH):
      // Limit & SMART orders on non-expired SPX/XSP/VIX/RUT are ALLOWED with PRE_MARKET_QUEUED warning,
      // while Market orders remain blocked (EXTENDED_HOURS_MARKET_ORDER_BLOCKED) and expired 0DTE / SPY stay blocked!
      const thu2006EtMs = Date.UTC(2026, 11, 18, 1, 6, 0); // Thu 2026-12-17 20:06 ET (maintenance gap before 20:15 GTH)
      for (const allHoursNow of [WEEKEND_NOW_MS, HOLIDAY_NOW_MS, thu2006EtMs]) {
        const expDate = allHoursNow === thu2006EtMs ? '2026-12-18' : '2026-06-26';
        for (const gthSym of ['SPX', 'XSP']) {
          const allowedLmt = evaluateOrderGuards(
            makeBaseInput({
              nowMs: allHoursNow,
              quote: makeQuote({
                symbol: gthSym,
                expirationDate: expDate,
                quoteAsOfMs: allHoursNow - 500,
              }),
              intent: makeIntent({
                symbol: gthSym,
                expirationDate: expDate,
                action: 'BTO',
                orderType: 'limit',
                quantity: 1,
              }),
            }),
          );
          expect(allowedLmt.allowed).toBe(true);
          expect(
            allowedLmt.checks.some(
              (c) => c.code === GUARD_CHECK_CODES.PRE_MARKET_QUEUED && c.allowed && c.severity === 'WARN',
            ),
          ).toBe(true);

          const blockedMkt = evaluateOrderGuards(
            makeBaseInput({
              nowMs: allHoursNow,
              quote: makeQuote({
                symbol: gthSym,
                expirationDate: expDate,
                quoteAsOfMs: allHoursNow - 500,
              }),
              intent: makeIntent({
                symbol: gthSym,
                expirationDate: expDate,
                action: 'BTO',
                orderType: 'market',
                quantity: 1,
              }),
            }),
          );
          expect(blockedMkt.allowed).toBe(false);
          expect(
            blockedMkt.checks.some(
              (c) => c.code === GUARD_CHECK_CODES.EXTENDED_HOURS_MARKET_ORDER_BLOCKED && !c.allowed,
            ),
          ).toBe(true);
        }
      }

      // Expired 0DTE SPX after 16:00 ET at 20:06 ET stays strictly blocked as MARKET_CLOSED
      const spxExpired0dte = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thu2006EtMs,
          quote: makeQuote({
            symbol: 'SPX',
            expirationDate: '2026-12-17',
            quoteAsOfMs: thu2006EtMs - 500,
          }),
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-17',
            action: 'BTO',
            orderType: 'limit',
            quantity: 1,
            ack0dte: true,
          }),
        }),
      );
      expect(spxExpired0dte.allowed).toBe(false);
      expect(
        spxExpired0dte.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.MARKET_CLOSED && !c.allowed && c.severity === 'BLOCK',
        ),
      ).toBe(true);
    });

    it('Live Pricing Safety (CRITICAL #2 & HIGH #3): non-bypassable CROSSED_QUOTE block, STALE_OVERNIGHT_RTH_QUOTE block, and zero-NBBO overnightMarkOnly blocking SMART/MKT', () => {
      // 1. Crossed quote (bid > ask) is non-ack-bypassable across limit, market, smart_chase, open & close
      for (const orderType of ['limit', 'market', 'smart_chase'] as const) {
        for (const action of ['BTO', 'STC'] as const) {
          const crossed = evaluateOrderGuards(
            makeBaseInput({
              position:
                action === 'STC'
                  ? makePosition({ positionType: 'long', quantity: 2, availableQty: 2 })
                  : null,
              quote: makeQuote({
                bidSubCents: 21_500,
                askSubCents: 20_500,
                markSubCents: 21_000,
              }),
              intent: makeIntent({
                action,
                orderType,
                quantity: 1,
                limitPriceSubCents: 21_000,
                ackWideSpread: true,
                ackCollarOverride: true,
                ack0dte: true,
              }),
            }),
          );
          expect(crossed.allowed).toBe(false);
          const crossedCheck = crossed.checks.find(
            (c) => c.code === GUARD_CHECK_CODES.CROSSED_QUOTE,
          );
          expect(crossedCheck).toBeDefined();
          expect(crossedCheck!.severity).toBe('BLOCK');
          expect(crossedCheck!.allowed).toBe(false);
          expect(crossedCheck!.requiresAck).toBeUndefined();
          expect(
            crossed.checks.some((c) => c.code === GUARD_CHECK_CODES.WIDE_SPREAD_ACK_REQUIRED),
          ).toBe(false);
        }
      }

      // 2. Unenriched stale overnight RTH quote (overnightStaleRth=true) blocks BOTH open and close even with all acks
      const thuGthMs = Date.UTC(2026, 11, 18, 1, 30, 0); // Thu 20:30 ET (EXTENDED_CURB)
      for (const action of ['BTO', 'STC'] as const) {
        const staleRth = evaluateOrderGuards(
          makeBaseInput({
            nowMs: thuGthMs,
            position:
              action === 'STC'
                ? makePosition({
                    symbol: 'SPX',
                    expirationDate: '2026-12-18',
                    positionType: 'long',
                    quantity: 2,
                    availableQty: 2,
                  })
                : null,
            quote: makeQuote({
              symbol: 'SPX',
              expirationDate: '2026-12-18',
              bidSubCents: 0,
              askSubCents: 0,
              markSubCents: 49_000,
              overnightMarkOnly: true,
              overnightStaleRth: true,
              quoteAsOfMs: thuGthMs - 500,
            }),
            intent: makeIntent({
              symbol: 'SPX',
              expirationDate: '2026-12-18',
              action,
              orderType: 'limit',
              quantity: 1,
              limitPriceSubCents: 49_000,
              ackWideSpread: true,
              ackCollarOverride: true,
              ack0dte: true,
            }),
          }),
        );
        expect(staleRth.allowed).toBe(false);
        expect(
          staleRth.checks.some(
            (c) =>
              c.code === GUARD_CHECK_CODES.STALE_OVERNIGHT_RTH_QUOTE &&
              c.severity === 'BLOCK' &&
              !c.allowed,
          ),
        ).toBe(true);
      }

      // 3. Enriched overnightMarkOnly quote (bid=0, ask=0, mark>0, overnightStaleRth undefined) allows SMART & LIMIT
      //    (both BTO and STC) with a non-blocking WARN, while still blocking MKT, stale RTH SMART, mark=0 SMART,
      //    and regular RTH $0.00-touch SMART
      const enrichedGthQuote = makeQuote({
        symbol: 'SPX',
        expirationDate: '2026-12-18',
        bidSubCents: 0,
        askSubCents: 0,
        markSubCents: 30_000,
        overnightMarkOnly: true,
        quoteAsOfMs: thuGthMs - 500,
      });
      const smartOvernightOpen = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          quote: enrichedGthQuote,
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'BTO',
            orderType: 'smart_chase',
            quantity: 1,
            ackWideSpread: true,
            ack0dte: true,
          }),
        }),
      );
      expect(smartOvernightOpen.allowed).toBe(true);
      expect(smartOvernightOpen.estimatedNotionalCents).toBe(30_000);
      expect(
        smartOvernightOpen.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.SMART_CHASE_NO_VALID_QUOTE,
        ),
      ).toBe(false);

      const smartOvernightClose = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          position: makePosition({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            positionType: 'long',
            quantity: 1,
            availableQty: 1,
          }),
          quote: enrichedGthQuote,
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'STC',
            orderType: 'smart_chase',
            quantity: 1,
            ackWideSpread: false,
            ack0dte: true,
          }),
        }),
      );
      expect(smartOvernightClose.allowed).toBe(true);

      const smartOvernightStaleRth = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          quote: makeQuote({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            bidSubCents: 0,
            askSubCents: 0,
            markSubCents: 30_000,
            overnightMarkOnly: true,
            overnightStaleRth: true,
            quoteAsOfMs: thuGthMs - 500,
          }),
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'BTO',
            orderType: 'smart_chase',
            quantity: 1,
            ackWideSpread: true,
            ack0dte: true,
          }),
        }),
      );
      expect(smartOvernightStaleRth.allowed).toBe(false);
      expect(
        smartOvernightStaleRth.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.STALE_OVERNIGHT_RTH_QUOTE && !c.allowed,
        ),
      ).toBe(true);
      expect(
        smartOvernightStaleRth.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.SMART_CHASE_NO_VALID_QUOTE && !c.allowed,
        ),
      ).toBe(true);

      const smartOvernightZeroMark = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          quote: makeQuote({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            bidSubCents: 0,
            askSubCents: 0,
            markSubCents: 0,
            overnightMarkOnly: true,
            quoteAsOfMs: thuGthMs - 500,
          }),
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'BTO',
            orderType: 'smart_chase',
            quantity: 1,
            ackWideSpread: true,
            ack0dte: true,
          }),
        }),
      );
      expect(smartOvernightZeroMark.allowed).toBe(false);
      expect(
        smartOvernightZeroMark.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.SMART_CHASE_NO_VALID_QUOTE && !c.allowed,
        ),
      ).toBe(true);

      // Regular non-overnightMarkOnly quote with $0.00 crossing touch MUST still block smart_chase
      const smartRegularZeroBid = evaluateOrderGuards(
        makeBaseInput({
          position: makePosition({
            positionType: 'long',
            quantity: 1,
            availableQty: 1,
          }),
          quote: makeQuote({
            bidSubCents: 0,
            askSubCents: 10_000,
            markSubCents: 5_000,
          }),
          intent: makeIntent({
            action: 'STC',
            orderType: 'smart_chase',
            quantity: 1,
            ackWideSpread: true,
            ack0dte: true,
          }),
        }),
      );
      expect(smartRegularZeroBid.allowed).toBe(false);
      expect(
        smartRegularZeroBid.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.SMART_CHASE_NO_VALID_QUOTE && !c.allowed,
        ),
      ).toBe(true);

      const mktOvernight = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          quote: enrichedGthQuote,
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'BTO',
            orderType: 'market',
            quantity: 1,
            ackWideSpread: true,
            ack0dte: true,
          }),
        }),
      );
      expect(mktOvernight.allowed).toBe(false);
      expect(
        mktOvernight.checks.some(
          (c) => c.code === GUARD_CHECK_CODES.MARKET_BUY_ZERO_ASK && !c.allowed,
        ),
      ).toBe(true);

      const limitCloseOvernight = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          position: makePosition({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            positionType: 'long',
            quantity: 1,
            availableQty: 1,
          }),
          quote: enrichedGthQuote,
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'STC',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: 30_000,
            ackWideSpread: false,
            ack0dte: true,
          }),
        }),
      );
      expect(limitCloseOvernight.allowed).toBe(true);

      const limitOpenOvernight = evaluateOrderGuards(
        makeBaseInput({
          nowMs: thuGthMs,
          quote: enrichedGthQuote,
          intent: makeIntent({
            symbol: 'SPX',
            expirationDate: '2026-12-18',
            action: 'BTO',
            orderType: 'limit',
            quantity: 1,
            limitPriceSubCents: 30_000,
            ackWideSpread: false,
            ack0dte: true,
          }),
        }),
      );
      expect(limitOpenOvernight.allowed).toBe(true);
      expect(
        limitOpenOvernight.checks.some(
          (c) =>
            c.code === GUARD_CHECK_CODES.WIDE_SPREAD_ACKNOWLEDGED &&
            c.severity === 'WARN' &&
            c.allowed,
        ),
      ).toBe(true);
    });
  });

  describe('fail-closed >= quote freshness boundary semantics', () => {
    it('blocks with QUOTE_FROZEN at exact quoteAgeMs === frozenQuoteBlockMs and warns with QUOTE_STALE at exact staleQuoteWarningMs', () => {
      const policy = { ...DEFAULT_RISK_POLICY, mode: 'LIVE' as const, staleQuoteWarningMs: 5_000, frozenQuoteBlockMs: 15_000 };

      // Exact frozen boundary: quoteAgeMs === 15_000 -> BLOCK (QUOTE_FROZEN)
      const exactFrozen = evaluateOrderGuards(
        makeBaseInput({
          policy,
          quote: makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 15_000 }),
        }),
      );
      expect(exactFrozen.allowed).toBe(false);
      expect(exactFrozen.quoteAgeMs).toBe(15_000);
      expect(exactFrozen.checks.some((c) => c.code === GUARD_CHECK_CODES.QUOTE_FROZEN && !c.allowed)).toBe(true);

      // 1ms below frozen boundary: quoteAgeMs === 14_999 -> WARN (QUOTE_STALE), allowed
      const belowFrozen = evaluateOrderGuards(
        makeBaseInput({
          policy,
          quote: makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 14_999 }),
        }),
      );
      expect(belowFrozen.allowed).toBe(true);
      expect(belowFrozen.checks.some((c) => c.code === GUARD_CHECK_CODES.QUOTE_STALE && c.severity === 'WARN')).toBe(true);
      expect(belowFrozen.checks.some((c) => c.code === GUARD_CHECK_CODES.QUOTE_FROZEN)).toBe(false);

      // Exact stale boundary: quoteAgeMs === 5_000 -> WARN (QUOTE_STALE)
      const exactStale = evaluateOrderGuards(
        makeBaseInput({
          policy,
          quote: makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 5_000 }),
        }),
      );
      expect(exactStale.allowed).toBe(true);
      expect(exactStale.checks.some((c) => c.code === GUARD_CHECK_CODES.QUOTE_STALE && c.severity === 'WARN')).toBe(true);

      // 1ms below stale boundary: quoteAgeMs === 4_999 -> neither stale nor frozen
      const fresh = evaluateOrderGuards(
        makeBaseInput({
          policy,
          quote: makeQuote({ quoteAsOfMs: OPEN_MARKET_NOW_MS - 4_999 }),
        }),
      );
      expect(fresh.allowed).toBe(true);
      expect(fresh.checks.some((c) => c.code === GUARD_CHECK_CODES.QUOTE_STALE || c.code === GUARD_CHECK_CODES.QUOTE_FROZEN)).toBe(false);
    });
  });
});
