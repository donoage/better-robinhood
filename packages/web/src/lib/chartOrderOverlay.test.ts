import { describe, expect, it } from 'vitest';
import type {
  BrokerOrder,
  EquityBrokerOrder,
  EquityPosition,
  OptionPosition,
  PriceTrigger,
} from '@better-robinhood/shared';
import {
  buildChartOrderItems,
  computeOcoBracketMetrics,
  computeProjectedPnl,
  floorShareQty,
  getChartActionBlockReason,
  isCashIndexSymbol,
  isEquitySessionOutsideRth,
  isValidTriggerMoveSide,
  resolveEquityChartMarketHours,
  resolvePillCollisions,
  resolveSmartChartActions,
  shallowEqualChartTradeContext,
  snapChartPriceSubCents,
  stepChartPriceSubCents,
} from './chartOrderOverlay';

function makeEquityPos(overrides: Partial<EquityPosition> = {}): EquityPosition {
  return {
    accountNumber: 'ACCT-1',
    symbol: 'SPY',
    quantity: 100,
    availableQty: 100,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingOptionsEventsQty: 0,
    averageCostSubCents: 580_0000,
    lastPriceSubCents: 585_0000,
    bidSubCents: 584_9000,
    askSubCents: 585_1000,
    dayPnlCents: 50_000,
    totalPnlCents: 50_000,
    totalPnlPct: 0.86,
    marketValueCents: 5_850_000,
    tradable: true,
    ...overrides,
  };
}

function makeOptionPos(overrides: Partial<OptionPosition> = {}): OptionPosition {
  return {
    optionId: 'opt-spy-600c',
    chainId: 'chain-spy',
    accountNumber: 'ACCT-1',
    symbol: 'SPY',
    strikeSubCents: 600_0000,
    expirationDate: '2027-01-15',
    optionType: 'call',
    positionType: 'long',
    quantity: 5,
    availableQty: 5,
    workingCloseQty: 0,
    collateralHeldQty: 0,
    pendingExerciseQty: 0,
    averageCostPerShareSubCents: 3_0000,
    multiplier: 100,
    minTicks: { belowTickSubCents: 100, aboveTickSubCents: 100, cutoffPriceSubCents: 0 },
    bidSubCents: 3_4000,
    askSubCents: 3_5000,
    markSubCents: 3_4500,
    lastTradeSubCents: 3_4500,
    priorCloseSubCents: 3_1000,
    unrealizedPnlCents: 22_500,
    unrealizedPnlPct: 15,
    marketValueCents: 172_500,
    quoteAsOfMs: 1_700_000_000_000,
    dte: 15,
    tradable: true,
    ...overrides,
  };
}

