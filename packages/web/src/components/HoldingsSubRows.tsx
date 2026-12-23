import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  computeMidSubCents,
  computeSideFavorableMidSubCents,
  PENNY_MIN_TICKS,
  resolveOptionSessionRouting,
  roundToTick,
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CockpitSnapshot,
  type OptionAction,
  type OptionPosition,
  type OrderState,
  type PriceTrigger,
} from '@better-robinhood/shared';
import { CornerDownRight, Layers, X } from 'lucide-react';
import { cockpitApi } from '../api/client';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { PRIVACY_MASK_QTY, usePrivacyMode } from '../state/privacyMode';
import { isUnderlyingQuoteDetailEqual } from '../state/quoteDelta';
import {
  formatContractLabel,
  formatStrikeCompact,
  formatSubCentsPlain,
  usePriceFlashRef,
} from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';
import { formatTrailBps } from './tradeLadderLogic';

export type ExitPeg = 'SMART' | 'MKT' | 'BID' | 'MID' | 'ASK';

function mapsEqual<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k) || b.get(k) !== v) return false;
  }
  return true;
}

export function useStableMap<K, V>(next: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  const ref = useRef<ReadonlyMap<K, V>>(next);
  if (!mapsEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

export function useStableMapWith<K, V>(
  next: ReadonlyMap<K, V>,
  valuesEqual: (a: V, b: V) => boolean,
): ReadonlyMap<K, V> {
  const ref = useRef<ReadonlyMap<K, V>>(next);
  const prev = ref.current;
  if (prev !== next) {
    let same = prev.size === next.size;
    if (same) {
      for (const [k, v] of prev) {
        if (!next.has(k) || !valuesEqual(v, next.get(k)!)) {
          same = false;
          break;
        }
      }
    }
    if (!same) {
      ref.current = next;
    }
  }
  return ref.current;
}

function recordsEqual(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.hasOwn(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

export function useStableRecord(
  next: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number>> | undefined {
  const ref = useRef<Readonly<Record<string, number>> | undefined>(next);
  if (!recordsEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

function arraysEqual(
  a: readonly unknown[] | undefined,
  b: readonly unknown[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function useStableArray<T extends readonly unknown[] | undefined>(next: T): T {
  const ref = useRef<T>(next);
  if (!arraysEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

function underlyingQuoteDetailsEqual(
  a: CockpitSnapshot['underlyingQuoteDetails'],
  b: CockpitSnapshot['underlyingQuoteDetails'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!isUnderlyingQuoteDetailEqual(a[k], b[k])) {
      return false;
    }
  }
  return true;
}

export function useStableUnderlyingQuoteDetails(
  next: CockpitSnapshot['underlyingQuoteDetails'],
): CockpitSnapshot['underlyingQuoteDetails'] {
  const ref = useRef<CockpitSnapshot['underlyingQuoteDetails']>(next);
  if (!underlyingQuoteDetailsEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

function marketPulseEqual(
  a: CockpitSnapshot['marketPulse'],
  b: CockpitSnapshot['marketPulse'],
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i]!.symbol !== b[i]!.symbol ||
      a[i]!.priceSubCents !== b[i]!.priceSubCents ||
      a[i]!.changePct !== b[i]!.changePct
    ) {
      return false;
    }
  }
  return true;
}

export function useStableMarketPulse(
  next: CockpitSnapshot['marketPulse'],
): CockpitSnapshot['marketPulse'] {
  const ref = useRef<CockpitSnapshot['marketPulse']>(next);
  if (!marketPulseEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

export function computeExitPrice(pos: OptionPosition, peg: ExitPeg): number {
  const exitSide = pos.positionType === 'short' ? 'buy' : 'sell';
  if (peg === 'BID') {
    const raw = pos.bidSubCents > 0 ? pos.bidSubCents : pos.markSubCents;
    return roundToTick(raw, pos.minTicks, 'nearest');
  }
  if (peg === 'ASK') {
    const raw = pos.askSubCents > 0 ? pos.askSubCents : pos.markSubCents;
    return roundToTick(raw, pos.minTicks, 'nearest');
  }
  return computeSideFavorableMidSubCents(
    exitSide,
    pos.bidSubCents,
    pos.askSubCents,
    pos.minTicks,
    pos.markSubCents,
  );
}

export function computeBuyPrice(pos: OptionPosition, peg: ExitPeg): number {
  if (peg === 'BID') {
    const raw = pos.bidSubCents > 0 ? pos.bidSubCents : pos.markSubCents;
    return roundToTick(raw, pos.minTicks, 'nearest');
  }
  if (peg === 'ASK' || peg === 'MKT') {
    const raw = pos.askSubCents > 0 ? pos.askSubCents : pos.markSubCents;
    return roundToTick(raw, pos.minTicks, 'nearest');
  }
  const mid = computeSideFavorableMidSubCents(
    'buy',
    pos.bidSubCents,
    pos.askSubCents,
    pos.minTicks,
    pos.markSubCents,
  );
  return mid > 0 ? mid : roundToTick(pos.markSubCents, pos.minTicks, 'nearest');
}

export const WATCHLIST_WIDTH_STORAGE_KEY = 'rh_cockpit_watchlist_width_px_v1';
export const DEFAULT_WATCHLIST_WIDTH_PX = 244;
export const MIN_WATCHLIST_WIDTH_PX = 160;
export const MAX_WATCHLIST_WIDTH_PX = 360;

export function clampWatchlistWidthPx(px: number): number {
  return Math.max(MIN_WATCHLIST_WIDTH_PX, Math.min(MAX_WATCHLIST_WIDTH_PX, Math.round(px)));
}

export function readSavedWatchlistWidthPx(): number {
  try {
    const raw = window.localStorage.getItem(WATCHLIST_WIDTH_STORAGE_KEY);
    if (raw !== null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampWatchlistWidthPx(parsed);
      }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_WATCHLIST_WIDTH_PX;
}

export const STUCK_LOCK_UNLOCK_MS = 10_000;
export const IMMEDIATE_UNLOCK_STATES: ReadonlySet<OrderState> = new Set([
  'RECONCILING',
  'NEEDS_MANUAL_INTERVENTION',
]);
export const FLATTEN_BLOCKING_STATES: ReadonlySet<OrderState> = new Set([
  'SUBMITTING',
  'RECONCILING',
  'NEEDS_MANUAL_INTERVENTION',
]);

export const WORKING_BROKER_STATES = WORKING_ORDER_STATE_SET;

export function isBrokerOrderWorking(o: BrokerOrder): boolean {
  return WORKING_BROKER_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0;
}

export function formatWalkStepLabel(sign: '-' | '+', deltaDollars: number): string {
  if (deltaDollars < 1) {
    return `${sign}.${Math.round(deltaDollars * 100).toString().padStart(2, '0')}`;
  }
  return `${sign}$${deltaDollars.toFixed(2)}`;
}

export function formatExitIdleLabel(
  isShort: boolean,
  qty: number | string,
  peg: ExitPeg,
): React.ReactNode {
  const verb = isShort ? 'Cover' : 'Sell';
  if (peg === 'MKT') {
    return `MKT ${qty}`;
  }
  return `${verb} ${qty}`;
}

export const PriceFlashCell = React.memo<{
  valueSubCents: number;
  contractKey: string;
  className?: string;
  prefix?: string;
}>(({ valueSubCents, contractKey, className = '', prefix = '' }) => {
  const flashRef = usePriceFlashRef(valueSubCents, contractKey);
  return (
    <span className={`relative inline-block rounded px-0.5 ${className}`}>
      <span ref={flashRef} aria-hidden="true" className="tick-flash-overlay" />
      <span className="relative z-10 font-mono-num">
        {prefix}
        {formatSubCentsPlain(valueSubCents)}
      </span>
    </span>
  );
});
PriceFlashCell.displayName = 'PriceFlashCell';

interface OcoPairModel {
  key: string;
  lte: PriceTrigger;
  gte: PriceTrigger;
  isOcoGroup: boolean;
}

function partitionPositionTriggers(triggers: readonly PriceTrigger[]): {
  pairs: OcoPairModel[];
  singles: PriceTrigger[];
} {
  const pairs: OcoPairModel[] = [];
  const usedIds = new Set<string>();

  // 1. Pair triggers sharing an explicit ocoGroupId (must share priceBasis)
  const byGroup = new Map<string, PriceTrigger[]>();
  for (const tr of triggers) {
    if (!tr.ocoGroupId) continue;
    const arr = byGroup.get(tr.ocoGroupId) ?? [];
    arr.push(tr);
    byGroup.set(tr.ocoGroupId, arr);
  }
  for (const [groupId, group] of byGroup.entries()) {
    const lte = group.find((t) => t.condition === 'LTE');
    const gte = group.find((t) => t.condition === 'GTE');
    if (
      lte &&
      gte &&
      (lte.priceBasis ?? 'UNDERLYING') === (gte.priceBasis ?? 'UNDERLYING') &&
      lte.targetUnderlyingSubCents < gte.targetUnderlyingSubCents
    ) {
      pairs.push({ key: `oco-${groupId}`, lte, gte, isOcoGroup: true });
      usedIds.add(lte.id);
      usedIds.add(gte.id);
    }
  }

  // 2. Pair single opposite-sided triggers sharing the same priceBasis into a visual range bar
  const remaining = triggers.filter((t) => !usedIds.has(t.id));
  for (const basis of ['UNDERLYING', 'OPTION_MARK'] as const) {
    const basisRem = remaining.filter((t) => (t.priceBasis ?? 'UNDERLYING') === basis);
    const remLte = basisRem.filter((t) => t.condition === 'LTE');
    const remGte = basisRem.filter((t) => t.condition === 'GTE');
    if (remLte.length === 1 && remGte.length === 1) {
      const lte = remLte[0]!;
      const gte = remGte[0]!;
      if (lte.targetUnderlyingSubCents < gte.targetUnderlyingSubCents) {
        pairs.push({
          key: `pair-${lte.id}-${gte.id}`,
          lte,
          gte,
          isOcoGroup: false,
        });
        usedIds.add(lte.id);
        usedIds.add(gte.id);
      }
    }
  }

  const singles = triggers.filter((t) => !usedIds.has(t.id));
  return { pairs, singles };
}

interface PositionTriggersRailProps {
  pos: OptionPosition;
  triggers: readonly PriceTrigger[];
  underlyingSpotSubCents: number;
  onCancel: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
}

export const PositionTriggersRail = React.memo<PositionTriggersRailProps>(
  ({ pos, triggers, underlyingSpotSubCents, onCancel }) => {
    const [cancellingIds, setCancellingIds] = useState<ReadonlySet<string>>(() => new Set());
    const cancellingRef = useRef<Set<string>>(new Set());

    const handleCancel = useCallback(
      async (e: React.MouseEvent, trigger: PriceTrigger) => {
        e.stopPropagation();
        if (cancellingRef.current.has(trigger.id)) return;
        cancellingRef.current.add(trigger.id);
        setCancellingIds(new Set(cancellingRef.current));
        try {
          await onCancel(trigger.id, e.shiftKey && Boolean(trigger.ocoGroupId));
        } finally {
          cancellingRef.current.delete(trigger.id);
          setCancellingIds(new Set(cancellingRef.current));
        }
      },
      [onCancel],
    );

    const { pairs, singles } = useMemo(() => partitionPositionTriggers(triggers), [triggers]);

    // Bullish exposure (Long Call / Short Put): LTE = SL (left), GTE = TP (right).
    // Bearish exposure (Long Put / Short Call): LTE = TP (left), GTE = SL (right).
    const bullishExposure =
      (pos.positionType === 'long' && pos.optionType === 'call') ||
      (pos.positionType === 'short' && pos.optionType === 'put');

    return (
      <div className="space-y-1" onClick={(e) => e.stopPropagation()}>
        {pairs.map((pair) => {
          const { lte, gte, isOcoGroup } = pair;
          const isOptionMarkPair = lte.priceBasis === 'OPTION_MARK';
          const lowTarget = lte.targetUnderlyingSubCents;
          const highTarget = gte.targetUnderlyingSubCents;
          const spot = isOptionMarkPair
            ? pos.markSubCents > 0
              ? pos.markSubCents
              : (lte.lastObservedUnderlyingSubCents ?? gte.lastObservedUnderlyingSubCents ?? 0)
            : underlyingSpotSubCents > 0
              ? underlyingSpotSubCents
              : (lte.lastObservedUnderlyingSubCents ?? gte.lastObservedUnderlyingSubCents ?? 0);
          const hasSpot = spot > 0;

          const rawRatio = hasSpot ? (spot - lowTarget) / (highTarget - lowTarget) : 0.5;
          const dotRatio = Math.max(0.04, Math.min(0.96, rawRatio));

          const lowDistPct = hasSpot ? ((lowTarget - spot) / spot) * 100 : null;
          const highDistPct = hasSpot ? ((highTarget - spot) / spot) * 100 : null;

          const lteIsTrail = lte.trailOffsetSubCents != null || lte.trailPercentBps != null;
          const gteIsTrail = gte.trailOffsetSubCents != null || gte.trailPercentBps != null;
          const formatTrailLegLabel = (tr: PriceTrigger) =>
            tr.trailPercentBps != null && tr.trailPercentBps > 0
              ? `TRL ${formatTrailBps(tr.trailPercentBps)}`
              : tr.trailOffsetSubCents != null && tr.trailOffsetSubCents > 0
                ? `TRL ${tr.positionType === 'short' ? '+' : '-'}$${formatSubCentsPlain(tr.trailOffsetSubCents)}`
                : 'TRL';

          const profitsOnRise = isOptionMarkPair ? pos.positionType === 'long' : bullishExposure;
          const leftLabel = lteIsTrail
            ? formatTrailLegLabel(lte)
            : profitsOnRise
              ? 'SL'
              : 'TP';
          const rightLabel = gteIsTrail
            ? formatTrailLegLabel(gte)
            : profitsOnRise
              ? 'TP'
              : 'SL';
          const leftColor = lteIsTrail
            ? 'text-[#E8C684]'
            : profitsOnRise
              ? 'text-[#D1594D]'
              : 'text-[#26A69A]';
          const rightColor = gteIsTrail
            ? 'text-[#E8C684]'
            : profitsOnRise
              ? 'text-[#26A69A]'
              : 'text-[#D1594D]';

          const anyTriggered = lte.status === 'TRIGGERED' || gte.status === 'TRIGGERED';
          const lowArmed = lte.status === 'ARMED';
          const highArmed = gte.status === 'ARMED';
          const lowBusy = cancellingIds.has(lte.id);
          const highBusy = cancellingIds.has(gte.id);

          return (
            <div
              key={pair.key}
              className={`rounded-md px-2 py-1.5 border transition-colors ${
                anyTriggered
                  ? 'bg-[#D4A14B]/[0.12] border-[#D4A14B]/45'
                  : 'bg-[#181A1E] border-[#D4A14B]/24'
              }`}
              title={`${isOptionMarkPair ? 'Option Mark' : `Spot ${pos.symbol}`} ${hasSpot ? `$${formatSubCentsPlain(spot)}` : '—'} · Exit ${lte.exitPercent}% ${lte.exitStyle}`}
            >
              {/* Top labels: SL $592.93 ×   [OCO]   TP $604.91 × */}
              <div className="flex items-center justify-between gap-1 font-mono-num text-compact leading-none">
                <div className="flex items-center gap-0.5 min-w-0">
                  <span className={`${leftColor} font-semibold truncate`}>
                    {leftLabel} ${formatSubCentsPlain(lowTarget)}
                  </span>
                  <button
                    type="button"
                    disabled={lowBusy || !lowArmed}
                    onClick={(e) => void handleCancel(e, lte)}
                    title={
                      !lowArmed
                        ? `${leftLabel} trigger already firing — cannot disarm`
                        : `Cancel trigger ${leftLabel} ${isOptionMarkPair ? 'Mark' : pos.symbol} ≤ $${formatSubCentsPlain(lowTarget)}${
                            isOcoGroup ? ' (Shift+Click cancels OCO pair)' : ''
                          }`
                    }
                    aria-label={`Cancel trigger ${leftLabel} ${pos.symbol}`}
                    className="min-w-[24px] min-h-[24px] w-6 h-6 rounded hover:bg-[#D1594D]/20 text-[#646A75] hover:text-[#DE6E62] inline-flex items-center justify-center transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>

                <span
                  title={
                    anyTriggered
                      ? 'Automated exit trigger firing'
                      : isOcoGroup
                        ? 'One-Cancels-Other bracket (Take-Profit + Stop-Loss)'
                        : 'Dual-sided Take-Profit + Stop-Loss bracket'
                  }
                  className={`px-1 py-px rounded text-2xs font-bold tracking-wider shrink-0 ${
                    anyTriggered
                      ? 'bg-[#D4A14B]/24 text-[#E8C684] animate-pulse'
                      : 'bg-[#D4A14B]/14 text-[#D4A14B]'
                  }`}
                >
                  {anyTriggered ? 'FIRING' : isOcoGroup ? 'OCO' : 'BRK'}
                </span>

                <div className="flex items-center gap-0.5 min-w-0">
                  <span className={`${rightColor} font-semibold truncate`}>
                    {rightLabel} ${formatSubCentsPlain(highTarget)}
                  </span>
                  <button
                    type="button"
                    disabled={highBusy || !highArmed}
                    onClick={(e) => void handleCancel(e, gte)}
                    title={
                      !highArmed
                        ? `${rightLabel} trigger already firing — cannot disarm`
                        : `Cancel trigger ${rightLabel} ${isOptionMarkPair ? 'Mark' : pos.symbol} ≥ $${formatSubCentsPlain(highTarget)}${
                            isOcoGroup ? ' (Shift+Click cancels OCO pair)' : ''
                          }`
                    }
                    aria-label={`Cancel trigger ${rightLabel} ${pos.symbol}`}
                    className="min-w-[24px] min-h-[24px] w-6 h-6 rounded hover:bg-[#D1594D]/20 text-[#646A75] hover:text-[#DE6E62] inline-flex items-center justify-center transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              </div>

              {/* Visual Range Progress Bar: -1.0%  ━━━━●━━━━  +1.0% */}
              <div className="mt-1.5 flex items-center gap-1.5 font-mono-num text-2xs leading-none">
                <span className={`${leftColor} opacity-85 shrink-0 tabular-nums`}>
                  {lowDistPct !== null ? `${lowDistPct >= 0 ? '+' : ''}${lowDistPct.toFixed(1)}%` : '—'}
                </span>
                <div
                  className="oco-rail-track relative flex-1 h-[4px] rounded-full"
                  style={
                    profitsOnRise
                      ? undefined
                      : {
                          background:
                            'linear-gradient(90deg, rgba(38, 166, 154, 0.36) 0%, rgba(255, 255, 255, 0.09) 50%, rgba(209, 89, 77, 0.36) 100%)',
                        }
                  }
                >
                  <span
                    aria-hidden="true"
                    className="absolute left-0 top-1/2 -translate-y-1/2 w-[2px] h-2 rounded-full bg-white/30"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute right-0 top-1/2 -translate-y-1/2 w-[2px] h-2 rounded-full bg-white/30"
                  />
                  <span
                    aria-hidden="true"
                    className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-2.5 h-2.5 rounded-full bg-[#E8EAEE] border-[1.5px] border-[#D4A14B] transition-[left] duration-200"
                    style={{ left: `${(dotRatio * 100).toFixed(1)}%` }}
                  />
                </div>
                <span className={`${rightColor} opacity-85 shrink-0 tabular-nums`}>
                  {highDistPct !== null ? `${highDistPct >= 0 ? '+' : ''}${highDistPct.toFixed(1)}%` : '—'}
                </span>
              </div>
            </div>
          );
        })}

        {singles.map((tr) => {
          const isOptionMark = tr.priceBasis === 'OPTION_MARK';
          const isTrail = tr.trailOffsetSubCents != null || tr.trailPercentBps != null;
          const spot = isOptionMark
            ? pos.markSubCents > 0
              ? pos.markSubCents
              : (tr.lastObservedUnderlyingSubCents ?? 0)
            : underlyingSpotSubCents > 0
              ? underlyingSpotSubCents
              : (tr.lastObservedUnderlyingSubCents ?? 0);
          const distPct =
            spot > 0 ? ((tr.targetUnderlyingSubCents - spot) / spot) * 100 : null;
          const condSymbol = tr.condition === 'GTE' ? '≥' : '≤';
          const isTriggered = tr.status === 'TRIGGERED';
          const isBusy = cancellingIds.has(tr.id);
          const trailTag =
            tr.trailPercentBps != null && tr.trailPercentBps > 0
              ? `TRL ${formatTrailBps(tr.trailPercentBps)}`
              : tr.trailOffsetSubCents != null && tr.trailOffsetSubCents > 0
                ? `TRL ${tr.positionType === 'short' ? '+' : '-'}$${formatSubCentsPlain(tr.trailOffsetSubCents)}`
                : null;
          const basisLabel = isOptionMark ? 'Mark' : tr.underlyingSymbol;

          return (
            <div
              key={tr.id}
              data-testid={`position-trigger-rail-${tr.id}`}
              className={`rounded-md px-2 py-1 border flex items-center justify-between gap-1 font-mono-num text-compact leading-none transition-colors ${
                isTriggered
                  ? 'bg-[#D4A14B]/[0.12] border-[#D4A14B]/45'
                  : 'bg-[#181A1E] border-[#D4A14B]/24'
              }`}
              title={`${trailTag ? `${trailTag} · ` : ''}Exit ${tr.exitPercent}% ${tr.exitStyle}${
                isTrail && tr.trailWatermarkSubCents
                  ? ` · ${tr.positionType === 'short' ? 'Low' : 'Peak'} $${formatSubCentsPlain(tr.trailWatermarkSubCents)}`
                  : ''
              }${
                tr.confirmTicks > 1 ? ` · ${tr.consecutiveHits}/${tr.confirmTicks} ticks` : ''
              }`}
            >
              <div className="flex items-center gap-1 min-w-0 truncate">
                {trailTag ? (
                  <span className="px-1 py-px rounded bg-[#D4A14B]/18 border border-[#D4A14B]/40 text-[#E8C684] text-2xs font-bold shrink-0">
                    {trailTag}
                  </span>
                ) : (
                  <span className="text-[#D4A14B] shrink-0">⚡</span>
                )}
                <span className="text-[#E8EAEE] font-semibold shrink-0">{basisLabel}</span>
                <span className="text-[#D4A14B] font-bold shrink-0">{condSymbol}</span>
                <span className="text-[#E8EAEE] font-bold shrink-0">
                  ${formatSubCentsPlain(tr.targetUnderlyingSubCents)}
                </span>
                {distPct !== null && (
                  <span
                    className={`text-2xs shrink-0 ${
                      Math.abs(distPct) <= 0.35
                        ? 'text-[#D4A14B] font-semibold'
                        : distPct >= 0
                          ? 'text-[#26A69A]/90'
                          : 'text-[#D1594D]'
                    }`}
                  >
                    {distPct >= 0 ? '+' : ''}
                    {distPct.toFixed(1)}%
                  </span>
                )}
                {isTriggered ? (
                  <span className="px-1 py-px rounded bg-[#D4A14B]/24 text-[#E8C684] text-2xs font-bold shrink-0">
                    FIRING
                  </span>
                ) : tr.ocoGroupId ? (
                  <span className="px-1 py-px rounded bg-[#D4A14B]/14 text-[#D4A14B] text-2xs font-bold shrink-0">
                    OCO
                  </span>
                ) : (
                  <span className="hidden @[310px]:inline text-[#7D8492] text-2xs shrink-0">
                    · {tr.exitStyle}
                  </span>
                )}
              </div>

              <button
                type="button"
                disabled={isBusy || tr.status !== 'ARMED'}
                onClick={(e) => void handleCancel(e, tr)}
                title={
                  tr.status !== 'ARMED'
                    ? 'Trigger already firing — cannot disarm'
                    : `Cancel trigger ${trailTag ?? basisLabel} ${condSymbol} $${formatSubCentsPlain(
                        tr.targetUnderlyingSubCents,
                      )}${tr.ocoGroupId ? ' (Shift+Click cancels OCO pair)' : ''}`
                }
                aria-label={`Cancel trigger ${trailTag ? `${trailTag} ` : isOptionMark ? 'Mark ' : ''}${tr.underlyingSymbol}`}
                className="min-w-[24px] min-h-[24px] w-6 h-6 rounded bg-white/[0.05] text-[#8F95A0] hover:bg-[#D1594D]/20 hover:text-[#DE6E62] inline-flex items-center justify-center transition-colors disabled:opacity-40 disabled:cursor-not-allowed shrink-0"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          );
        })}
      </div>
    );
  },
);
PositionTriggersRail.displayName = 'PositionTriggersRail';

interface WorkingSubRowProps {
  order: BrokerOrder;
  parentPos?: OptionPosition;
  liveQuoteFallback?: {
    bidSubCents: number;
    askSubCents: number;
    minTicks: typeof PENNY_MIN_TICKS;
    overnightMarkOnly?: boolean;
  };
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isAccountTradable: boolean;
  isContractLocked: boolean;
  isCancelling: boolean;
  pendingWalkPriceSubCents?: number;
  onWalk: (
    order: BrokerOrder,
    nextLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancel: (brokerOrderId: string) => Promise<void>;
  onSelectOrderContract: (order: BrokerOrder) => void;
  onInteractionActiveChange: (active: boolean) => void;
  indented?: boolean;
}

export const WorkingOrderSubRow = React.memo<WorkingSubRowProps>(
  ({
    order,
    parentPos,
    liveQuoteFallback,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    isAccountTradable,
    isContractLocked,
    isCancelling,
    pendingWalkPriceSubCents,
    onWalk,
    onCancel,
    onSelectOrderContract,
    onInteractionActiveChange,
    indented = true,
  }) => {
    const privacyMode = usePrivacyMode();
    const primaryLeg = order.legs[0];
    const primaryOptionId = primaryLeg?.optionId;
    const orderSymbol = (order.chainSymbol || parentPos?.symbol || '').trim();
    const handleHoverWarmOrderQuote = useCallback(() => {
      if (primaryOptionId && isLiveMode) {
        void cockpitApi.warmQuote(primaryOptionId, { source: 'hover' });
      }
    }, [primaryOptionId, isLiveMode]);
    const handleWarmOrderQuote = useCallback(() => {
      if (primaryOptionId && isLiveMode) {
        void cockpitApi.warmQuote(primaryOptionId, { source: 'intent' });
      }
    }, [primaryOptionId, isLiveMode]);
    const isSell = primaryLeg?.side === 'sell';
    const minTicks = parentPos?.minTicks ?? liveQuoteFallback?.minTicks ?? PENNY_MIN_TICKS;
    const currentLimit = order.limitPriceSubCents;
    const isWalking = pendingWalkPriceSubCents !== undefined;
    const isBusy = isCancelling || isWalking;

    // Strict live-quote check: NEVER fall back to currentLimit!
    const liveBid = parentPos?.bidSubCents ?? liveQuoteFallback?.bidSubCents ?? 0;
    const liveAsk = parentPos?.askSubCents ?? liveQuoteFallback?.askSubCents ?? 0;
    const isOvernightMarkOnly = Boolean(
      parentPos?.overnightMarkOnly ?? liveQuoteFallback?.overnightMarkOnly,
    );
    const hasLiveQuote = liveBid > 0 && liveAsk > 0 && !isOvernightMarkOnly;
    const liveMid = hasLiveQuote ? computeMidSubCents(liveBid, liveAsk, minTicks) : 0;
    const snapTouchSubCents = hasLiveQuote
      ? isSell
        ? roundToTick(liveBid, minTicks, 'down')
        : roundToTick(liveAsk, minTicks, 'up')
      : 0;

    const alreadyAtMid = hasLiveQuote && currentLimit === liveMid;
    const alreadyAtTouch = hasLiveQuote && currentLimit === snapTouchSubCents;

    const stepSmall = isSell
      ? stepPriceByTicks(currentLimit, -1, minTicks)
      : stepPriceByTicks(currentLimit, 1, minTicks);
    const stepLarge = isSell
      ? stepPriceByTicks(currentLimit, -5, minTicks)
      : stepPriceByTicks(currentLimit, 5, minTicks);

    const smallDeltaDisplay = Math.abs(stepSmall - currentLimit) / SUBCENTS_PER_DOLLAR;
    const largeDeltaDisplay = Math.abs(stepLarge - currentLimit) / SUBCENTS_PER_DOLLAR;

    const legAction: OptionAction =
      primaryLeg?.side === 'buy'
        ? primaryLeg.positionEffect === 'open'
          ? 'BTO'
          : 'BTC'
        : primaryLeg?.positionEffect === 'open'
          ? 'STO'
          : 'STC';

    const compactLegLabel =
      primaryLeg?.strikeSubCents && primaryLeg.optionType
        ? `${primaryLeg.symbol ?? order.chainSymbol} ${formatStrikeCompact(primaryLeg.strikeSubCents)}${
            primaryLeg.optionType === 'call' ? 'C' : 'P'
          }`
        : `${order.chainSymbol} (${order.legs.length}L)`;

    const fullLegLabel =
      primaryLeg?.strikeSubCents && primaryLeg.optionType && primaryLeg.expirationDate
        ? formatContractLabel({
            symbol: primaryLeg.symbol ?? order.chainSymbol,
            strikeSubCents: primaryLeg.strikeSubCents,
            optionType: primaryLeg.optionType,
            expirationDate: primaryLeg.expirationDate,
          })
        : compactLegLabel;

    const isOffHoursQueued = useMemo(() => {
      if (order.state.toLowerCase() !== 'queued') return false;
      const sym = primaryLeg?.symbol ?? order.chainSymbol;
      const exp = primaryLeg?.expirationDate;
      return resolveOptionSessionRouting({
        nowMs: Date.now(),
        symbol: sym,
        expirationDate: exp,
        settleOnOpen: parentPos?.settleOnOpen,
      }).isAllHoursQueued;
    }, [order.state, order.chainSymbol, primaryLeg?.symbol, primaryLeg?.expirationDate, parentPos?.settleOnOpen]);

    const nbboChip = useMemo(() => {
      if (order.isMultiLeg || !hasLiveQuote) return null;
      if (currentLimit === liveMid) {
        return {
          shortText: 'MID',
          fullText: 'AT MID',
          cls: 'bg-white/[0.08] text-[#F4F5F7]',
        };
      }
      if (isSell) {
        const diff = currentLimit - liveBid;
        if (diff === 0) {
          return {
            shortText: 'BID',
            fullText: 'AT BID',
            cls: 'bg-[#26A69A]/14 text-[#26A69A]',
          };
        }
        const sign = diff > 0 ? '+' : '-';
        const amt = `$${(Math.abs(diff) / SUBCENTS_PER_DOLLAR).toFixed(2)}`;
        return {
          shortText: `${sign}${amt}`,
          fullText: `${sign}${amt} ${diff > 0 ? '>' : '<'} BID`,
          cls: 'bg-white/[0.05] text-[#8F95A0]',
        };
      }
      const diff = currentLimit - liveAsk;
      if (diff === 0) {
        return {
          shortText: 'ASK',
          fullText: 'AT ASK',
          cls: 'bg-[#26A69A]/14 text-[#26A69A]',
        };
      }
      const sign = diff > 0 ? '+' : '-';
      const amt = `$${(Math.abs(diff) / SUBCENTS_PER_DOLLAR).toFixed(2)}`;
      return {
        shortText: `${sign}${amt}`,
        fullText: `${sign}${amt} ${diff > 0 ? '>' : '<'} ASK`,
        cls: 'bg-white/[0.05] text-[#9BA1AE]',
      };
    }, [hasLiveQuote, currentLimit, liveMid, isSell, liveBid, liveAsk]);

    const walkGuardReason = !isAccountTradable
      ? 'Primary account is read-only — switch to Agentic account to walk orders'
      : !isLiveMode
        ? 'Enable LIVE mode to walk orders'
        : isFrozenQuotes
          ? 'Quotes FROZEN — refresh telemetry before walking'
          : isContractLocked
            ? 'Contract locked — order transition in progress'
            : undefined;
    const orderStateLower = order.state.toLowerCase();
    const isPendingCancelState =
      orderStateLower === 'pending_cancel' ||
      orderStateLower === 'pending_cancelled' ||
      orderStateLower === 'pending_canceled' ||
      orderStateLower === 'cancelling' ||
      orderStateLower === 'canceling';
    const walkStepDisabled = Boolean(walkGuardReason) || isBusy || isPendingCancelState;
    const snapMidDisabled = walkStepDisabled || !hasLiveQuote || alreadyAtMid;
    const snapTouchDisabled = walkStepDisabled || !hasLiveQuote || alreadyAtTouch;
    // Cancel MUST NEVER be blocked by isContractLocked — server cancelOrder immediately preempts active sagas!
    const cancelDisabled = isCancelling || !isAccountTradable;
    const cancelTitle = !isAccountTradable
      ? 'Primary account is read-only — cannot cancel over MCP'
      : isPendingCancelState
        ? 'Cancel sent to Robinhood — click to re-send & sync broker status'
        : 'Cancel working order immediately (1-click, preempts active walks)';

    return (
      <div
        onMouseEnter={handleHoverWarmOrderQuote}
        className={`relative py-1.5 px-2.5 text-data bg-[#16181C] border-t border-white/[0.06] transition-opacity ${
          indented ? 'pl-5' : ''
        } ${isCancelling ? 'opacity-60' : ''}`}
      >
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute inset-y-0 ${indented ? 'left-2.5' : 'left-0'} w-[2px] ${
            isSell ? 'bg-[#D1594D]/75' : 'bg-[#E8EAEE]/55'
          }`}
        />

        {/* Compact 2-Row Layout (zero horizontal clipping at 276px; flows cleanly on wide) */}
        <div className="flex flex-col @[520px]:flex-row @[520px]:items-center @[520px]:justify-between gap-1.5">
          {/* Line 1: Action / SPREAD + Contract & Limit + NBBO Chip */}
          <div className="flex items-center justify-between gap-1.5 min-w-0">
            <div className="flex items-center gap-1 min-w-0">
              {indented && <CornerDownRight className="w-3 h-3 text-[#646A75] shrink-0" />}
              {!indented && orderSymbol && <TickerLogo symbol={orderSymbol} size={13} />}
              {order.isMultiLeg ? (
                <span className="px-1.5 py-px rounded text-2xs font-semibold bg-white/[0.09] text-[#E8EAEE] inline-flex items-center gap-1 shrink-0">
                  <Layers className="w-2.5 h-2.5 text-[#8F95A0]" /> SPREAD
                </span>
              ) : (
                <span
                  className={`px-1 py-px rounded font-mono-num text-compact font-bold shrink-0 ${
                    legAction === 'BTO' || legAction === 'BTC'
                      ? 'bg-[#26A69A]/14 text-[#26A69A]'
                      : legAction === 'STC'
                        ? 'bg-[#D1594D]/14 text-[#DE6E62]'
                        : 'hazard-stripe-short text-[#FFD1C9]'
                  }`}
                >
                  {legAction}
                </span>
              )}

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectOrderContract(order);
                }}
                title={`${fullLegLabel} — click to load chain & ticket`}
                className="font-mono-num text-[#C4C9D4] hover:text-white truncate text-left transition-colors"
              >
                {!indented && (
                  <strong className="mr-1 text-[#F4F5F7] underline decoration-white/20 hover:decoration-white/60">
                    {compactLegLabel}
                  </strong>
                )}
                <span className="text-[#F4F5F7] font-semibold">
                  {privacyMode ? PRIVACY_MASK_QTY : order.remainingQuantity}
                </span>
                {order.processedQuantity > 0 && (
                  <span className="text-[#7D8492]">
                    /{privacyMode ? PRIVACY_MASK_QTY : order.quantity}
                  </span>
                )}
                <span className="text-[#7D8492] mx-0.5">@</span>
                <strong className="text-[#F4F5F7]">${formatSubCentsPlain(currentLimit)}</strong>
              </button>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              {isOffHoursQueued && (
                <span
                  title="Queued for next GTH/RTH session open"
                  className="text-2xs uppercase tracking-wider px-1 py-px rounded bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-[#E8C684] font-mono-num font-semibold shrink-0"
                >
                  QUEUED
                </span>
              )}
              {isPendingCancelState ? (
                <span className="px-1.5 py-px rounded bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-[#E8C684] font-mono-num text-2xs font-semibold shrink-0 animate-pulse">
                  Cancelling…
                </span>
              ) : isWalking ? (
                <span className="px-1.5 py-px rounded bg-[#D4A14B]/14 text-[#D4A14B] font-mono-num text-2xs font-semibold shrink-0 animate-pulse">
                  → ${formatSubCentsPlain(pendingWalkPriceSubCents)}
                </span>
              ) : nbboChip ? (
                <span
                  title={nbboChip.fullText}
                  className={`px-1.5 py-px rounded font-mono-num text-2xs font-semibold shrink-0 ${nbboChip.cls}`}
                >
                  <span className="@[380px]:hidden">{nbboChip.shortText}</span>
                  <span className="hidden @[380px]:inline">{nbboChip.fullText}</span>
                </span>
              ) : !isOffHoursQueued ? (
                <span className="text-2xs uppercase tracking-wider px-1 py-px rounded bg-white/[0.06] text-[#9BA1AE] font-mono-num shrink-0">
                  {order.state}
                </span>
              ) : null}
            </div>
          </div>

          {/* Line 2: Adaptive Walker Controls (wrap-safe) + Isolated 1-Click Cancel */}
          <div className="flex items-start justify-between @[520px]:items-center @[520px]:justify-end gap-1.5">
            {!order.isMultiLeg ? (
              <div className="flex flex-1 min-w-0 flex-wrap items-center gap-1 @[520px]:flex-initial @[520px]:flex-nowrap">
                {isSell ? (
                  <>
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="slate"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={walkStepDisabled}
                      disabledTitle={walkGuardReason}
                      label={<span className="font-mono-num">{formatWalkStepLabel('-', largeDeltaDisplay)}</span>}
                      confirmLabel={`$${formatSubCentsPlain(stepLarge)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, stepLarge)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="slate"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={walkStepDisabled}
                      disabledTitle={walkGuardReason}
                      label={<span className="font-mono-num">{formatWalkStepLabel('-', smallDeltaDisplay)}</span>}
                      confirmLabel={`$${formatSubCentsPlain(stepSmall)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, stepSmall)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="cyan"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={snapMidDisabled}
                      disabledTitle={
                        walkGuardReason ??
                        (!hasLiveQuote
                          ? 'Live quote unavailable for this contract — load chain first'
                          : alreadyAtMid
                            ? 'Limit already at live MID'
                            : undefined)
                      }
                      label={
                        <span>
                          <span className="hidden @[360px]:inline">Snap </span>MID
                        </span>
                      }
                      confirmLabel={`MID $${formatSubCentsPlain(liveMid)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, liveMid)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="crimson"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={snapTouchDisabled}
                      disabledTitle={
                        walkGuardReason ??
                        (!hasLiveQuote
                          ? 'Live quote unavailable for this contract — load chain first'
                          : alreadyAtTouch
                            ? 'Limit already at live BID'
                            : undefined)
                      }
                      holdDurationMs={220}
                      requireHoldEvenWhenOneClick={true}
                      holdHint="Spread-crossing Snap BID always requires Hold 220ms (or 2-step in SAFE)"
                      label={
                        <span>
                          <span className="hidden @[360px]:inline">Snap </span>BID
                        </span>
                      }
                      confirmLabel={`BID $${formatSubCentsPlain(snapTouchSubCents)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, snapTouchSubCents, true)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                  </>
                ) : (
                  <>
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="slate"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={walkStepDisabled}
                      disabledTitle={walkGuardReason}
                      label={<span className="font-mono-num">{formatWalkStepLabel('+', smallDeltaDisplay)}</span>}
                      confirmLabel={`$${formatSubCentsPlain(stepSmall)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, stepSmall)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="slate"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={walkStepDisabled}
                      disabledTitle={walkGuardReason}
                      label={<span className="font-mono-num">{formatWalkStepLabel('+', largeDeltaDisplay)}</span>}
                      confirmLabel={`$${formatSubCentsPlain(stepLarge)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, stepLarge)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="cyan"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={snapMidDisabled}
                      disabledTitle={
                        walkGuardReason ??
                        (!hasLiveQuote
                          ? 'Live quote unavailable for this contract — load chain first'
                          : alreadyAtMid
                            ? 'Limit already at live MID'
                            : undefined)
                      }
                      label={
                        <span>
                          <span className="hidden @[360px]:inline">Snap </span>MID
                        </span>
                      }
                      confirmLabel={`MID $${formatSubCentsPlain(liveMid)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, liveMid)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                    <HoldConfirmButton
                      mode={safetyMode}
                      tone="emerald"
                      size="xs"
                      className="!h-[22px] !px-1.5 !text-compact"
                      disabled={snapTouchDisabled}
                      disabledTitle={
                        walkGuardReason ??
                        (!hasLiveQuote
                          ? 'Live quote unavailable for this contract — load chain first'
                          : alreadyAtTouch
                            ? 'Limit already at live ASK'
                            : undefined)
                      }
                      holdDurationMs={220}
                      requireHoldEvenWhenOneClick={true}
                      holdHint="Spread-crossing Snap ASK always requires Hold 220ms (or 2-step in SAFE)"
                      label={
                        <span>
                          <span className="hidden @[360px]:inline">Snap </span>ASK
                        </span>
                      }
                      confirmLabel={`ASK $${formatSubCentsPlain(snapTouchSubCents)}`}
                      executingLabel="…"
                      onWarmStart={handleWarmOrderQuote}
                      onExecute={() => onWalk(order, snapTouchSubCents, true)}
                      onInteractionActiveChange={onInteractionActiveChange}
                    />
                  </>
                )}
              </div>
            ) : (
              <span className="text-compact font-mono-num text-[#7D8492]">
                {order.legs.length}-leg working
              </span>
            )}

            {/* Visually Separated 1-Click Immediate Cancel (isolated stacking & shrink-0 so walker confirm never covers it) */}
            <button
              type="button"
              disabled={cancelDisabled}
              onClick={(e) => {
                e.stopPropagation();
                void onCancel(order.brokerOrderId);
              }}
              title={cancelTitle}
              className="relative z-10 h-[22px] px-1.5 rounded bg-[#D1594D]/14 border border-[#D1594D]/35 text-[#DE6E62] hover:bg-[#D1594D]/24 hover:text-white text-compact font-medium inline-flex items-center gap-0.5 transition-colors disabled:opacity-45 disabled:cursor-not-allowed shrink-0"
            >
              <X className="w-2.5 h-2.5" />
              <span>{isCancelling ? '…' : isPendingCancelState ? 'Retry' : 'Cancel'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  },
);
WorkingOrderSubRow.displayName = 'WorkingOrderSubRow';
