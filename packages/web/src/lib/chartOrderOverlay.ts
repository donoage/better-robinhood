import {
  EQUITY_MIN_TICKS,
  getTickForPrice,
  PENNY_MIN_TICKS,
  resolveIndexQuoteSymbol,
  roundToTick,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type EquityBrokerOrder,
  type EquityMarketHours,
  type EquityMarketSessionState,
  type EquityPosition,
  type MinTicks,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type PriceTrigger,
} from '@better-robinhood/shared';
import { CASH_INDEX_SYMBOLS, isCashIndexSymbol } from './chartUtils';

export { CASH_INDEX_SYMBOLS, isCashIndexSymbol };

export type ChartOrderKind = 'underlying' | 'option_contract';
export type ChartTradeTarget = 'equity' | 'option';

export type ChartOrderActionId =
  | 'BUY_LIMIT'
  | 'SELL_LIMIT'
  | 'STOP_LOSS'
  | 'BUY_STOP'
  | 'STOP_LIMIT'
  | 'TAKE_PROFIT'
  | 'OCO_BRACKET';

export interface ChartOrderActionOption {
  id: ChartOrderActionId;
  label: string;
  shortLabel: string;
  tone: 'bull' | 'bear' | 'warn';
  description: string;
}

export interface SmartChartActionPlan {
  defaultTarget: ChartTradeTarget;
  availableTargets: ChartTradeTarget[];
  defaultAction: ChartOrderActionId;
  actions: ChartOrderActionOption[];
  optionBuyAction: OptionAction;
  optionSellAction: OptionAction;
}

export type ChartOverlayItemTone = 'bull' | 'bear' | 'warn' | 'neutral';

export type ChartOverlayItemKind =
  | 'position_avg'
  | 'working_limit'
  | 'working_stop'
  | 'trigger';

export interface ChartOrderOverlayItem {
  id: string;
  kind: ChartOverlayItemKind;
  assetClass: 'equity' | 'option';
  priceSubCents: number;
  secondaryPriceSubCents?: number | null;
  tag: string;
  detailText: string;
  qtyLabel: string | null;
  pnlDollars: number | null;
  pnlPct: number | null;
  tone: ChartOverlayItemTone;
  lineStyle: 'solid' | 'dashed' | 'dotted';
  draggable: boolean;
  cancellable: boolean;
  ocoGroupId?: string | null;
  brokerOrder?: BrokerOrder;
  equityOrder?: EquityBrokerOrder;
  trigger?: PriceTrigger;
}

export interface PositionedOverlayItem {
  item: ChartOrderOverlayItem;
  anchorY: number;
  pillY: number;
}

export interface ProjectedPnlResult {
  pctFromSpot: number | null;
  projectedPnlDollars: number | null;
  projectedPnlPct: number | null;
}

export interface OcoBracketMetrics {
  rewardDollars: number | null;
  riskDollars: number | null;
  riskRewardRatio: number | null;
  tpPctFromSpot: number | null;
  slPctFromSpot: number | null;
}

export function resolveEquityChartMarketHours(
  session: EquityMarketSessionState | null | undefined,
): EquityMarketHours {
  if (session === 'PRE_MARKET' || session === 'AFTER_HOURS') return 'extended_hours';
  if (session === 'OVERNIGHT_24H') return 'all_day_hours';
  return 'regular_hours';
}

export function isEquitySessionOutsideRth(
  session: EquityMarketSessionState | null | undefined,
): boolean {
  return (
    session === 'PRE_MARKET' || session === 'AFTER_HOURS' || session === 'OVERNIGHT_24H'
  );
}

export function getChartActionBlockReason(params: {
  target: ChartTradeTarget;
  action: ChartOrderActionId;
  stopLimitSide: 'buy' | 'sell';
  hasShares: boolean;
}): string | null {
  if (params.target !== 'equity') return null;
  const isEquitySell =
    params.action === 'SELL_LIMIT' ||
    params.action === 'STOP_LOSS' ||
    params.action === 'OCO_BRACKET' ||
    (params.action === 'STOP_LIMIT' && params.stopLimitSide === 'sell');
  if (isEquitySell && !params.hasShares) {
    return 'No open shares to sell (Robinhood MCP is long-only for equities)';
  }
  return null;
}

/**
 * Floors fractional share quantities at 6 decimals so "All" presets never round
 * above available shares and trip EXCEEDS_AVAILABLE_SHARES.
 */