function makeTrigger(overrides: Partial<PriceTrigger> = {}): PriceTrigger {
  return {
    id: 'trg-1',
    ocoGroupId: null,
    accountNumber: 'ACCT-1',
    assetClass: 'equity',
    optionId: 'eq:SPY',
    contractLabel: 'SPY Shares',
    underlyingSymbol: 'SPY',
    positionType: 'long',
    priceBasis: 'UNDERLYING',
    triggerRole: 'EXIT',
    quantity: null,
    condition: 'LTE',
    targetUnderlyingSubCents: 575_0000,
    trailOffsetSubCents: null,
    trailPercentBps: null,
    trailWatermarkSubCents: null,
    exitPercent: 100,
    exitStyle: 'SMART',
    confirmTicks: 1,
    consecutiveHits: 0,
    lastObservedUnderlyingSubCents: 585_0000,
    status: 'ARMED',
    firedOrderId: null,
    statusReason: null,
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('chartOrderOverlay pure logic', () => {
  it('snaps equity and option prices to exact valid ticks', () => {
    expect(snapChartPriceSubCents(584.127, { chartKind: 'underlying' })).toBe(5_841_300);
    expect(snapChartPriceSubCents(0.45678, { chartKind: 'underlying' })).toBe(4_568);
    const stdTicks = {
      belowTickSubCents: 500,
      aboveTickSubCents: 1000,
      cutoffPriceSubCents: 30_000,
    };
    expect(snapChartPriceSubCents(2.13, { chartKind: 'option_contract', minTicks: stdTicks })).toBe(
      21_500,
    );
    expect(snapChartPriceSubCents(3.46, { chartKind: 'option_contract', minTicks: stdTicks })).toBe(
      35_000,
    );
    expect(
      stepChartPriceSubCents(21_500, 1, { chartKind: 'option_contract', minTicks: stdTicks }),
    ).toBe(22_000);
  });

  it('floors fractional share quantities so Sell All never rounds up', () => {
    expect(floorShareQty(1.2345679)).toBe(1.234567);
    expect(floorShareQty(10)).toBe(10);
    expect(floorShareQty(-5)).toBe(0);
  });

  it('detects cash index symbols including weekly aliases', () => {
    expect(isCashIndexSymbol('SPX')).toBe(true);
    expect(isCashIndexSymbol('SPXW')).toBe(true);
    expect(isCashIndexSymbol('VIX')).toBe(true);
    expect(isCashIndexSymbol('SPY')).toBe(false);
  });

  it('resolves smart default actions on underlying equity chart', () => {
    // Flat below spot -> BUY_LIMIT
    const flatBelow = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 580_0000,
      spotSubCents: 585_0000,
    });
    expect(flatBelow.defaultTarget).toBe('equity');
    expect(flatBelow.defaultAction).toBe('BUY_LIMIT');

    // Flat above spot -> BUY_STOP
    const flatAbove = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 590_0000,
      spotSubCents: 585_0000,
    });
    expect(flatAbove.defaultAction).toBe('BUY_STOP');

    // Long shares below spot -> STOP_LOSS; above spot -> SELL_LIMIT
    const longBelow = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 580_0000,
      spotSubCents: 585_0000,
      equityPosition: makeEquityPos(),
    });
    expect(longBelow.defaultAction).toBe('STOP_LOSS');

    const longAbove = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 592_0000,
      spotSubCents: 585_0000,
      equityPosition: makeEquityPos(),
    });
    expect(longAbove.defaultAction).toBe('SELL_LIMIT');
  });

  it('hides equity target on cash index charts and routes to option underlying triggers', () => {
    const spxPlan = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPX',
      targetSubCents: 5900_0000,
      spotSubCents: 5950_0000,
      optionPosition: makeOptionPos({ symbol: 'SPXW', strikeSubCents: 6000_0000 }),
    });
    expect(spxPlan.availableTargets).toEqual(['option']);
    expect(spxPlan.defaultTarget).toBe('option');
    expect(spxPlan.defaultAction).toBe('STOP_LOSS');
  });

  it('computes projected P&L and OCO Risk/Reward accurately', () => {
    const pnl = computeProjectedPnl({
      targetSubCents: 595_0000,
      spotSubCents: 585_0000,
      avgCostSubCents: 580_0000,
      quantity: 100,
      multiplier: 1,
    });
    expect(pnl.projectedPnlDollars).toBeCloseTo(1500, 2);
    expect(pnl.pctFromSpot).toBeCloseTo((10 / 585) * 100, 3);

    const oco = computeOcoBracketMetrics({
      tpSubCents: 600_0000,
      slSubCents: 570_0000,
      spotSubCents: 585_0000,
      avgCostSubCents: 580_0000,
      quantity: 100,
      multiplier: 1,
    });
    expect(oco.rewardDollars).toBeCloseTo(2000, 2);
    expect(oco.riskDollars).toBeCloseTo(1000, 2);
    expect(oco.riskRewardRatio).toBeCloseTo(2, 4);
  });

  it('marks equity stop/stop_limit orders as non-draggable while equity limit orders are draggable', () => {
    const eqLimit: EquityBrokerOrder = {
      brokerOrderId: 'eq-lmt-1',
      accountNumber: 'ACCT-1',
      symbol: 'SPY',
      side: 'buy',
      orderType: 'limit',
      quantity: 50,
      processedQuantity: 0,
      remainingQuantity: 50,
      limitPriceSubCents: 580_0000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const eqStop: EquityBrokerOrder = {
      ...eqLimit,
      brokerOrderId: 'eq-stp-1',
      side: 'sell',
      orderType: 'stop_limit',
      stopPriceSubCents: 575_0000,
      limitPriceSubCents: 574_5000,
    };

    const items = buildChartOrderItems({
      chartKind: 'underlying',
      symbol: 'SPY',
      liveSpotSubCents: 585_0000,
      equityPosition: makeEquityPos(),
      workingEquityOrders: [eqLimit, eqStop],
      priceTriggers: [makeTrigger()],
    });

    const limitItem = items.find((i) => i.id === 'ord-eq-eq-lmt-1');
    const stopItem = items.find((i) => i.id === 'ord-eq-eq-stp-1');
    const trigItem = items.find((i) => i.id === 'trg-trg-1');
    expect(limitItem?.draggable).toBe(true);
    expect(stopItem?.draggable).toBe(false);
    expect(stopItem?.tag).toBe('SELL STP LMT');
    expect(trigItem?.draggable).toBe(true);
  });

  it('builds option contract chart items with OPTION_MARK triggers and working option limit', () => {
    const optOrder: BrokerOrder = {
      brokerOrderId: 'opt-ord-1',
      accountNumber: 'ACCT-1',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-600c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 5,
      processedQuantity: 0,
      remainingQuantity: 5,
      limitPriceSubCents: 4_5000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const optTrigger = makeTrigger({
      id: 'trg-opt-sl',
      assetClass: 'option',
      optionId: 'opt-spy-600c',
      priceBasis: 'OPTION_MARK',
      condition: 'LTE',
      targetUnderlyingSubCents: 2_5000,
    });

    const items = buildChartOrderItems({
      chartKind: 'option_contract',
      symbol: 'SPY',
      optionId: 'opt-spy-600c',
      liveSpotSubCents: 3_4500,
      optionPosition: makeOptionPos(),
      workingOptionOrders: [optOrder],
      priceTriggers: [optTrigger],
    });

    expect(items.map((i) => i.kind)).toEqual(['position_avg', 'working_limit', 'trigger']);
    expect(items[1]!.draggable).toBe(true);
    expect(items[1]!.tag).toBe('STC LMT');
    expect(items[2]!.tag).toBe('SL');
  });

  it('validates trigger move side against live spot', () => {
    expect(isValidTriggerMoveSide({ condition: 'LTE' }, 570_0000, 585_0000).valid).toBe(true);
    expect(isValidTriggerMoveSide({ condition: 'LTE' }, 590_0000, 585_0000).valid).toBe(false);
    expect(isValidTriggerMoveSide({ condition: 'GTE' }, 595_0000, 585_0000).valid).toBe(true);
    expect(isValidTriggerMoveSide({ condition: 'GTE' }, 580_0000, 585_0000).valid).toBe(false);
  });

  it('de-overlaps stacked pill coordinates deterministically within pane height', () => {
    const baseItem = buildChartOrderItems({
      chartKind: 'underlying',
      symbol: 'SPY',
      liveSpotSubCents: 585_0000,
      equityPosition: makeEquityPos(),
    })[0]!;
    const positioned = resolvePillCollisions(
      [
        { item: { ...baseItem, id: 'a' }, anchorY: 100 },
        { item: { ...baseItem, id: 'b' }, anchorY: 104 },
        { item: { ...baseItem, id: 'c' }, anchorY: 108 },
      ],
      300,
      22,
      3,
    );
    expect(positioned).toHaveLength(3);
    expect(positioned[1]!.pillY - positioned[0]!.pillY).toBeGreaterThanOrEqual(25);
    expect(positioned[2]!.pillY - positioned[1]!.pillY).toBeGreaterThanOrEqual(25);
    // Exact anchorY preserved for horizontal price lines
    expect(positioned[0]!.anchorY).toBe(100);
    expect(positioned[1]!.anchorY).toBe(104);
    expect(positioned[2]!.anchorY).toBe(108);
  });

  it('maps equity market sessions to exact marketHours and blocks flat equity sells', () => {
    expect(resolveEquityChartMarketHours('REGULAR_OPEN')).toBe('regular_hours');
    expect(resolveEquityChartMarketHours('PRE_MARKET')).toBe('extended_hours');
    expect(resolveEquityChartMarketHours('AFTER_HOURS')).toBe('extended_hours');
    expect(resolveEquityChartMarketHours('OVERNIGHT_24H')).toBe('all_day_hours');
    expect(isEquitySessionOutsideRth('AFTER_HOURS')).toBe(true);
    expect(isEquitySessionOutsideRth('REGULAR_OPEN')).toBe(false);

    expect(
      getChartActionBlockReason({
        target: 'equity',
        action: 'SELL_LIMIT',
        stopLimitSide: 'sell',
        hasShares: false,
      }),
    ).toMatch(/No open shares/i);
    expect(
      getChartActionBlockReason({
        target: 'equity',
        action: 'STOP_LIMIT',
        stopLimitSide: 'buy',
        hasShares: false,
      }),
    ).toBeNull();
    expect(
      getChartActionBlockReason({
        target: 'equity',
        action: 'STOP_LOSS',
        stopLimitSide: 'sell',
        hasShares: true,
      }),
    ).toBeNull();
  });

  it('keeps equity actions stable across spot and only varies defaultAction', () => {
    const flatBelow = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 580_0000,
      spotSubCents: 585_0000,
    });
    const flatAbove = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 590_0000,
      spotSubCents: 585_0000,
    });
    expect(flatBelow.actions.map((a) => a.id)).toEqual([
      'BUY_LIMIT',
      'SELL_LIMIT',
      'BUY_STOP',
      'STOP_LIMIT',
    ]);
    expect(flatAbove.actions.map((a) => a.id)).toEqual([
      'BUY_LIMIT',
      'SELL_LIMIT',
      'BUY_STOP',
      'STOP_LIMIT',
    ]);
    expect(flatBelow.defaultAction).toBe('BUY_LIMIT');
    expect(flatAbove.defaultAction).toBe('BUY_STOP');

    const longBelow = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 580_0000,
      spotSubCents: 585_0000,
      equityPosition: makeEquityPos(),
    });
    const longAbove = resolveSmartChartActions({
      chartKind: 'underlying',
      symbol: 'SPY',
      targetSubCents: 590_0000,
      spotSubCents: 585_0000,
      equityPosition: makeEquityPos(),
    });
    expect(longBelow.actions.map((a) => a.id)).toEqual([
      'BUY_LIMIT',
      'SELL_LIMIT',
      'STOP_LOSS',
      'STOP_LIMIT',
      'OCO_BRACKET',
    ]);
    expect(longAbove.actions.map((a) => a.id)).toEqual([
      'BUY_LIMIT',
      'SELL_LIMIT',
      'STOP_LOSS',
      'STOP_LIMIT',
      'OCO_BRACKET',
    ]);
    expect(longBelow.defaultAction).toBe('STOP_LOSS');
    expect(longAbove.defaultAction).toBe('SELL_LIMIT');
  });

  it('guards floorShareQty against +1e-9 float overshoot', () => {
    const qty = 0.1234569999999999;
    const floored = floorShareQty(qty);
    expect(floored).toBeLessThanOrEqual(qty);
    expect(floored).toBe(0.123456);
    // Exact 6-decimal floats with binary representation error still preserve value
    expect(floorShareQty(0.1 + 0.2)).toBe(0.3);
  });

  it('filters orders, triggers, and positions by accountNumber in buildChartOrderItems', () => {
    const eqOrderAcct1: EquityBrokerOrder = {
      brokerOrderId: 'eq-a1',
      accountNumber: 'ACCT-1',
      symbol: 'SPY',
      side: 'buy',
      orderType: 'limit',
      quantity: 10,
      processedQuantity: 0,
      remainingQuantity: 10,
      limitPriceSubCents: 580_0000,
      timeInForce: 'gfd',
      marketHours: 'regular_hours',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const eqOrderAcct2: EquityBrokerOrder = {
      ...eqOrderAcct1,
      brokerOrderId: 'eq-a2',
      accountNumber: 'ACCT-2',
    };
    const trigAcct1 = makeTrigger({ id: 'trg-a1', accountNumber: 'ACCT-1' });
    const trigAcct2 = makeTrigger({ id: 'trg-a2', accountNumber: 'ACCT-2' });

    const underlyingItems = buildChartOrderItems({
      chartKind: 'underlying',
      symbol: 'SPY',
      accountNumber: 'ACCT-1',
      liveSpotSubCents: 585_0000,
      equityPosition: makeEquityPos({ accountNumber: 'ACCT-2' }),
      workingEquityOrders: [eqOrderAcct1, eqOrderAcct2],
      priceTriggers: [trigAcct1, trigAcct2],
    });
    expect(underlyingItems.map((i) => i.id)).toEqual(['ord-eq-eq-a1', 'trg-trg-a1']);

    const optOrderAcct1: BrokerOrder = {
      brokerOrderId: 'opt-a1',
      accountNumber: 'ACCT-1',
      chainSymbol: 'SPY',
      legs: [{ optionId: 'opt-spy-600c', side: 'sell', positionEffect: 'close', ratioQuantity: 1 }],
      isMultiLeg: false,
      quantity: 2,
      processedQuantity: 0,
      remainingQuantity: 2,
      limitPriceSubCents: 4_0000,
      orderType: 'limit',
      timeInForce: 'gfd',
      state: 'confirmed',
      isReplaceable: true,
      createdAtMs: 1,
      updatedAtMs: 1,
    };
    const optOrderAcct2: BrokerOrder = {
      ...optOrderAcct1,
      brokerOrderId: 'opt-a2',
      accountNumber: 'ACCT-2',
    };
    const optTrigAcct1 = makeTrigger({
      id: 'trg-opt-a1',
      accountNumber: 'ACCT-1',
      assetClass: 'option',
      optionId: 'opt-spy-600c',
      priceBasis: 'OPTION_MARK',
      targetUnderlyingSubCents: 2_5000,
    });
    const optTrigAcct2 = makeTrigger({
      ...optTrigAcct1,
      id: 'trg-opt-a2',
      accountNumber: 'ACCT-2',
    });

    const optItems = buildChartOrderItems({
      chartKind: 'option_contract',
      symbol: 'SPY',
      optionId: 'opt-spy-600c',
      accountNumber: 'ACCT-1',
      liveSpotSubCents: 3_4500,
      optionPosition: makeOptionPos({ accountNumber: 'ACCT-2' }),
      workingOptionOrders: [optOrderAcct1, optOrderAcct2],
      priceTriggers: [optTrigAcct1, optTrigAcct2],
    });
    expect(optItems.map((i) => i.id)).toEqual(['ord-opt-opt-a1', 'trg-trg-opt-a1']);
  });

  it('computes positive riskRewardRatio for bearish option OCO brackets (TP below spot, SL above spot)', () => {
    const bearishOco = computeOcoBracketMetrics({
      tpSubCents: 570_0000,
      slSubCents: 590_0000,
      spotSubCents: 585_0000,
      avgCostSubCents: null,
      quantity: 1,
      multiplier: 1,
      isShort: true,
    });
    expect(bearishOco.rewardDollars).toBeCloseTo(15, 2);
    expect(bearishOco.riskDollars).toBeCloseTo(5, 2);
    expect(bearishOco.riskRewardRatio).toBeCloseTo(3, 4);
  });

  it('marks TRIGGERED pills non-cancellable once firedOrderId is attached, and compares ChartTradeContext shallowly', () => {
    const firedTrig = makeTrigger({
      id: 'trg-fired',
      accountNumber: 'ACCT-1',
      assetClass: 'option',
      optionId: 'opt-spy-600c',
      priceBasis: 'OPTION_MARK',
      status: 'TRIGGERED',
      firedOrderId: 'broker-ord-99',
      targetUnderlyingSubCents: 2_5000,
    });
    const pendingTrig = makeTrigger({
      id: 'trg-pending',
      accountNumber: 'ACCT-1',
      assetClass: 'option',
      optionId: 'opt-spy-600c',
      priceBasis: 'OPTION_MARK',
      status: 'TRIGGERED',
      firedOrderId: null,
      targetUnderlyingSubCents: 2_4000,
    });
    const items = buildChartOrderItems({
      chartKind: 'option_contract',
      symbol: 'SPY',
      optionId: 'opt-spy-600c',
      accountNumber: 'ACCT-1',
      liveSpotSubCents: 3_4500,
      optionPosition: makeOptionPos({ accountNumber: 'ACCT-1' }),
      workingOptionOrders: [],
      priceTriggers: [firedTrig, pendingTrig],
    });
    const byId = new Map(items.map((i) => [i.id, i]));
    expect(byId.get('trg-trg-fired')?.cancellable).toBe(false);
    expect(byId.get('trg-trg-pending')?.cancellable).toBe(true);

    const fn = () => {};
    expect(shallowEqualChartTradeContext({ a: 1, fn }, { a: 1, fn })).toBe(true);
    expect(shallowEqualChartTradeContext({ a: 1, fn }, { a: 2, fn })).toBe(false);
    expect(shallowEqualChartTradeContext(null, null)).toBe(true);
    expect(shallowEqualChartTradeContext({ a: 1 }, null)).toBe(false);
  });
});
