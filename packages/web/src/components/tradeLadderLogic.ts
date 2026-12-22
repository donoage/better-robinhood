import {
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  type BrokerOrder,
  type CreatePriceTriggerRequest,
  type MinTicks,
  type OptionAction,
  type OptionPosition,
  type PriceTrigger,
  type TriggerCondition,
} from '@better-robinhood/shared';
import { formatSubCentsPlain } from '../utils/format';

export type LadderClickMode = 'AUTO' | 'LMT' | 'STP' | 'TRAIL' | 'OCO';
export type TrailUnit = 'dollar' | 'percent';
export type LadderSide = 'buy' | 'sell';
export type LadderPriceBasis = 'UNDERLYING' | 'OPTION_MARK';
export type LadderTriggerRole = 'EXIT' | 'ENTRY_BUY' | 'ENTRY_SELL';

export type ExtendedPriceTrigger = PriceTrigger & {
  priceBasis?: LadderPriceBasis;
  triggerRole?: LadderTriggerRole;
  quantity?: number | null;
  trailOffsetSubCents?: number | null;
  trailPercentBps?: number | null;
  trailWatermarkSubCents?: number | null;
  trailPeakSubCents?: number | null;
  peakObservedSubCents?: number | null;
  highWatermarkSubCents?: number | null;
};

export type ExtendedCreatePriceTriggerRequest = CreatePriceTriggerRequest & {
  priceBasis?: LadderPriceBasis;
  triggerRole?: LadderTriggerRole;
  quantity?: number | null;
  trailOffsetSubCents?: number | null;
  trailPercentBps?: number | null;
};

export interface ResolvedLadderClick {
  kind: 'LIMIT' | 'MARKET' | 'STOP' | 'TRAIL' | 'OCO_EXIT';
  side: LadderSide;
  action?: OptionAction;
  priceSubCents: number;
  quantity: number;
  accountNumber: string;
  optionId: string;
  triggerRole?: LadderTriggerRole;
  condition?: TriggerCondition;
  trailOffsetSubCents?: number;
  trailPercentBps?: number;
  tpSubCents?: number;
  tpCondition?: TriggerCondition;
  slSubCents?: number;
  slCondition?: TriggerCondition;
  shortTag: string;
  summary: string;
  tone: 'emerald' | 'crimson' | 'amber';
  blockedReason?: string;
}

export interface MovingLadderItem {
  kind: 'order' | 'trigger';
  id: string;
  side: LadderSide;
  label: string;
  fromPriceSubCents: number;
  order?: BrokerOrder;
  trigger?: ExtendedPriceTrigger;
}

export const QTY_PRESETS = [1, 2, 5, 10, 25] as const;
export const TRAIL_DOLLAR_PRESETS = [500, 1000, 1500, 2500, 5000] as const;
export const TRAIL_PERCENT_PRESETS = [500, 1000, 1500, 2000, 2500] as const;
export const LADDER_HALF_TICKS = 100;
export const LADDER_EXPAND_STEP_TICKS = 50;
export const LADDER_MAX_EXTRA_TICKS = 400;
export const LADDER_GRID_COLUMNS = '64px 1fr 122px 1fr 64px';

/**
 * Generates strictly descending, unique, tick-aligned ladder prices around `anchorSubCents` in O(N).
 * Clamps cleanly at the option's minimum tick floor and redistributes any base-range downward shortfall
 * (when anchored near $0.01) to the upper side without spilling unfulfilled extra downward steps upward.
 */