export function floorShareQty(qty: number): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  let floored = Math.floor(qty * 1_000_000 + 1e-9) / 1_000_000;
  if (floored > qty) floored = Math.floor(qty * 1_000_000) / 1_000_000;
  return floored;
}

/**
 * Snaps a raw dollar price from the chart cursor/axis to the exact valid tick
 * increment in sub-cents.
 */
export function snapChartPriceSubCents(
  priceDollars: number,
  opts: {
    chartKind: ChartOrderKind;
    minTicks?: MinTicks | null;
  },
): number {
  if (!Number.isFinite(priceDollars) || priceDollars <= 0) {
    return opts.chartKind === 'option_contract' ? 100 : 100;
  }
  const rawSubCents = Math.max(1, Math.round(priceDollars * SUBCENTS_PER_DOLLAR));
  const minTicks: MinTicks =
    opts.chartKind === 'option_contract'
      ? (opts.minTicks ?? PENNY_MIN_TICKS)
      : EQUITY_MIN_TICKS;
  const tick = getTickForPrice(rawSubCents, minTicks);
  const snapped = roundToTick(rawSubCents, minTicks, 'nearest');
  return Math.max(tick, snapped);
}

/**
 * Steps a sub-cent price up or down by `deltaTicks` valid ticks.
 */
export function stepChartPriceSubCents(
  currentSubCents: number,
  deltaTicks: number,
  opts: {
    chartKind: ChartOrderKind;
    minTicks?: MinTicks | null;
  },
): number {
  const minTicks: MinTicks =
    opts.chartKind === 'option_contract'
      ? (opts.minTicks ?? PENNY_MIN_TICKS)
      : EQUITY_MIN_TICKS;
  const base = Math.max(1, currentSubCents);
  const tick = getTickForPrice(base, minTicks);
  const candidate = Math.max(minTicks.belowTickSubCents, base + deltaTicks * tick);
  const snapped = roundToTick(candidate, minTicks, 'nearest');
  return Math.max(minTicks.belowTickSubCents, snapped);
}

