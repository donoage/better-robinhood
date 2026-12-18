import {
  SUBCENTS_PER_DOLLAR,
  type BrokerOrder,
  type CreatePriceTriggerRequest,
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
export const LADDER_HALF_TICKS = 20;
export const LADDER_TOTAL_ROWS = LADDER_HALF_TICKS * 2 + 1; // 41 rows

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