export function buildLadderPriceRows(
  anchorSubCents: number,
  minTicks: MinTicks,
  halfTicks: number = LADDER_HALF_TICKS,
  extraAbove = 0,
  extraBelow = 0,
): number[] {
  if (!Number.isFinite(anchorSubCents) || anchorSubCents <= 0) return [];
  const safeHalf = Math.max(1, Math.trunc(halfTicks));
  const targetBelow = safeHalf + Math.max(0, Math.trunc(extraBelow));

  const below: number[] = [];
  let cursorDown = anchorSubCents;
  for (let i = 0; i < targetBelow; i++) {
    const next = stepPriceByTicks(cursorDown, -1, minTicks);
    if (next >= cursorDown) break;
    below.push(next);
    cursorDown = next;
  }

  const shortfallBelow = Math.max(0, safeHalf - below.length);
  const targetAbove = safeHalf + Math.max(0, Math.trunc(extraAbove)) + shortfallBelow;
  const above: number[] = [];
  let cursorUp = anchorSubCents;
  for (let i = 0; i < targetAbove; i++) {
    const next = stepPriceByTicks(cursorUp, 1, minTicks);
    if (next <= cursorUp) break;
    above.push(next);
    cursorUp = next;
  }

  above.reverse();
  return [...above, anchorSubCents, ...below];
}

/**
 * Counts how many valid tick steps remain below `minPriceSubCents` (capped at `maxSteps`).
 */
export function countRemainingTicksBelow(
  minPriceSubCents: number,
  minTicks: MinTicks,
  maxSteps: number = LADDER_EXPAND_STEP_TICKS,
): number {
  if (!Number.isFinite(minPriceSubCents) || minPriceSubCents <= 0) return 0;
  const limit = Math.max(0, Math.trunc(maxSteps));
  let cursor = minPriceSubCents;
  let count = 0;
  for (let i = 0; i < limit; i++) {
    const next = stepPriceByTicks(cursor, -1, minTicks);
    if (next >= cursor) break;
    count += 1;
    cursor = next;
  }
  return count;
}

export function formatCompactSignedDollars(dollars: number): string {
  if (!Number.isFinite(dollars)) return '';
  const rounded = Math.round(dollars);
  if (rounded === 0) return '$0';
  const sign = rounded > 0 ? '+' : '-';
  const abs = Math.abs(rounded);
  if (abs >= 10_000) return `${sign}$${(abs / 1000).toFixed(0)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1000).toFixed(1)}k`;
  return `${sign}$${abs}`;
}

export function formatCompactSize(size: number | null | undefined): string {
  if (size == null || !Number.isFinite(size) || size <= 0) return '';
  if (size >= 10_000) return `${(size / 1000).toFixed(0)}k`;
  if (size >= 1_000) return `${(size / 1000).toFixed(1)}k`;
  return String(Math.round(size));
}

export function getTriggerColumnSide(trigger: ExtendedPriceTrigger): LadderSide {
  if (trigger.triggerRole === 'ENTRY_BUY') return 'buy';
  if (trigger.triggerRole === 'ENTRY_SELL') return 'sell';
  return trigger.positionType === 'short' ? 'buy' : 'sell';
}

export function isTrailingTrigger(trigger: ExtendedPriceTrigger): boolean {
  return trigger.trailOffsetSubCents != null || trigger.trailPercentBps != null;
}

export function getTriggerChipKind(trigger: ExtendedPriceTrigger): 'TP' | 'STP' | 'TRL' {
  if (isTrailingTrigger(trigger)) return 'TRL';
  if (trigger.triggerRole === 'ENTRY_BUY' || trigger.triggerRole === 'ENTRY_SELL') {
    return 'STP';
  }
  if (trigger.positionType === 'short') {
    return trigger.condition === 'LTE' ? 'TP' : 'STP';
  }
  return trigger.condition === 'GTE' ? 'TP' : 'STP';
}

export function formatTrailBps(bps: number): string {
  const pct = bps / 100;
  return Number.isInteger(pct) ? `${pct}%` : `${pct.toFixed(1)}%`;
}