export function resolveSmartChartActions(params: {
  chartKind: ChartOrderKind;
  symbol: string;
  targetSubCents: number;
  spotSubCents: number | null;
  equityPosition?: EquityPosition | null;
  optionPosition?: OptionPosition | null;
  optionQuote?: OptionContractQuote | null;
  preferredTarget?: ChartTradeTarget | null;
}): SmartChartActionPlan {
  const {
    chartKind,
    symbol,
    targetSubCents,
    spotSubCents,
    equityPosition,
    optionPosition,
    optionQuote,
    preferredTarget,
  } = params;

  const isCashIndex = isCashIndexSymbol(symbol);
  const hasShares = Boolean(equityPosition && equityPosition.quantity > 0);
  const hasOptionPos = Boolean(optionPosition && optionPosition.quantity > 0);
  const isShortOption = optionPosition?.positionType === 'short';
  const isAboveSpot =
    spotSubCents !== null && spotSubCents > 0 ? targetSubCents >= spotSubCents : false;

  const optionBuyAction: OptionAction = isShortOption ? 'BTC' : 'BTO';
  const optionSellAction: OptionAction =
    optionPosition && optionPosition.positionType === 'long' ? 'STC' : 'STO';

  if (chartKind === 'option_contract') {
    const actions: ChartOrderActionOption[] = [
      {
        id: 'BUY_LIMIT',
        label: optionBuyAction === 'BTC' ? 'BTC Limit' : 'Buy Limit',
        shortLabel: optionBuyAction === 'BTC' ? 'BTC Lmt' : 'Buy Lmt',
        tone: 'bull',
        description:
          optionBuyAction === 'BTC'
            ? 'Limit order to buy to close short option'
            : 'Limit order to buy to open option contract',
      },
      {
        id: 'SELL_LIMIT',
        label: optionSellAction === 'STC' ? 'Sell Limit' : 'STO Limit',
        shortLabel: optionSellAction === 'STC' ? 'Sell Lmt' : 'STO Lmt',
        tone: 'bear',
        description:
          optionSellAction === 'STC'
            ? 'Limit order to sell to close long option'
            : 'Limit order to sell to open option contract',
      },
    ];
    if (hasOptionPos) {
      actions.push(
        {
          id: 'STOP_LOSS',
          label: 'Stop Loss',
          shortLabel: 'Stop',
          tone: 'bear',
          description: 'Server-side option mark stop-loss trigger',
        },
        {
          id: 'TAKE_PROFIT',
          label: 'Take Profit',
          shortLabel: 'TP',
          tone: 'bull',
          description: 'Server-side option mark take-profit trigger',
        },
        {
          id: 'OCO_BRACKET',
          label: 'OCO Bracket',
          shortLabel: 'OCO',
          tone: 'warn',
          description: 'Linked Take Profit + Stop Loss on option mark',
        },
      );
    }

    let defaultAction: ChartOrderActionId = 'BUY_LIMIT';
    if (hasOptionPos) {
      if (isShortOption) {
        defaultAction = isAboveSpot ? 'STOP_LOSS' : 'BUY_LIMIT';
      } else {
        defaultAction = isAboveSpot ? 'SELL_LIMIT' : 'STOP_LOSS';
      }
    } else if (optionQuote && isAboveSpot) {
      defaultAction = 'SELL_LIMIT';
    }

    return {
      defaultTarget: 'option',
      availableTargets: ['option'],
      defaultAction,
      actions,
      optionBuyAction,
      optionSellAction,
    };
  }

  // Underlying chart
  const availableTargets: ChartTradeTarget[] = [];
  if (!isCashIndex) availableTargets.push('equity');
  if (hasOptionPos) availableTargets.push('option');
  if (availableTargets.length === 0) availableTargets.push('option');

  const defaultTarget: ChartTradeTarget =
    preferredTarget && availableTargets.includes(preferredTarget)
      ? preferredTarget
      : availableTargets[0]!;

  if (defaultTarget === 'option') {
    const bullishOption =
      !optionPosition ||
      (optionPosition.positionType === 'long' && optionPosition.optionType === 'call') ||
      (optionPosition.positionType === 'short' && optionPosition.optionType === 'put');
    const isProfitSide = bullishOption ? isAboveSpot : !isAboveSpot;
    const actions: ChartOrderActionOption[] = [
      {
        id: 'STOP_LOSS',
        label: 'Stop Loss',
        shortLabel: 'Stop',
        tone: 'bear',
        description: `Auto-exit option when ${symbol} crosses stop level`,
      },
      {
        id: 'TAKE_PROFIT',
        label: 'Take Profit',
        shortLabel: 'TP',
        tone: 'bull',
        description: `Auto-exit option when ${symbol} reaches target`,
      },
      {
        id: 'OCO_BRACKET',
        label: 'OCO Bracket',
        shortLabel: 'OCO',
        tone: 'warn',
        description: `Linked Take Profit + Stop Loss on ${symbol}`,
      },
    ];
    return {
      defaultTarget: 'option',
      availableTargets,
      defaultAction: isProfitSide ? 'TAKE_PROFIT' : 'STOP_LOSS',
      actions,
      optionBuyAction,
      optionSellAction,
    };
  }

  // Equity underlying mode — stable action list regardless of cursor position relative to spot
  const actions: ChartOrderActionOption[] = [
    {
      id: 'BUY_LIMIT',
      label: 'Buy Limit',
      shortLabel: 'Buy Lmt',
      tone: 'bull',
      description: 'Resting limit order to buy shares at or better',
    },
    {
      id: 'SELL_LIMIT',
      label: 'Sell Limit',
      shortLabel: 'Sell Lmt',
      tone: 'bear',
      description: 'Resting limit order to sell shares at or better',
    },
    hasShares
      ? {
          id: 'STOP_LOSS',
          label: 'Stop Loss',
          shortLabel: 'Stop',
          tone: 'bear',
          description: 'Protective sell stop order / auto-exit trigger',
        }
      : {
          id: 'BUY_STOP',
          label: 'Buy Stop',
          shortLabel: 'Buy Stp',
          tone: 'warn',
          description: 'Breakout buy stop order / trigger above spot',
        },
    {
      id: 'STOP_LIMIT',
      label: 'Stop Limit',
      shortLabel: 'Stp Lmt',
      tone: 'warn',
      description: 'Native broker stop-limit order with explicit limit price',
    },
  ];
  if (hasShares) {
    actions.push({
      id: 'OCO_BRACKET',
      label: 'OCO Bracket',
      shortLabel: 'OCO',
      tone: 'warn',
      description: 'Linked Take Profit + Stop Loss auto-exit bracket',
    });
  }

  let defaultAction: ChartOrderActionId;
  if (hasShares) {
    defaultAction = isAboveSpot ? 'SELL_LIMIT' : 'STOP_LOSS';
  } else {
    defaultAction = isAboveSpot ? 'BUY_STOP' : 'BUY_LIMIT';
  }

  return {
    defaultTarget: 'equity',
    availableTargets,
    defaultAction,
    actions,
    optionBuyAction,
    optionSellAction,
  };
}

export function computeProjectedPnl(params: {
  targetSubCents: number;
  spotSubCents: number | null;
  avgCostSubCents: number | null;
  quantity: number;
  multiplier: number;
  isShort?: boolean;
}): ProjectedPnlResult {
  const { targetSubCents, spotSubCents, avgCostSubCents, quantity, multiplier, isShort = false } =
    params;
  const pctFromSpot =
    spotSubCents !== null && spotSubCents > 0 && targetSubCents > 0
      ? ((targetSubCents - spotSubCents) / spotSubCents) * 100
      : null;

  if (
    avgCostSubCents === null ||
    avgCostSubCents <= 0 ||
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    targetSubCents <= 0
  ) {
    return { pctFromSpot, projectedPnlDollars: null, projectedPnlPct: null };
  }

  const perUnitDiffDollars =
    ((isShort ? avgCostSubCents - targetSubCents : targetSubCents - avgCostSubCents) /
      SUBCENTS_PER_DOLLAR) *
    multiplier;
  const projectedPnlDollars = perUnitDiffDollars * quantity;
  const costBasisDollars = (avgCostSubCents / SUBCENTS_PER_DOLLAR) * multiplier * quantity;
  const projectedPnlPct =
    costBasisDollars > 0 ? (projectedPnlDollars / costBasisDollars) * 100 : null;

  return { pctFromSpot, projectedPnlDollars, projectedPnlPct };
}

export function computeOcoBracketMetrics(params: {
  tpSubCents: number | null;
  slSubCents: number | null;
  spotSubCents: number | null;
  avgCostSubCents: number | null;
  quantity: number;
  multiplier: number;
  isShort?: boolean;
}): OcoBracketMetrics {
  const { tpSubCents, slSubCents, spotSubCents, avgCostSubCents, quantity, multiplier, isShort } =
    params;
  const refSubCents = avgCostSubCents && avgCostSubCents > 0 ? avgCostSubCents : spotSubCents;
  const tpPctFromSpot =
    tpSubCents && spotSubCents && spotSubCents > 0
      ? ((tpSubCents - spotSubCents) / spotSubCents) * 100
      : null;
  const slPctFromSpot =
    slSubCents && spotSubCents && spotSubCents > 0
      ? ((slSubCents - spotSubCents) / spotSubCents) * 100
      : null;

  if (
    !tpSubCents ||
    !slSubCents ||
    !refSubCents ||
    refSubCents <= 0 ||
    !Number.isFinite(quantity) ||
    quantity <= 0
  ) {
    return {
      rewardDollars: null,
      riskDollars: null,
      riskRewardRatio: null,
      tpPctFromSpot,
      slPctFromSpot,
    };
  }

  const rewardSubCents = isShort ? refSubCents - tpSubCents : tpSubCents - refSubCents;
  const riskSubCents = isShort ? slSubCents - refSubCents : refSubCents - slSubCents;
  const rewardDollars = (rewardSubCents / SUBCENTS_PER_DOLLAR) * multiplier * quantity;
  const riskDollars = Math.abs((riskSubCents / SUBCENTS_PER_DOLLAR) * multiplier * quantity);
  const riskRewardRatio =
    rewardDollars > 0 && riskDollars > 0 ? rewardDollars / riskDollars : null;

  return {
    rewardDollars,
    riskDollars,
    riskRewardRatio,
    tpPctFromSpot,
    slPctFromSpot,
  };
}

export function isValidTriggerMoveSide(
  trigger: Pick<PriceTrigger, 'condition'>,
  newTargetSubCents: number,
  spotSubCents: number | null,
): { valid: boolean; reason?: string } {
  if (newTargetSubCents <= 0) {
    return { valid: false, reason: 'Price must be positive' };
  }
  if (spotSubCents === null || spotSubCents <= 0) {
    return { valid: true };
  }
  if (trigger.condition === 'LTE' && newTargetSubCents >= spotSubCents) {
    return { valid: false, reason: 'Crosses spot (must stay below live price)' };
  }
  if (trigger.condition === 'GTE' && newTargetSubCents <= spotSubCents) {
    return { valid: false, reason: 'Crosses spot (must stay above live price)' };
  }
  return { valid: true };
}