export function getTriggerTooltip(
  trigger: ExtendedPriceTrigger,
  sideLabel: 'Buy' | 'Sell',
  label: string,
  rowPriceSubCents: number,
): string {
  if (isTrailingTrigger(trigger)) {
    const offsetPart =
      trigger.trailOffsetSubCents != null && trigger.trailOffsetSubCents > 0
        ? `TRL ${trigger.positionType === 'short' ? '+' : '-'}$${formatSubCentsPlain(trigger.trailOffsetSubCents)}`
        : trigger.trailPercentBps != null && trigger.trailPercentBps > 0
          ? `TRL ${formatTrailBps(trigger.trailPercentBps)}`
          : 'TRL';
    const peakSubCents =
      trigger.trailWatermarkSubCents ??
      trigger.trailPeakSubCents ??
      trigger.peakObservedSubCents ??
      trigger.highWatermarkSubCents ??
      trigger.lastObservedUnderlyingSubCents ??
      null;
    const peakPart =
      peakSubCents != null && peakSubCents > 0
        ? ` · Peak $${formatSubCentsPlain(peakSubCents)}`
        : '';
    return `${sideLabel} ${offsetPart}${peakPart} · Stop @ $${formatSubCentsPlain(rowPriceSubCents)} — Drag or click to move`;
  }
  return `${sideLabel} ${label} (${trigger.condition}) @ $${formatSubCentsPlain(rowPriceSubCents)} — Drag or click to move`;
}

export function getTriggerChipQtyLabel(
  trigger: ExtendedPriceTrigger,
  positionQty: number,
): string {
  if (typeof trigger.quantity === 'number' && Number.isFinite(trigger.quantity) && trigger.quantity > 0) {
    return String(Math.trunc(trigger.quantity));
  }
  if (positionQty > 0) {
    const qty = Math.max(1, Math.round((positionQty * trigger.exitPercent) / 100));
    return String(qty);
  }
  return `${trigger.exitPercent}%`;
}

/**
 * Returns true only for passive resting limit prices (buy <= live bid, sell >= live ask).
 * Used to pass `ackCollarOverride` for legitimate far-OTM resting bids/take-profits while
 * keeping the server's tiered fat-finger collar intact against aggressive through-market misclicks.
 */
export function isPassiveLadderPrice(
  side: LadderSide,
  priceSubCents: number,
  bidSubCents: number,
  askSubCents: number,
): boolean {
  if (side === 'buy') {
    return bidSubCents > 0 && priceSubCents <= bidSubCents;
  }
  return askSubCents > 0 && priceSubCents >= askSubCents;
}

export interface LadderHoverBadgeInput {
  rowPrice: number;
  clickMode: LadderClickMode;
  isMoving: boolean;
  positionType: 'long' | 'short' | null;
  quantity: number;
  heldLongQty: number;
  heldShortQty: number;
  totalLongQty: number;
  totalShortQty: number;
  allowShortOptions: boolean;
  roundedMarkSubCents: number;
  refAskSubCents: number;
  refBidSubCents: number;
}

export function computeLadderHoverBadges(input: LadderHoverBadgeInput): {
  bidHoverPreview: string | null;
  askHoverPreview: string | null;
} {
  const {
    rowPrice,
    clickMode,
    isMoving,
    positionType,
    quantity,
    heldLongQty,
    heldShortQty,
    totalLongQty,
    totalShortQty,
    allowShortOptions,
    roundedMarkSubCents,
    refAskSubCents,
    refBidSubCents,
  } = input;

  if (isMoving) {
    return { bidHoverPreview: 'MOVE', askHoverPreview: 'MOVE' };
  }

  const bidHoverPreview: string | null =
    clickMode === 'TRAIL'
      ? positionType === 'short' &&
        quantity <= totalShortQty &&
        roundedMarkSubCents > 0 &&
        rowPrice > roundedMarkSubCents
        ? 'TRL'
        : null
      : clickMode === 'OCO'
        ? positionType === 'short' && quantity <= totalShortQty
          ? 'OCO'
          : null
        : clickMode === 'STP' ||
            (clickMode === 'AUTO' && refAskSubCents > 0 && rowPrice > refAskSubCents)
          ? positionType === 'short'
            ? quantity <= totalShortQty
              ? 'STP'
              : null
            : 'STP'
          : positionType === 'short'
            ? quantity <= heldShortQty
              ? 'LMT'
              : null
            : 'LMT';

  const askHoverPreview: string | null =
    clickMode === 'TRAIL'
      ? positionType === 'long' &&
        quantity <= totalLongQty &&
        roundedMarkSubCents > 0 &&
        rowPrice < roundedMarkSubCents
        ? 'TRL'
        : null
      : clickMode === 'OCO'
        ? positionType === 'long' && quantity <= totalLongQty
          ? 'OCO'
          : null
        : clickMode === 'STP' ||
            (clickMode === 'AUTO' && refBidSubCents > 0 && rowPrice < refBidSubCents)
          ? positionType === 'long'
            ? quantity <= totalLongQty
              ? 'STP'
              : null
            : allowShortOptions
              ? 'STP'
              : null
          : positionType === 'long'
            ? quantity <= heldLongQty
              ? 'LMT'
              : null
            : allowShortOptions
              ? 'LMT'
              : null;

  return { bidHoverPreview, askHoverPreview };
}