function classifyTriggerTagAndTone(
  tr: PriceTrigger,
  optionPosMap: ReadonlyMap<string, OptionPosition>,
): { tag: string; tone: ChartOverlayItemTone } {
  const isTrail = tr.trailOffsetSubCents != null || tr.trailPercentBps != null;
  if (isTrail) {
    return { tag: 'TRL', tone: 'warn' };
  }
  if (tr.triggerRole === 'ENTRY_BUY') {
    return { tag: 'ENTRY BUY', tone: 'bull' };
  }
  if (tr.triggerRole === 'ENTRY_SELL') {
    return { tag: 'ENTRY SELL', tone: 'bear' };
  }
  if (tr.assetClass === 'equity') {
    const isTp = tr.condition === 'GTE';
    return { tag: tr.ocoGroupId ? (isTp ? 'OCO TP' : 'OCO SL') : isTp ? 'TP' : 'SL', tone: isTp ? 'bull' : 'bear' };
  }
  const pos = optionPosMap.get(tr.optionId);
  const profitsOnRise =
    tr.priceBasis === 'OPTION_MARK'
      ? pos?.positionType !== 'short'
      : pos
        ? (pos.positionType === 'long' && pos.optionType === 'call') ||
          (pos.positionType === 'short' && pos.optionType === 'put')
        : true;
  const isTp = profitsOnRise ? tr.condition === 'GTE' : tr.condition === 'LTE';
  return {
    tag: tr.ocoGroupId ? (isTp ? 'OCO TP' : 'OCO SL') : isTp ? 'TP' : 'SL',
    tone: isTp ? 'bull' : 'bear',
  };
}