export function computeTickOpenPnlDollars(
  rowPrice: number,
  position: OptionPosition | null,
): number | null {
  if (!position || position.quantity <= 0) return null;
  const isLongPos = position.positionType === 'long';
  return (
    ((isLongPos
      ? rowPrice - position.averageCostPerShareSubCents
      : position.averageCostPerShareSubCents - rowPrice) *
      position.quantity *
      position.multiplier) /
    SUBCENTS_PER_DOLLAR
  );
}

export interface ViewportOffscreenSummary {
  aboveCount: number;
  belowCount: number;
  nearestAbovePrice: number;
  nearestBelowPrice: number;
}

/**
 * Counts active orders/triggers that lie outside the currently visible ladder viewport
 * (either beyond the rendered price array OR scrolled above/below visible [startIdx..endIdx]).
 */
export function computeViewportOffscreenActive(
  activeSnappedPrices: readonly number[],
  priceRows: readonly number[],
  visibleStartIdx: number,
  visibleEndIdx: number,
): ViewportOffscreenSummary {
  if (activeSnappedPrices.length === 0 || priceRows.length === 0) {
    return {
      aboveCount: 0,
      belowCount: 0,
      nearestAbovePrice: 0,
      nearestBelowPrice: 0,
    };
  }
  const clampedStart = Math.max(0, Math.min(priceRows.length - 1, visibleStartIdx));
  const clampedEnd = Math.max(clampedStart, Math.min(priceRows.length - 1, visibleEndIdx));
  // priceRows is strictly descending: higher index = lower price
  const topVisiblePrice = priceRows[clampedStart]!;
  const bottomVisiblePrice = priceRows[clampedEnd]!;

  let aboveCount = 0;
  let belowCount = 0;
  let nearestAbovePrice = 0;
  let nearestBelowPrice = 0;

  for (const snapped of activeSnappedPrices) {
    if (snapped > topVisiblePrice) {
      aboveCount += 1;
      if (nearestAbovePrice === 0 || snapped < nearestAbovePrice) {
        nearestAbovePrice = snapped;
      }
    } else if (snapped < bottomVisiblePrice) {
      belowCount += 1;
      if (nearestBelowPrice === 0 || snapped > nearestBelowPrice) {
        nearestBelowPrice = snapped;
      }
    }
  }

  return { aboveCount, belowCount, nearestAbovePrice, nearestBelowPrice };
}

/**
 * Determines whether a target price row (e.g. live mark) is currently scrolled above or below
 * the visible viewport indices [visibleStartIdx..visibleEndIdx].
 */
export function getPriceOffscreenDirection(
  targetPriceSubCents: number,
  priceRows: readonly number[],
  visibleStartIdx: number,
  visibleEndIdx: number,
): 'above' | 'below' | null {
  if (targetPriceSubCents <= 0 || priceRows.length === 0) return null;
  const clampedStart = Math.max(0, Math.min(priceRows.length - 1, visibleStartIdx));
  const clampedEnd = Math.max(clampedStart, Math.min(priceRows.length - 1, visibleEndIdx));
  const topVisiblePrice = priceRows[clampedStart]!;
  const bottomVisiblePrice = priceRows[clampedEnd]!;
  if (targetPriceSubCents > topVisiblePrice) return 'above';
  if (targetPriceSubCents < bottomVisiblePrice) return 'below';
  return null;
}