export function buildChartOrderItems(params: {
  chartKind: ChartOrderKind;
  symbol: string;
  optionId?: string | null;
  accountNumber?: string | null;
  liveSpotSubCents: number | null;
  equityPosition?: EquityPosition | null;
  optionPosition?: OptionPosition | null;
  allOptionPositions?: readonly OptionPosition[];
  workingOptionOrders?: readonly BrokerOrder[];
  workingEquityOrders?: readonly EquityBrokerOrder[];
  priceTriggers?: readonly PriceTrigger[];
  formatQty?: (qty: number) => string;
}): ChartOrderOverlayItem[] {
  const {
    chartKind,
    symbol,
    optionId,
    accountNumber,
    liveSpotSubCents,
    equityPosition: rawEquityPosition,
    optionPosition: rawOptionPosition,
    allOptionPositions = [],
    workingOptionOrders = [],
    workingEquityOrders = [],
    priceTriggers = [],
    formatQty = (q) => (Number.isInteger(q) ? String(q) : q.toFixed(2).replace(/\.?0+$/, '')),
  } = params;

  const matchesAccount = (acct: string | null | undefined): boolean =>
    !accountNumber || !acct || acct === accountNumber;

  const equityPosition =
    rawEquityPosition && matchesAccount(rawEquityPosition.accountNumber) ? rawEquityPosition : null;
  const optionPosition =
    rawOptionPosition && matchesAccount(rawOptionPosition.accountNumber) ? rawOptionPosition : null;

  const items: ChartOrderOverlayItem[] = [];
  const normSym = resolveIndexQuoteSymbol(symbol);
  const optionPosMap = new Map<string, OptionPosition>();
  for (const pos of allOptionPositions) {
    if (!matchesAccount(pos.accountNumber)) continue;
    optionPosMap.set(pos.optionId, pos);
  }
  if (optionPosition) {
    optionPosMap.set(optionPosition.optionId, optionPosition);
  }

  if (chartKind === 'option_contract') {
    if (optionPosition && optionPosition.quantity > 0 && optionPosition.averageCostPerShareSubCents > 0) {
      const isShort = optionPosition.positionType === 'short';
      const pnl = computeProjectedPnl({
        targetSubCents: liveSpotSubCents ?? optionPosition.markSubCents,
        spotSubCents: null,
        avgCostSubCents: optionPosition.averageCostPerShareSubCents,
        quantity: optionPosition.quantity,
        multiplier: optionPosition.multiplier || 100,
        isShort,
      });
      items.push({
        id: `pos-opt-${optionPosition.optionId}`,
        kind: 'position_avg',
        assetClass: 'option',
        priceSubCents: optionPosition.averageCostPerShareSubCents,
        tag: isShort ? 'SHORT AVG' : 'LONG AVG',
        detailText: `${formatQty(optionPosition.quantity)}×`,
        qtyLabel: `${formatQty(optionPosition.quantity)}×`,
        pnlDollars: pnl.projectedPnlDollars,
        pnlPct: pnl.projectedPnlPct,
        tone: 'neutral',
        lineStyle: 'dotted',
        draggable: false,
        cancellable: false,
      });
    }

    for (const order of workingOptionOrders) {
      if (!matchesAccount(order.accountNumber)) continue;
      if (order.isMultiLeg || order.remainingQuantity <= 0) continue;
      if (!WORKING_ORDER_STATE_SET.has(order.state.toLowerCase())) continue;
      const leg = order.legs[0];
      if (!leg || (optionId && leg.optionId !== optionId)) continue;
      if (order.limitPriceSubCents <= 0) continue;
      const isBuy = leg.side === 'buy';
      const isLimit = order.orderType.trim().toLowerCase() === 'limit';
      const pnl =
        optionPosition && optionPosition.averageCostPerShareSubCents > 0 && leg.positionEffect === 'close'
          ? computeProjectedPnl({
              targetSubCents: order.limitPriceSubCents,
              spotSubCents: liveSpotSubCents,
              avgCostSubCents: optionPosition.averageCostPerShareSubCents,
              quantity: order.remainingQuantity,
              multiplier: optionPosition.multiplier || 100,
              isShort: optionPosition.positionType === 'short',
            })
          : null;
      items.push({
        id: `ord-opt-${order.brokerOrderId}`,
        kind: 'working_limit',
        assetClass: 'option',
        priceSubCents: order.limitPriceSubCents,
        tag: isBuy
          ? leg.positionEffect === 'close'
            ? 'BTC LMT'
            : 'BTO LMT'
          : leg.positionEffect === 'close'
            ? 'STC LMT'
            : 'STO LMT',
        detailText: `${formatQty(order.remainingQuantity)}×`,
        qtyLabel: `${formatQty(order.remainingQuantity)}×`,
        pnlDollars: pnl?.projectedPnlDollars ?? null,
        pnlPct: pnl?.projectedPnlPct ?? null,
        tone: isBuy ? 'bull' : 'bear',
        lineStyle: 'solid',
        draggable: isLimit,
        cancellable: true,
        brokerOrder: order,
      });
    }

    for (const tr of priceTriggers) {
      if (!matchesAccount(tr.accountNumber)) continue;
      if (tr.status !== 'ARMED' && tr.status !== 'TRIGGERED') continue;
      if (tr.priceBasis !== 'OPTION_MARK') continue;
      if (optionId && tr.optionId !== optionId) continue;
      if (tr.targetUnderlyingSubCents <= 0) continue;
      const { tag, tone } = classifyTriggerTagAndTone(tr, optionPosMap);
      const isTrail = tr.trailOffsetSubCents != null || tr.trailPercentBps != null;
      const pos = optionPosMap.get(tr.optionId);
      const exitQty = pos ? Math.max(1, Math.round((pos.quantity * tr.exitPercent) / 100)) : (tr.quantity ?? 1);
      const pnl =
        pos && pos.averageCostPerShareSubCents > 0
          ? computeProjectedPnl({
              targetSubCents: tr.targetUnderlyingSubCents,
              spotSubCents: liveSpotSubCents,
              avgCostSubCents: pos.averageCostPerShareSubCents,
              quantity: exitQty,
              multiplier: pos.multiplier || 100,
              isShort: pos.positionType === 'short',
            })
          : null;
      items.push({
        id: `trg-${tr.id}`,
        kind: 'trigger',
        assetClass: 'option',
        priceSubCents: tr.targetUnderlyingSubCents,
        tag,
        detailText: tr.exitPercent < 100 ? `${tr.exitPercent}%` : `${formatQty(exitQty)}×`,
        qtyLabel: tr.exitPercent < 100 ? `${tr.exitPercent}%` : `${formatQty(exitQty)}×`,
        pnlDollars: pnl?.projectedPnlDollars ?? null,
        pnlPct: pnl?.projectedPnlPct ?? null,
        tone,
        lineStyle: 'dashed',
        draggable: tr.status === 'ARMED' && !isTrail,
        cancellable: tr.status === 'ARMED' || !tr.firedOrderId,
        ocoGroupId: tr.ocoGroupId,
        trigger: tr,
      });
    }

    return items;
  }

  // Underlying chart items
  if (equityPosition && equityPosition.quantity > 0 && equityPosition.averageCostSubCents > 0) {
    const pnl = computeProjectedPnl({
      targetSubCents: liveSpotSubCents ?? equityPosition.lastPriceSubCents,
      spotSubCents: null,
      avgCostSubCents: equityPosition.averageCostSubCents,
      quantity: equityPosition.quantity,
      multiplier: 1,
    });
    items.push({
      id: `pos-eq-${equityPosition.symbol}`,
      kind: 'position_avg',
      assetClass: 'equity',
      priceSubCents: equityPosition.averageCostSubCents,
      tag: 'POS AVG',
      detailText: `${formatQty(equityPosition.quantity)} sh`,
      qtyLabel: `${formatQty(equityPosition.quantity)}`,
      pnlDollars: pnl.projectedPnlDollars,
      pnlPct: pnl.projectedPnlPct,
      tone: 'neutral',
      lineStyle: 'dotted',
      draggable: false,
      cancellable: false,
    });
  }

  for (const order of workingEquityOrders) {
    if (!matchesAccount(order.accountNumber)) continue;
    if (!WORKING_ORDER_STATE_SET.has(order.state.toLowerCase())) continue;
    if (order.remainingQuantity <= 0 && !(order.notionalCents && order.notionalCents > 0)) continue;
    if (resolveIndexQuoteSymbol(order.symbol) !== normSym) continue;
    const typeLower = order.orderType.trim().toLowerCase();
    const isStop = typeLower === 'stop' || typeLower === 'stop_limit';
    const isLimit = typeLower === 'limit';
    const primaryPrice = isStop
      ? (order.stopPriceSubCents ?? order.limitPriceSubCents ?? 0)
      : (order.limitPriceSubCents ?? 0);
    if (primaryPrice <= 0) continue;

    const isBuy = order.side === 'buy';
    const qtyNum = order.remainingQuantity > 0 ? order.remainingQuantity : order.quantity;
    const pnl =
      !isBuy && equityPosition && equityPosition.averageCostSubCents > 0 && qtyNum > 0
        ? computeProjectedPnl({
            targetSubCents: primaryPrice,
            spotSubCents: liveSpotSubCents,
            avgCostSubCents: equityPosition.averageCostSubCents,
            quantity: qtyNum,
            multiplier: 1,
          })
        : null;

    items.push({
      id: `ord-eq-${order.brokerOrderId}`,
      kind: isStop ? 'working_stop' : 'working_limit',
      assetClass: 'equity',
      priceSubCents: primaryPrice,
      secondaryPriceSubCents: typeLower === 'stop_limit' ? (order.limitPriceSubCents ?? null) : null,
      tag:
        typeLower === 'stop_limit'
          ? isBuy
            ? 'BUY STP LMT'
            : 'SELL STP LMT'
          : typeLower === 'stop'
            ? isBuy
              ? 'BUY STP'
              : 'SELL STP'
            : isBuy
              ? 'BUY LMT'
              : 'SELL LMT',
      detailText: qtyNum > 0 ? `${formatQty(qtyNum)} sh` : `$${((order.notionalCents ?? 0) / 100).toFixed(0)}`,
      qtyLabel: qtyNum > 0 ? formatQty(qtyNum) : null,
      pnlDollars: pnl?.projectedPnlDollars ?? null,
      pnlPct: pnl?.projectedPnlPct ?? null,
      tone: isStop ? (isBuy ? 'warn' : 'bear') : isBuy ? 'bull' : 'bear',
      lineStyle: isStop ? 'dashed' : 'solid',
      // P0-2 safety invariant: ONLY resting equity limit orders are draggable/walkable
      draggable: isLimit,
      cancellable: true,
      equityOrder: order,
    });
  }

  for (const tr of priceTriggers) {
    if (!matchesAccount(tr.accountNumber)) continue;
    if (tr.status !== 'ARMED' && tr.status !== 'TRIGGERED') continue;
    if (tr.priceBasis === 'OPTION_MARK') continue;
    if (resolveIndexQuoteSymbol(tr.underlyingSymbol) !== normSym) continue;
    if (tr.targetUnderlyingSubCents <= 0) continue;

    const { tag, tone } = classifyTriggerTagAndTone(tr, optionPosMap);
    const isTrail = tr.trailOffsetSubCents != null || tr.trailPercentBps != null;
    const isEqTrigger = tr.assetClass === 'equity';
    const eqExitQty =
      isEqTrigger && equityPosition
        ? tr.quantity ?? (equityPosition.quantity * tr.exitPercent) / 100
        : tr.quantity ?? 0;
    const pnl =
      isEqTrigger && equityPosition && equityPosition.averageCostSubCents > 0 && eqExitQty > 0
        ? computeProjectedPnl({
            targetSubCents: tr.targetUnderlyingSubCents,
            spotSubCents: liveSpotSubCents,
            avgCostSubCents: equityPosition.averageCostSubCents,
            quantity: eqExitQty,
            multiplier: 1,
          })
        : null;

    items.push({
      id: `trg-${tr.id}`,
      kind: 'trigger',
      assetClass: isEqTrigger ? 'equity' : 'option',
      priceSubCents: tr.targetUnderlyingSubCents,
      tag: isEqTrigger ? tag : `OPT ${tag}`,
      detailText: isEqTrigger
        ? tr.triggerRole === 'EXIT'
          ? `${tr.exitPercent}%`
          : tr.quantity
            ? `${formatQty(tr.quantity)} sh`
            : 'Entry'
        : tr.contractLabel.split(' ').slice(1, 3).join(' ') || `${tr.exitPercent}%`,
      qtyLabel: isEqTrigger ? `${tr.exitPercent}%` : null,
      pnlDollars: pnl?.projectedPnlDollars ?? null,
      pnlPct: pnl?.projectedPnlPct ?? null,
      tone,
      lineStyle: 'dashed',
      draggable: tr.status === 'ARMED' && !isTrail,
      cancellable: tr.status === 'ARMED' || !tr.firedOrderId,
      ocoGroupId: tr.ocoGroupId,
      trigger: tr,
    });
  }

  return items;
}

/**
 * Deterministic vertical collision de-overlapping for right-docked pills.
 * Preserves exact `anchorY` for the horizontal price line while nudging `pillY`
 * so stacked pills remain readable and clickable without overlapping.
 */
export function resolvePillCollisions(
  entries: ReadonlyArray<{ item: ChartOrderOverlayItem; anchorY: number }>,
  paneHeightPx: number,
  pillHeightPx = 22,
  gapPx = 3,
): PositionedOverlayItem[] {
  if (entries.length === 0 || paneHeightPx <= 0) return [];
  const half = pillHeightPx / 2;
  const minY = half + 4;
  const maxY = Math.max(minY, paneHeightPx - half - 4);
  const step = pillHeightPx + gapPx;

  const sorted = [...entries]
    .filter((e) => Number.isFinite(e.anchorY) && e.anchorY >= -pillHeightPx && e.anchorY <= paneHeightPx + pillHeightPx)
    .sort((a, b) => a.anchorY - b.anchorY);

  if (sorted.length === 0) return [];

  const result: PositionedOverlayItem[] = sorted.map((e) => ({
    item: e.item,
    anchorY: e.anchorY,
    pillY: Math.max(minY, Math.min(maxY, e.anchorY)),
  }));

  // Forward pass: push overlapping pills downward
  for (let i = 1; i < result.length; i++) {
    const prev = result[i - 1]!;
    const cur = result[i]!;
    if (cur.pillY < prev.pillY + step) {
      cur.pillY = prev.pillY + step;
    }
  }

  // Backward pass: clamp bottom and pull upward if overflowed maxY
  const last = result[result.length - 1]!;
  if (last.pillY > maxY) {
    last.pillY = maxY;
    for (let i = result.length - 2; i >= 0; i--) {
      const next = result[i + 1]!;
      const cur = result[i]!;
      if (cur.pillY > next.pillY - step) {
        cur.pillY = Math.max(minY, next.pillY - step);
      }
    }
  }

  return result;
}

/**
 * Shallow equality check for `ChartTradeContext`-shaped objects so memoized
 * chart tiles (`MultiChartTile`, `TosChartTile`) avoid re-rendering on every
 * WS tick when the tile's own trading fields are unchanged.
 */
export function shallowEqualChartTradeContext<T extends object>(
  a: T | null | undefined,
  b: T | null | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.is(aRec[k], bRec[k])) return false;
  }
  return true;
}
