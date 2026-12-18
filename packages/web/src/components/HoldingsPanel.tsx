import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeMidSubCents,
  computeSideFavorableMidSubCents,
  computeSpreadBps,
  CONTRACT_LOCKING_STATES,
  formatCentsDisplay,
  getMarketSessionStatus,
  isAllHoursIndexOrderEligible,
  PENNY_MIN_TICKS,
  resolveIndexQuoteSymbol,
  roundToTick,
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionAction,
  type OptionPosition,
  type OrderState,
  type PriceTrigger,
} from '@better-robinhood/shared';
import {
  AlertTriangle,
  ArrowUpDown,
  CornerDownRight,
  Layers,
  Lock,
  Pin,
  ShieldAlert,
  Unlock,
  X,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { TickerLogo } from './TickerLogo';
import {
  formatContractLabel,
  formatDteBadge,
  formatExpNumeric,
  formatPct,
  formatStrikeCompact,
  formatSubCentsPlain,
  usePriceFlashRef,
} from '../utils/format';
import { formatTrailBps } from './tradeLadderLogic';
import { HoldConfirmButton } from './HoldConfirmButton';
import { PortfolioGreeksFooter } from './PortfolioGreeksFooter';
import {
  WatchlistPane,
  resolveUnderlyingSpotSubCents,
  type WatchlistSortMode,
} from './WatchlistPane';

const PriceTriggerPopover = React.lazy(() =>
  import('./PriceTriggerPopover').then((m) => ({ default: m.PriceTriggerPopover })),
);

export type ExitPeg = 'SMART' | 'MKT' | 'BID' | 'MID' | 'ASK';
export type HoldingsSort = 'expiry' | 'ticker' | 'pnl_dollar' | 'pnl_pct';
type HoldingsTab = 'options' | 'working' | 'equities' | 'activity';

export type RowFlashKind = 'fill' | 'submit' | 'reject';
export interface RowFlashEntry {
  kind: RowFlashKind;
  key: number;
}

export interface HoldingsPanelProps {
  snapshot: CockpitSnapshot | null;
  safetyMode: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isLiveMode: boolean;
  isSwitchingAccount?: boolean;
  activeAccountNumber?: string | null;
  isFlatteningAll?: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  selectedOptionId: string | null;
  rowFlashByOptionId: Record<string, RowFlashEntry>;
  pendingCancels: ReadonlySet<string>;
  pendingWalks: ReadonlyMap<string, number>;
  onSelectContractFromPosition: (pos: OptionPosition) => void;
  onAddToPosition: (pos: OptionPosition) => void;
  onSelectOrderContract: (order: BrokerOrder) => void;
  onQuickBuy?: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onQuickExit: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<void>;
  onFlattenAllPositions: () => Promise<void>;
  onWalkOrder: (
    order: BrokerOrder,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder: (brokerOrderId: string) => Promise<void>;
  onUnlockReconciling: (optionId: string, orderId?: string) => Promise<void>;
  onCreatePriceTrigger: (req: CreatePriceTriggerRequest) => Promise<void>;
  onCancelPriceTrigger: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onToggleTradingMode: (nextMode: 'READ_ONLY' | 'LIVE') => Promise<void>;
  onOpenChartForSymbol?: (symbol: string) => void;
  activeSymbol?: string;
  onSelectSymbol?: (symbol: string) => void;
  onAddWatchlistSymbol?: (symbol: string) => Promise<boolean | void>;
  onRemoveWatchlistSymbol?: (symbol: string) => Promise<boolean | void>;
  serverPreferences?: Record<string, unknown> | null;
  onPersistPreference?: (patch: Record<string, unknown>) => void;
}

const EMPTY_OPTIONS: OptionPosition[] = [];
const EMPTY_EQUITIES: EquityPosition[] = [];
const EMPTY_ORDERS: BrokerOrder[] = [];
const EMPTY_CHAIN_QUOTES_MAP: ReadonlyMap<
  string,
  {
    bidSubCents: number;
    askSubCents: number;
    minTicks: typeof PENNY_MIN_TICKS;
    overnightMarkOnly?: boolean;
  }
> = new Map();
const EMPTY_LOCAL: LocalOrderRecord[] = [];
const EMPTY_TRIGGERS: PriceTrigger[] = [];
const EMPTY_SPARKLINE: readonly number[] = [];

function mapsEqual<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const [k, v] of a) {
    if (!b.has(k) || b.get(k) !== v) return false;
  }
  return true;
}

function useStableMap<K, V>(next: ReadonlyMap<K, V>): ReadonlyMap<K, V> {
  const ref = useRef<ReadonlyMap<K, V>>(next);
  if (!mapsEqual(ref.current, next)) {
    ref.current = next;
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
    if (!Object.prototype.hasOwnProperty.call(b, k) || a[k] !== b[k]) return false;
  }
  return true;
}

function useStableRecord(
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

function useStableArray<T extends readonly unknown[] | undefined>(next: T): T {
  const ref = useRef<T>(next);
  if (!arraysEqual(ref.current, next)) {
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
    if (a[i]!.symbol !== b[i]!.symbol || a[i]!.priceSubCents !== b[i]!.priceSubCents) {
      return false;
    }
  }
  return true;
}

function useStableMarketPulse(
  next: CockpitSnapshot['marketPulse'],
): CockpitSnapshot['marketPulse'] {
  const ref = useRef<CockpitSnapshot['marketPulse']>(next);
  if (!marketPulseEqual(ref.current, next)) {
    ref.current = next;
  }
  return ref.current;
}

function computeExitPrice(pos: OptionPosition, peg: ExitPeg): number {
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
  );
}

function computeBuyPrice(pos: OptionPosition, peg: ExitPeg): number {
  if (peg === 'BID') {
    const raw = pos.bidSubCents > 0 ? pos.bidSubCents : pos.markSubCents;
    return roundToTick(raw, pos.minTicks, 'nearest');
  }
  if (peg === 'ASK' || peg === 'MKT') {
    const raw = pos.askSubCents > 0 ? pos.askSubCents : pos.markSubCents;
    return roundToTick(raw, pos.minTicks, 'nearest');
  }
  const mid = computeSideFavorableMidSubCents('buy', pos.bidSubCents, pos.askSubCents, pos.minTicks);
  return mid > 0 ? mid : roundToTick(pos.markSubCents, pos.minTicks, 'nearest');
}

const WATCHLIST_WIDTH_STORAGE_KEY = 'rh_cockpit_watchlist_width_px_v1';
const DEFAULT_WATCHLIST_WIDTH_PX = 216;
const MIN_WATCHLIST_WIDTH_PX = 160;
const MAX_WATCHLIST_WIDTH_PX = 360;

function clampWatchlistWidthPx(px: number): number {
  return Math.max(MIN_WATCHLIST_WIDTH_PX, Math.min(MAX_WATCHLIST_WIDTH_PX, Math.round(px)));
}

function readSavedWatchlistWidthPx(): number {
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

const STUCK_LOCK_UNLOCK_MS = 10_000;
const IMMEDIATE_UNLOCK_STATES: ReadonlySet<OrderState> = new Set([
  'RECONCILING',
  'NEEDS_MANUAL_INTERVENTION',
]);
const FLATTEN_BLOCKING_STATES: ReadonlySet<OrderState> = new Set([
  'SUBMITTING',
  'RECONCILING',
  'NEEDS_MANUAL_INTERVENTION',
]);

const WORKING_BROKER_STATES = WORKING_ORDER_STATE_SET;

function isBrokerOrderWorking(o: BrokerOrder): boolean {
  return WORKING_BROKER_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0;
}

function formatWalkStepLabel(sign: '-' | '+', deltaDollars: number): string {
  if (deltaDollars < 1) {
    return `${sign}.${Math.round(deltaDollars * 100).toString().padStart(2, '0')}`;
  }
  return `${sign}$${deltaDollars.toFixed(2)}`;
}

function formatExitIdleLabel(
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

const PriceFlashCell = React.memo<{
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

const PositionTriggersRail = React.memo<PositionTriggersRailProps>(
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

const WorkingOrderSubRow = React.memo<WorkingSubRowProps>(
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
      const settleOnOpen = parentPos?.settleOnOpen;
      const now = Date.now();
      return (
        getMarketSessionStatus(now, sym, exp, settleOnOpen).state === 'CLOSED' &&
        isAllHoursIndexOrderEligible(now, sym, exp, settleOnOpen)
      );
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

interface HoldingsContentPaneProps {
  activeTab: HoldingsTab;
  sortedPositions: readonly OptionPosition[];
  workingOrders: readonly BrokerOrder[];
  workingByOptionId: ReadonlyMap<string, BrokerOrder[]>;
  standaloneWorkingOrders: readonly BrokerOrder[];
  armedTriggersByPosKey: ReadonlyMap<string, PriceTrigger[]>;
  lockedLocalByOptionId: ReadonlyMap<string, LocalOrderRecord>;
  flattenLockedLocalByOptionId: ReadonlyMap<string, LocalOrderRecord>;
  standaloneLockedLocals: readonly LocalOrderRecord[];
  lockClockVersion: number;
  equityPositions: readonly EquityPosition[];
  activityItems: readonly LocalOrderRecord[];
  posByOptionId: ReadonlyMap<string, OptionPosition>;
  chainQuoteByOptionId: ReadonlyMap<
    string,
    {
      bidSubCents: number;
      askSubCents: number;
      minTicks: typeof PENNY_MIN_TICKS;
      overnightMarkOnly?: boolean;
    }
  >;
  triggeredUnderlyingSpotBySymbol: ReadonlyMap<string, number>;
  hasRealizedPnl: boolean;
  realizedPnlDayCents: number | null;
  realizedPnlYtdCents: number | null;
  spreadWarningBps: number;
  allowMarketOrders: boolean;
  serverNowMs: number;
  safetyMode: ExecutionSafetyMode;
  isLiveMode: boolean;
  isFrozenQuotes: boolean;
  isSwitchingAccount: boolean;
  isAccountTradable: boolean;
  isFlatteningAll: boolean;
  flatteningOptionIds?: ReadonlySet<string>;
  selectedOptionId: string | null;
  exitPeg: ExitPeg;
  rowFlashByOptionId: Record<string, RowFlashEntry>;
  pendingCancels: ReadonlySet<string>;
  pendingWalks: ReadonlyMap<string, number>;
  triggerPopoverOptionId: string | null;
  onSelectContractFromPosition: (pos: OptionPosition) => void;
  onAddToPosition: (pos: OptionPosition) => void;
  onSelectOrderContract: (order: BrokerOrder) => void;
  onQuickBuy?: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onQuickExit: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<void>;
  onWalkOrder: (
    order: BrokerOrder,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder: (brokerOrderId: string) => Promise<void>;
  onUnlockReconciling: (optionId: string, orderId?: string) => Promise<void>;
  onCancelPriceTrigger: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onOpenChartForSymbol?: (symbol: string) => void;
  onSelectSymbol?: (symbol: string) => void;
  onInteractionActiveChange: (active: boolean) => void;
  onToggleTriggerPopover: (optionId: string) => void;
}

const HoldingsContentPane = React.memo<HoldingsContentPaneProps>(
  ({
    activeTab,
    sortedPositions,
    workingOrders,
    workingByOptionId,
    standaloneWorkingOrders,
    armedTriggersByPosKey,
    lockedLocalByOptionId,
    flattenLockedLocalByOptionId,
    standaloneLockedLocals,
    lockClockVersion: _lockClockVersion,
    equityPositions,
    activityItems,
    posByOptionId,
    chainQuoteByOptionId,
    triggeredUnderlyingSpotBySymbol,
    hasRealizedPnl,
    realizedPnlDayCents,
    realizedPnlYtdCents,
    spreadWarningBps,
    allowMarketOrders,
    serverNowMs,
    safetyMode,
    isLiveMode,
    isFrozenQuotes,
    isSwitchingAccount,
    isAccountTradable,
    isFlatteningAll,
    flatteningOptionIds,
    selectedOptionId,
    exitPeg,
    rowFlashByOptionId,
    pendingCancels,
    pendingWalks,
    triggerPopoverOptionId,
    onSelectContractFromPosition,
    onAddToPosition,
    onSelectOrderContract,
    onQuickBuy,
    onQuickExit,
    onFlattenPosition,
    onWalkOrder,
    onCancelOrder,
    onUnlockReconciling,
    onCancelPriceTrigger,
    onOpenChartForSymbol,
    onSelectSymbol,
    onInteractionActiveChange,
    onToggleTriggerPopover,
  }) => {
    const privacyMode = usePrivacyMode();
    const [unlockConfirmId, setUnlockConfirmId] = useState<string | null>(null);

    const renderLockedLocalStrip = (lockedLocal: LocalOrderRecord, showContractLabel = false) => {
      const isImmediateUnlock = IMMEDIATE_UNLOCK_STATES.has(lockedLocal.state);
      const isStuckTransient =
        !isImmediateUnlock && Date.now() - lockedLocal.updatedAtMs > STUCK_LOCK_UNLOCK_MS;
      const canOfferUnlock = isImmediateUnlock || isStuckTransient;
      const defaultMsg = isImmediateUnlock
        ? 'Awaiting broker confirmation. Verify in Robinhood before unlocking.'
        : isStuckTransient
          ? 'Transition stuck (>10s). Verify in Robinhood before unlocking.'
          : 'Order transition in progress — awaiting broker…';

      return (
        <div
          key={`lock-${lockedLocal.id}`}
          className="px-2.5 py-1.5 bg-[#D4A14B]/[0.10] border-t border-[#D4A14B]/30 flex flex-wrap items-center justify-between gap-1.5 text-data"
        >
          <div className="flex items-start gap-1.5 text-[#E8C684] min-w-0 flex-1">
            <AlertTriangle className="w-3.5 h-3.5 text-[#D4A14B] shrink-0 mt-0.5" />
            <span className="leading-snug break-words">
              {showContractLabel && (
                <strong className="mr-1 text-[#E8EAEE]">{lockedLocal.contractLabel} ·</strong>
              )}
              <strong className="text-[#D4A14B]">{lockedLocal.state.replace(/_/g, ' ')}:</strong>{' '}
              {lockedLocal.rejectReason
                ? privacyMode
                  ? redactSensitiveMessage(lockedLocal.rejectReason)
                  : lockedLocal.rejectReason
                : defaultMsg}
            </span>
          </div>
          {canOfferUnlock ? (
            unlockConfirmId === lockedLocal.id ? (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setUnlockConfirmId(null)}
                  className="px-2 py-0.5 rounded bg-white/[0.08] text-[#C4C9D4] hover:text-white text-compact"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await onUnlockReconciling(lockedLocal.optionId, lockedLocal.id);
                    setUnlockConfirmId(null);
                  }}
                  className="px-2 py-0.5 rounded bg-[#D4A14B] text-[#111214] font-bold text-compact"
                >
                  Confirm Unlock
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setUnlockConfirmId(lockedLocal.id)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-[#D4A14B]/14 border border-[#D4A14B]/40 text-[#D4A14B] hover:bg-[#D4A14B]/24 font-medium text-compact shrink-0"
              >
                <Unlock className="w-3 h-3" /> Verified in RH — Unlock
              </button>
            )
          ) : (
            <span className="text-compact font-mono-num text-[#D4A14B]/85 shrink-0">In flight…</span>
          )}
        </div>
      );
    };

    return (
      <div className="@container flex-1 min-h-0 min-w-0 overflow-y-auto cockpit-scroll bg-[#141517] divide-y divide-white/[0.06]">
        {activeTab === 'options' && (
          <>
            {sortedPositions.length === 0 ? (
              isSwitchingAccount ? (
                <div className="p-6 text-center space-y-1.5">
                  <div className="inline-flex items-center gap-1.5 font-display text-xs font-semibold text-[#F4F5F7]">
                    <span className="w-1.5 h-1.5 rounded-full bg-[#D4A14B] animate-pulse" />
                    <span>Switching account…</span>
                  </div>
                  <p className="text-data text-[#7D8492] max-w-[220px] mx-auto leading-relaxed">
                    Hydrating live positions, buying power &amp; working orders.
                  </p>
                </div>
              ) : (
                <div className="p-6 text-center">
                  <div className="font-display text-xs font-semibold text-[#F4F5F7] mb-1">
                    No Open Option Positions
                  </div>
                  <p className="text-data text-[#9BA1AE] max-w-[220px] mx-auto leading-relaxed">
                    Click any Bid or Ask in the Straddle Ladder to load the Quick Order Ticket.
                  </p>
                </div>
              )
            ) : (
              sortedPositions.map((pos) => {
                const isShort = pos.positionType === 'short';
                const isSelected = pos.optionId === selectedOptionId;
                const posWorking = workingByOptionId.get(pos.optionId) ?? EMPTY_ORDERS;
                const posTriggers =
                  armedTriggersByPosKey.get(`${pos.accountNumber}:${pos.optionId}`) ?? EMPTY_TRIGGERS;
                const lockedLocal = lockedLocalByOptionId.get(pos.optionId);
                const flattenLockedLocal = flattenLockedLocalByOptionId.get(pos.optionId);
                const rowFlash = rowFlashByOptionId[pos.optionId];
                const spreadBps = computeSpreadBps(pos.bidSubCents, pos.askSubCents);
                const isWideSpread = spreadBps >= spreadWarningBps;
                const exitPriceSubCents = computeExitPrice(pos, exitPeg);
                const buyPriceSubCents = computeBuyPrice(pos, exitPeg);
                const pnlPos = pos.unrealizedPnlCents >= 0;
                const underlyingSpot =
                  posTriggers.length > 0
                    ? (triggeredUnderlyingSpotBySymbol.get(pos.symbol) ?? 0)
                    : 0;

                const partialQty =
                  pos.availableQty >= 2 ? Math.max(1, Math.floor(pos.availableQty / 2)) : 0;
                const exitTouchSubCents = isShort ? pos.askSubCents : pos.bidSubCents;
                const mktDisallowed = exitPeg === 'MKT' && !allowMarketOrders;
                const zeroTouchMkt = exitPeg === 'MKT' && exitTouchSubCents <= 0;
                const zeroTouchSmart = exitPeg === 'SMART' && exitTouchSubCents <= 0;
                const exitPegBlocked = mktDisallowed || zeroTouchMkt || zeroTouchSmart;
                const isPosFlattening =
                  isFlatteningAll || Boolean(flatteningOptionIds?.has(pos.optionId));
                const buttonsDisabled =
                  !isLiveMode ||
                  !pos.tradable ||
                  isFrozenQuotes ||
                  Boolean(lockedLocal) ||
                  isPosFlattening ||
                  exitPegBlocked;
                const flatDisabled =
                  !isLiveMode ||
                  !pos.tradable ||
                  isFrozenQuotes ||
                  Boolean(flattenLockedLocal) ||
                  isPosFlattening;
                const baseDisabledReason = isPosFlattening
                  ? 'Flatten already in progress…'
                  : !pos.tradable
                    ? 'Position held in read-only Primary account'
                    : !isLiveMode
                      ? 'Switch to LIVE mode to place exits'
                      : isFrozenQuotes
                        ? 'Quotes FROZEN — refresh before exiting'
                        : lockedLocal
                          ? `Position locked (${lockedLocal.state.replace(/_/g, ' ')})`
                          : undefined;
                const flatDisabledReason = isPosFlattening
                  ? 'Flatten already in progress…'
                  : !pos.tradable
                    ? 'Position held in read-only Primary account'
                    : !isLiveMode
                      ? 'Switch to LIVE mode to place exits'
                      : isFrozenQuotes
                        ? 'Quotes FROZEN — refresh before exiting'
                        : flattenLockedLocal
                          ? `Position locked (${flattenLockedLocal.state.replace(/_/g, ' ')})`
                          : undefined;
                const disabledReason =
                  baseDisabledReason ??
                  (mktDisallowed
                    ? 'Market orders disabled in Risk Settings'
                    : zeroTouchMkt
                      ? isShort
                        ? 'Cannot market cover with $0.00 ask — use LIMIT'
                        : 'Cannot market sell with $0.00 bid — use LIMIT'
                      : zeroTouchSmart
                        ? isShort
                          ? 'No live ask quote for SMART cover — use LIMIT'
                          : 'No live bid quote for SMART sell — use LIMIT'
                        : undefined);

                // Always-visible quick exit ladder on open positions:
                // - When all qty is working: Flatten full position only
                // - Otherwise: ascending deduplicated quantities [1, halfQty (>1), fullQty (>1)]
                //   so Sell 1 / Cover 1 is always 1 click away even on 4x+ positions
                const allQtyWorking = pos.availableQty === 0 && pos.workingCloseQty > 0;
                const usePartialAsPrimary = pos.workingCloseQty === 0 && pos.availableQty >= 2;
                const exitQuantities: number[] = [];
                if (!allQtyWorking) {
                  if (pos.availableQty >= 1) {
                    exitQuantities.push(1);
                  }
                  if (usePartialAsPrimary && partialQty > 1) {
                    exitQuantities.push(partialQty);
                  }
                  if (pos.availableQty > 1) {
                    exitQuantities.push(pos.availableQty);
                  }
                  if (exitQuantities.length === 0) {
                    exitQuantities.push(pos.availableQty);
                  }
                }
                const positionValueCents =
                  pos.marketValueCents !== 0
                    ? pos.marketValueCents
                    : Math.round(
                        ((isShort ? -1 : 1) * pos.markSubCents * pos.quantity * pos.multiplier) / 100,
                      );
                const costBasisCents = Math.round(
                  (pos.averageCostPerShareSubCents * pos.quantity * pos.multiplier) / 100,
                );

                const exitTone = isShort ? 'emerald' : 'crimson';
                const closeActionCode = isShort ? 'BTC' : 'STC';
                const posSessionNowMs = serverNowMs > 0 ? serverNowMs : Date.now();
                const posMarketSession = getMarketSessionStatus(
                  posSessionNowMs,
                  pos.symbol,
                  pos.expirationDate,
                  pos.settleOnOpen,
                );
                const isPosExtendedOrAllHours =
                  posMarketSession.state === 'EXTENDED_CURB' ||
                  (posMarketSession.state === 'CLOSED' &&
                    isAllHoursIndexOrderEligible(
                      posSessionNowMs,
                      pos.symbol,
                      pos.expirationDate,
                      pos.settleOnOpen,
                    ));
                const buyMktBlocked =
                  exitPeg === 'MKT' &&
                  (!allowMarketOrders ||
                    isPosExtendedOrAllHours ||
                    Boolean(pos.overnightMarkOnly) ||
                    pos.askSubCents <= 0);
                const buySmartBlocked = exitPeg === 'SMART' && pos.askSubCents <= 0;
                const buyPegBlocked = buyMktBlocked || buySmartBlocked;
                const buy1Disabled =
                  !isLiveMode ||
                  !pos.tradable ||
                  isFrozenQuotes ||
                  Boolean(lockedLocal) ||
                  isPosFlattening ||
                  buyPegBlocked;
                const buy1DisabledReason =
                  baseDisabledReason ??
                  (exitPeg === 'MKT' && !allowMarketOrders
                    ? 'Market orders disabled in Risk Settings'
                    : exitPeg === 'MKT' && (isPosExtendedOrAllHours || pos.overnightMarkOnly)
                      ? 'GTH / All-Hours: Market buy disabled outside RTH — switch Order peg to SMART or LMT'
                      : exitPeg === 'MKT' && pos.askSubCents <= 0
                        ? 'Cannot market buy with $0.00 ask — use LIMIT'
                        : buySmartBlocked
                          ? 'No live ask quote for SMART buy — use LIMIT'
                          : undefined);
                const buyMktBorderCls =
                  exitPeg === 'MKT' && !buy1Disabled ? '!border-[#D4A14B]/55' : '';

                return (
                  <div
                    key={pos.optionId}
                    data-testid={`holdings-option-row-${pos.optionId}`}
                    onMouseEnter={
                      isLiveMode && pos.optionId
                        ? () => {
                            void cockpitApi.warmQuote(pos.optionId, { source: 'hover' });
                          }
                        : undefined
                    }
                    className={`group relative overflow-hidden transition-colors ${
                      isSelected
                        ? 'bg-[#1B1D22] ring-1 ring-inset ring-white/[0.15]'
                        : 'bg-[#141517] hover:bg-[#1B1D22]'
                    }`}
                  >
                    {/* Execution Row Shockwave */}
                    {rowFlash && (
                      <span
                        key={rowFlash.key}
                        aria-hidden="true"
                        className={`row-shockwave row-shockwave-${rowFlash.kind}`}
                      />
                    )}

                    {/* Vertically Compact 2-Line Position Row (~46px tall) */}
                    <div
                      onClick={() => onSelectContractFromPosition(pos)}
                      className="relative px-2 py-1.5 pl-3 cursor-pointer space-y-1"
                    >
                      {/* Crisp 2px Left Semantic Accent Bar */}
                      <span
                        aria-hidden="true"
                        className={`pointer-events-none absolute inset-y-0 left-0 w-[2px] ${
                          pnlPos ? 'bg-[#26A69A]' : 'bg-[#D1594D]'
                        }`}
                      />

                      {/* Line 1: Contract + Side + DTE  |  Total $ Value · P&L $ (%) */}
                      <div className="flex flex-wrap @[420px]:flex-nowrap items-center justify-between gap-x-2 gap-y-0.5 min-w-0">
                        <div className="min-w-0 flex items-center gap-1 flex-wrap">
                          <span className="font-display font-bold text-xs leading-none text-[#E8EAEE] tracking-tight inline-flex items-center gap-1 shrink-0">
                            <TickerLogo symbol={pos.symbol} size={14} />
                            <span className="inline-flex items-baseline gap-0.5">
                              <span>{pos.symbol}</span>
                              <span className="font-mono-num">
                                {formatStrikeCompact(pos.strikeSubCents)}
                                <span
                                  className={
                                    pos.optionType === 'call' ? 'text-[#26A69A]' : 'text-[#D1594D]'
                                  }
                                >
                                  {pos.optionType === 'call' ? 'C' : 'P'}
                                </span>
                              </span>
                            </span>
                          </span>

                          {/* Exact LONG Nx / SHORT -Nx Side Badge */}
                          {isShort ? (
                            <span className="hazard-stripe-short px-1 py-px rounded font-mono-num text-2xs font-bold text-[#FFD1C9] tracking-tight shrink-0 whitespace-nowrap leading-tight">
                              SHORT {privacyMode ? PRIVACY_MASK_QTY : `-${pos.quantity}x`}
                            </span>
                          ) : (
                            <span className="px-1 py-px rounded bg-[#26A69A]/[0.12] border border-[#26A69A]/28 font-mono-num text-2xs font-semibold text-[#2EB5A8] shrink-0 whitespace-nowrap leading-tight">
                              LONG {privacyMode ? PRIVACY_MASK_QTY : `${pos.quantity}x`}
                            </span>
                          )}

                          {/* Quiet Expiry & DTE */}
                          <span
                            title={`Exp ${formatExpNumeric(pos.expirationDate)}`}
                            className="font-mono-num text-compact text-[#7D8492] inline-flex items-center gap-0.5 shrink-0 whitespace-nowrap"
                          >
                            <span className="hidden @[400px]:inline">
                              {formatExpNumeric(pos.expirationDate)} ·
                            </span>
                            {pos.dte <= 0 ? (
                              <span className="px-1 py-px rounded bg-[#D4A14B]/[0.14] text-[#D4A14B] text-2xs font-bold leading-none">
                                {formatDteBadge(pos.dte)}
                              </span>
                            ) : pos.dte === 1 ? (
                              <span>1DTE</span>
                            ) : (
                              <span>{pos.dte}d</span>
                            )}
                          </span>

                          {allQtyWorking && (
                            <span
                              title={
                                privacyMode
                                  ? 'Working close order active (Privacy Mode)'
                                  : `${pos.workingCloseQty} contract${pos.workingCloseQty === 1 ? '' : 's'} currently in a working close order`
                              }
                              className="px-1 py-px rounded bg-[#D4A14B]/[0.14] text-[#D4A14B] font-mono-num text-2xs font-semibold shrink-0 whitespace-nowrap"
                            >
                              {privacyMode ? PRIVACY_MASK_QTY : pos.workingCloseQty} Wkg
                            </span>
                          )}

                          {!pos.tradable && (
                            <span
                              title="Primary account (Read-Only)"
                              className="inline-flex items-center gap-0.5 text-compact text-[#7D8492] shrink-0"
                            >
                              <Lock className="w-2.5 h-2.5" />
                            </span>
                          )}
                        </div>

                        {/* Single-Line Total $ Value + Inline Tabular P&L $ & % */}
                        <div className="shrink-0 flex items-baseline gap-1.5 font-mono-num leading-none whitespace-nowrap">
                          <span
                            data-testid={`holdings-row-value-${pos.optionId}`}
                            title={
                              privacyMode
                                ? 'Privacy Mode active — position value and cost basis hidden'
                                : `Position Value: ${formatCentsDisplay(positionValueCents)} · Cost Basis: ${formatCentsDisplay(costBasisCents)}`
                            }
                            className="text-data font-semibold text-[#D6DAE4] bg-white/[0.045] border border-white/[0.07] rounded px-1.5 py-[2px]"
                          >
                            {privacyMode
                              ? PRIVACY_MASK_AMOUNT
                              : formatCentsDisplay(positionValueCents)}
                          </span>
                          <span
                            className={`text-xs font-bold tracking-tight ${
                              pnlPos ? 'text-[#26A69A]' : 'text-[#D1594D]'
                            }`}
                          >
                            {privacyMode
                              ? PRIVACY_MASK_AMOUNT
                              : formatCentsDisplay(pos.unrealizedPnlCents, true)}
                          </span>
                          <span
                            className={`text-compact font-semibold ${
                              pnlPos ? 'text-[#2EB5A8]/85' : 'text-[#DE6E62]/90'
                            }`}
                          >
                            {formatPct(pos.unrealizedPnlPct, true, 1)}
                          </span>
                        </div>
                      </div>

                      {/* Line 2: Compact Avg/Mark + NBBO + Greeks  |  All Execution Controls in One Row */}
                      <div className="flex flex-wrap @[760px]:flex-nowrap items-center justify-between gap-x-1.5 gap-y-1 min-w-0">
                        <div
                          className="flex items-center gap-1 text-compact text-[#7D8492] font-mono-num whitespace-nowrap overflow-hidden min-w-0"
                          title={`Avg $${formatSubCentsPlain(pos.averageCostPerShareSubCents)} · Mark $${formatSubCentsPlain(
                            pos.markSubCents,
                          )}${
                            privacyMode
                              ? ''
                              : ` · Val ${formatCentsDisplay(positionValueCents)} · Cost ${formatCentsDisplay(
                                  costBasisCents,
                                )}`
                          }${
                            pos.overnightMarkOnly
                              ? ' · GTH 15s Mark (NBBO paused)'
                              : ` · NBBO $${formatSubCentsPlain(pos.bidSubCents)} × $${formatSubCentsPlain(
                                  pos.askSubCents,
                                )}`
                          }${!pos.overnightMarkOnly && isWideSpread ? ` · Spread ${(spreadBps / 100).toFixed(1)}%` : ''}${
                            pos.delta != null ? ` · Δ ${pos.delta.toFixed(2)}` : ''
                          }${pos.theta != null ? ` · θ ${pos.theta.toFixed(2)}` : ''}`}
                        >
                          <span>
                            Avg{' '}
                            <span className="text-[#9BA1AE]">
                              ${formatSubCentsPlain(pos.averageCostPerShareSubCents)}
                            </span>
                          </span>
                          <span className="text-white/15">·</span>
                          <span>
                            Mark{' '}
                            <PriceFlashCell
                              valueSubCents={pos.markSubCents}
                              contractKey={`${pos.optionId}:mark`}
                              prefix="$"
                              className="text-[#D1D5DB] font-semibold"
                            />
                          </span>
                          {pos.overnightMarkOnly ? (
                            <span
                              title="Live 15s overnight mark via Robinhood 24/5 feed (Robinhood MCP option bid/ask pauses outside RTH)"
                              className="hidden @[440px]:inline-flex items-center px-1 py-px rounded-[3px] bg-[#26A69A]/12 border border-[#26A69A]/28 text-2xs font-semibold text-[#64CFC4] shrink-0"
                            >
                              GTH 15s
                            </span>
                          ) : (
                            <span className="hidden @[440px]:inline-flex items-center gap-0.5 text-compact">
                              <span className="text-white/15 mx-0.5">·</span>
                              <PriceFlashCell
                                valueSubCents={pos.bidSubCents}
                                contractKey={`${pos.optionId}:bid`}
                                className="text-[#26A69A]/85"
                              />
                              <span className="text-[#646A75]">×</span>
                              <PriceFlashCell
                                valueSubCents={pos.askSubCents}
                                contractKey={`${pos.optionId}:ask`}
                                className="text-[#D1594D]/85"
                              />
                            </span>
                          )}
                          {isWideSpread && (
                            <span
                              title={`Wide bid-ask spread ${(spreadBps / 100).toFixed(1)}%`}
                              className="text-2xs text-[#D4A14B] font-semibold shrink-0"
                            >
                              {(spreadBps / 100).toFixed(1)}%
                            </span>
                          )}
                          {(pos.delta != null || pos.theta != null) && (
                            <span className="hidden @[560px]:inline-flex items-center gap-1 text-compact text-[#6E7584] group-hover:text-[#9BA1AE] transition-colors">
                              <span className="text-white/15">·</span>
                              {pos.delta != null && (
                                <span>
                                  Δ <span className="text-[#9BA1AE]">{pos.delta.toFixed(2)}</span>
                                </span>
                              )}
                              {pos.theta != null && (
                                <span>
                                  θ <span className="text-[#9BA1AE]">{pos.theta.toFixed(2)}</span>
                                </span>
                              )}
                            </span>
                          )}
                        </div>

                        <div
                          className="flex flex-wrap items-center justify-end gap-0.5 @[440px]:gap-1 ml-auto shrink-0 max-w-full"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {!pos.tradable ? (
                            <span className="text-compact text-[#7D8492] font-mono-num px-1">
                              Locked
                            </span>
                          ) : (
                            <>
                              {/* Automated Take-Profit / Stop-Loss Exit Trigger Button */}
                              <button
                                type="button"
                                onClick={() => onToggleTriggerPopover(pos.optionId)}
                                title="Set automated Take-Profit, Stop-Loss, or Trailing Stop (% / $)"
                                aria-label={`Set underlying price trigger for ${pos.symbol}`}
                                className={`h-[20px] px-1.5 rounded border font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors shrink-0 ${
                                  triggerPopoverOptionId === pos.optionId
                                    ? 'bg-[#D4A14B]/24 border-[#D4A14B]/55 text-[#D4A14B]'
                                    : posTriggers.length > 0
                                      ? 'bg-[#D4A14B]/14 border-[#D4A14B]/40 text-[#D4A14B] hover:bg-[#D4A14B]/22'
                                      : 'bg-white/[0.03] border-white/[0.08] text-[#8F95A0] group-hover:text-[#E8EAEE] hover:!text-[#D4A14B] hover:!border-[#D4A14B]/45 hover:!bg-[#D4A14B]/10'
                                }`}
                              >
                                {posTriggers.length > 0 ? `TP/SL ${posTriggers.length}` : 'TP/SL'}
                              </button>

                              {/* Quick Scale-In Buy 1 on LONG positions (uses selected Order peg; MKT opening always enforces Hold 220ms) */}
                              {!isShort && onQuickBuy && (
                                <HoldConfirmButton
                                  mode={safetyMode}
                                  tone="emerald"
                                  size="xs"
                                  className={`!h-[20px] !px-1.5 font-mono-num !text-compact font-semibold ${buyMktBorderCls}`}
                                  disabled={buy1Disabled}
                                  disabledTitle={buy1DisabledReason}
                                  idleTitle={`Buy to open +1 contract using ${exitPeg} order mode`}
                                  holdDurationMs={exitPeg === 'MKT' ? 220 : 160}
                                  requireHoldEvenWhenOneClick={exitPeg === 'MKT'}
                                  label={exitPeg === 'MKT' ? 'Buy 1 MKT' : 'Buy 1'}
                                  confirmLabel={
                                    exitPeg === 'MKT'
                                      ? 'MKT BTO 1'
                                      : exitPeg === 'SMART'
                                        ? 'SMART BTO 1'
                                        : `BTO 1 @ $${formatSubCentsPlain(buyPriceSubCents)}`
                                  }
                                  executingLabel="Routing…"
                                  onWarmStart={() =>
                                    void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                  }
                                  onExecute={() => onQuickBuy(pos, 1, exitPeg)}
                                  onInteractionActiveChange={onInteractionActiveChange}
                                  dataTestId={`holdings-row-buy1-${pos.optionId}`}
                                />
                              )}

                              {/* Single-unit + Half Trim + Full Exit + Flatten */}
                              {allQtyWorking ? (
                                <HoldConfirmButton
                                  mode={safetyMode}
                                  tone="crimson"
                                  size="xs"
                                  className="!h-[20px] !px-1.5 font-mono-num !text-compact font-bold"
                                  disabled={flatDisabled}
                                  disabledTitle={flatDisabledReason}
                                  idleTitle={
                                    privacyMode
                                      ? 'Cancel working orders & armed TP/SL triggers, then close entire position'
                                      : `Cancel working orders & armed TP/SL triggers, then close all ${pos.quantity} contracts`
                                  }
                                  holdDurationMs={isShort ? 220 : 160}
                                  requireHoldEvenWhenOneClick={isShort}
                                  label="Flatten"
                                  confirmLabel={`FLATTEN ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}`}
                                  executingLabel="Flattening…"
                                  onWarmStart={() =>
                                    void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                  }
                                  onExecute={() => onFlattenPosition(pos)}
                                  onInteractionActiveChange={onInteractionActiveChange}
                                  dataTestId={`holdings-row-flatten-${pos.optionId}`}
                                />
                              ) : (
                                <>
                                  {exitQuantities.map((exitQty, idx) => {
                                    const isPrimaryExitBtn = idx === 0;
                                    const isFullExitBtn =
                                      exitQty === pos.availableQty && exitQuantities.length > 1;
                                    const isHalfExitBtn =
                                      usePartialAsPrimary &&
                                      exitQty === partialQty &&
                                      exitQty !== pos.availableQty &&
                                      exitQty !== 1;
                                    const privacyExitDisplay = isFullExitBtn
                                      ? 'All'
                                      : isHalfExitBtn
                                        ? '50%'
                                        : exitQty === 1
                                          ? '1'
                                          : PRIVACY_MASK_QTY;
                                    const confirmQtyLabel = privacyMode
                                      ? privacyExitDisplay.toUpperCase()
                                      : String(exitQty);
                                    const exitBtnDisabled =
                                      buttonsDisabled || exitQty <= 0 || exitQty > pos.availableQty;
                                    const btnMktBorderCls =
                                      exitPeg === 'MKT' && !exitBtnDisabled
                                        ? '!border-[#D4A14B]/55'
                                        : '';
                                    const exitBtnDisabledTitle =
                                      disabledReason ??
                                      (exitQty <= 0
                                        ? 'No unencumbered contracts available to close'
                                        : undefined);
                                    return (
                                      <HoldConfirmButton
                                        key={exitQty}
                                        mode={safetyMode}
                                        tone={isPrimaryExitBtn ? exitTone : 'slate'}
                                        size="xs"
                                        className={
                                          isPrimaryExitBtn
                                            ? `!h-[20px] !px-1.5 font-mono-num !text-compact font-semibold ${btnMktBorderCls}`
                                            : `!h-[20px] !px-1.5 font-mono-num !text-compact ${
                                                isShort
                                                  ? 'group-hover:!border-[#26A69A]/40 group-hover:!text-[#2EB5A8]'
                                                  : 'group-hover:!border-[#D1594D]/40 group-hover:!text-[#DE6E62]'
                                              } ${btnMktBorderCls}`
                                        }
                                        disabled={exitBtnDisabled}
                                        disabledTitle={exitBtnDisabledTitle}
                                        idleTitle={
                                          privacyMode
                                            ? isFullExitBtn
                                              ? `${isShort ? 'Buy to close' : 'Sell to close'} all available contracts using ${exitPeg} exit mode`
                                              : isHalfExitBtn
                                                ? `${isShort ? 'Buy to close' : 'Sell to close'} 50% of available contracts using ${exitPeg} exit mode`
                                                : exitQty === 1
                                                  ? `${isShort ? 'Buy to close' : 'Sell to close'} 1 contract using ${exitPeg} exit mode`
                                                  : `${isShort ? 'Buy to close' : 'Sell to close'} ${PRIVACY_MASK_QTY} contracts using ${exitPeg} exit mode`
                                            : isFullExitBtn
                                              ? `${isShort ? 'Buy to close' : 'Sell to close'} all ${exitQty} available contracts using ${exitPeg} exit mode`
                                              : `${isShort ? 'Buy to close' : 'Sell to close'} ${exitQty} contract${exitQty === 1 ? '' : 's'} using ${exitPeg} exit mode`
                                        }
                                        label={formatExitIdleLabel(
                                          isShort,
                                          privacyMode ? privacyExitDisplay : exitQty,
                                          exitPeg,
                                        )}
                                        confirmLabel={
                                          exitPeg === 'MKT'
                                            ? `MKT ${closeActionCode} ${confirmQtyLabel}`
                                            : exitPeg === 'SMART'
                                              ? `SMART ${closeActionCode} ${confirmQtyLabel}`
                                              : `${closeActionCode} ${confirmQtyLabel} @ $${formatSubCentsPlain(
                                                  exitPriceSubCents,
                                                )}`
                                        }
                                        executingLabel="Routing…"
                                        onWarmStart={() =>
                                          void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                        }
                                        onExecute={() => onQuickExit(pos, exitQty, exitPeg)}
                                        onInteractionActiveChange={onInteractionActiveChange}
                                        dataTestId={
                                          exitQty === 1
                                            ? `holdings-row-${isShort ? 'cover1' : 'sell1'}-${pos.optionId}`
                                            : undefined
                                        }
                                      />
                                    );
                                  })}
                                  <HoldConfirmButton
                                    mode={safetyMode}
                                    tone="crimson"
                                    size="xs"
                                    className="!h-[20px] !px-1.5 font-mono-num !text-compact font-bold"
                                    disabled={flatDisabled}
                                    disabledTitle={flatDisabledReason}
                                    idleTitle={
                                      privacyMode
                                        ? 'Cancel working orders & armed TP/SL triggers, then close entire position (1 tick past touch)'
                                        : `Cancel working orders & armed TP/SL triggers, then close all ${pos.quantity} contracts (1 tick past touch)`
                                    }
                                    holdDurationMs={isShort ? 220 : 160}
                                    requireHoldEvenWhenOneClick={isShort}
                                    label="Flatten"
                                    confirmLabel={`FLATTEN ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}`}
                                    executingLabel="Flattening…"
                                    onWarmStart={() =>
                                      void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                    }
                                    onExecute={() => onFlattenPosition(pos)}
                                    onInteractionActiveChange={onInteractionActiveChange}
                                    dataTestId={`holdings-row-flatten-${pos.optionId}`}
                                  />
                                </>
                              )}

                              <button
                                type="button"
                                onClick={() => onAddToPosition(pos)}
                                title={`Scale in / add to ${pos.symbol} (${isShort ? 'STO' : 'BTO'} in Quick Ticket)`}
                                aria-label={`Add to ${pos.symbol} position`}
                                className="h-[20px] px-1.5 rounded bg-white/[0.04] hover:bg-[#26A69A]/16 text-[#8F95A0] hover:text-[#2EB5A8] font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors shrink-0"
                              >
                                +Add
                              </button>
                            </>
                          )}

                          {onOpenChartForSymbol && (
                            <button
                              type="button"
                              onClick={() => {
                                onSelectContractFromPosition(pos);
                                onOpenChartForSymbol(pos.symbol);
                              }}
                              title={`Focus ${pos.symbol} underlying & contract chart`}
                              aria-label={`Open chart for ${pos.symbol}`}
                              className="h-[20px] px-1.5 rounded bg-white/[0.04] hover:bg-white/[0.12] text-[#9BA1AE] hover:text-white font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors shrink-0"
                            >
                              Chart
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Signature Visual OCO / Underlying Trigger Progress Rail */}
                      {posTriggers.length > 0 && (
                        <PositionTriggersRail
                          pos={pos}
                          triggers={posTriggers}
                          underlyingSpotSubCents={underlyingSpot}
                          onCancel={onCancelPriceTrigger}
                        />
                      )}
                    </div>

                    {/* Amber Contract-Locking / Reconciling / Stuck Order Strip */}
                    {lockedLocal && renderLockedLocalStrip(lockedLocal)}

                    {/* Pinned Working-Order Sub-Rows (└─) directly beneath parent holding */}
                    {posWorking.map((wo) => (
                      <WorkingOrderSubRow
                        key={wo.brokerOrderId}
                        order={wo}
                        parentPos={pos}
                        safetyMode={safetyMode}
                        isLiveMode={isLiveMode}
                        isFrozenQuotes={isFrozenQuotes}
                        isAccountTradable={isAccountTradable && pos.tradable}
                        isContractLocked={Boolean(lockedLocal)}
                        isCancelling={pendingCancels.has(wo.brokerOrderId)}
                        pendingWalkPriceSubCents={pendingWalks.get(wo.brokerOrderId)}
                        onWalk={onWalkOrder}
                        onCancel={onCancelOrder}
                        onSelectOrderContract={onSelectOrderContract}
                        onInteractionActiveChange={onInteractionActiveChange}
                        indented={true}
                      />
                    ))}
                  </div>
                );
              })
            )}

            {/* Standalone Stuck / Reconciling Opening Orders (no open position row yet) */}
            {standaloneLockedLocals.length > 0 && (
              <div>
                {standaloneLockedLocals.map((lo) => renderLockedLocalStrip(lo, true))}
              </div>
            )}

            {/* Standalone Working Entry & Multi-Leg Orders Strip */}
            {standaloneWorkingOrders.length > 0 && (
              <div className="bg-[#121316] border-t border-white/[0.08]">
                <div className="px-2.5 py-1.5 text-compact uppercase tracking-wider text-[#9BA1AE] font-semibold flex items-center justify-between gap-2">
                  <span className="truncate">
                    Working Entry &amp; Multi-Leg ({standaloneWorkingOrders.length})
                  </span>
                  <span className="hidden @[380px]:inline text-[#6E7584] normal-case font-normal shrink-0">
                    1-click cancel
                  </span>
                </div>
                {standaloneWorkingOrders.map((wo) => {
                  const legOptId = wo.legs[0]?.optionId;
                  return (
                    <WorkingOrderSubRow
                      key={wo.brokerOrderId}
                      order={wo}
                      liveQuoteFallback={
                        legOptId ? chainQuoteByOptionId.get(legOptId) : undefined
                      }
                      safetyMode={safetyMode}
                      isLiveMode={isLiveMode}
                      isFrozenQuotes={isFrozenQuotes}
                      isAccountTradable={isAccountTradable}
                      isContractLocked={Boolean(legOptId && lockedLocalByOptionId.has(legOptId))}
                      isCancelling={pendingCancels.has(wo.brokerOrderId)}
                      pendingWalkPriceSubCents={pendingWalks.get(wo.brokerOrderId)}
                      onWalk={onWalkOrder}
                      onCancel={onCancelOrder}
                      onSelectOrderContract={onSelectOrderContract}
                      onInteractionActiveChange={onInteractionActiveChange}
                      indented={false}
                    />
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* Working Orders Full Tab */}
        {activeTab === 'working' && (
          <div>
            {workingOrders.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#7D8492]">
                No active working option orders.
              </div>
            ) : (
              workingOrders.map((wo) => {
                const legOptId = wo.legs[0]?.optionId;
                const parentPos = legOptId ? posByOptionId.get(legOptId) : undefined;
                return (
                  <WorkingOrderSubRow
                    key={wo.brokerOrderId}
                    order={wo}
                    parentPos={parentPos}
                    liveQuoteFallback={
                      legOptId ? chainQuoteByOptionId.get(legOptId) : undefined
                    }
                    safetyMode={safetyMode}
                    isLiveMode={isLiveMode}
                    isFrozenQuotes={isFrozenQuotes}
                    isAccountTradable={isAccountTradable && (parentPos ? parentPos.tradable : true)}
                    isContractLocked={Boolean(legOptId && lockedLocalByOptionId.has(legOptId))}
                    isCancelling={pendingCancels.has(wo.brokerOrderId)}
                    pendingWalkPriceSubCents={pendingWalks.get(wo.brokerOrderId)}
                    onWalk={onWalkOrder}
                    onCancel={onCancelOrder}
                    onSelectOrderContract={onSelectOrderContract}
                    onInteractionActiveChange={onInteractionActiveChange}
                    indented={false}
                  />
                );
              })
            )}
          </div>
        )}

        {/* Equities Overview Tab (Slim-rail friendly 2-line rows that scale cleanly to wide) */}
        {activeTab === 'equities' && (
          <div className="divide-y divide-white/[0.055]">
            {equityPositions.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#7D8492]">
                No stock / ETF positions reported on this account.
              </div>
            ) : (
              equityPositions.map((eq) => {
                const up = eq.totalPnlCents >= 0;
                return (
                  <div
                    key={`${eq.accountNumber}-${eq.symbol}`}
                    onClick={() => onSelectSymbol?.(eq.symbol)}
                    className={`px-2 py-1.5 hover:bg-[#1B1D22] transition-colors space-y-0.5 ${
                      onSelectSymbol ? 'cursor-pointer' : ''
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <TickerLogo symbol={eq.symbol} size={16} />
                        <span className="font-display font-bold text-xs text-[#E8EAEE]">
                          {eq.symbol}
                        </span>
                        <span className="font-mono-num text-compact text-[#8F95A0]">
                          {privacyMode
                            ? `${PRIVACY_MASK_QTY} sh`
                            : `${eq.quantity.toLocaleString('en-US', { maximumFractionDigits: 4 })} sh`}
                        </span>
                        {!eq.tradable && (
                          <span
                            title="Held in read-only Primary account"
                            className="text-2xs text-[#646A75]"
                          >
                            Read-Only
                          </span>
                        )}
                      </div>
                      <div
                        className={`font-mono-num text-xs font-semibold shrink-0 ${
                          up ? 'text-[#26A69A]' : 'text-[#D1594D]'
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatCentsDisplay(eq.totalPnlCents, true)}{' '}
                        <span className="text-compact">
                          ({formatPct(eq.totalPnlPct, true, 1)})
                        </span>
                      </div>
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono-num text-compact text-[#7D8492]">
                      <span>
                        Avg <span className="text-[#9BA1AE]">${formatSubCentsPlain(eq.averageCostSubCents)}</span>
                        {' · '}Last <span className="text-[#D1D5DB]">${formatSubCentsPlain(eq.lastPriceSubCents)}</span>
                      </span>
                      <span className="text-[#9BA1AE] shrink-0">
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : formatCentsDisplay(eq.marketValueCents)}
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {/* Activity Timeline Tab (Zero overflow at 276px) + Live Realized P&L Summary */}
        {activeTab === 'activity' && (
          <div className="divide-y divide-white/[0.055]">
            {hasRealizedPnl && (
              <div className="px-2.5 py-2 bg-[#121316] grid grid-cols-2 gap-2 font-mono-num">
                <div>
                  <div className="text-2xs uppercase tracking-wider text-[#646A75] font-semibold">
                    Realized Today
                  </div>
                  <div
                    className={`text-xs font-bold ${
                      (realizedPnlDayCents ?? 0) >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'
                    }`}
                  >
                    {realizedPnlDayCents !== null
                      ? privacyMode
                        ? PRIVACY_MASK_AMOUNT
                        : formatCentsDisplay(realizedPnlDayCents, true)
                      : '—'}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-2xs uppercase tracking-wider text-[#646A75] font-semibold">
                    Realized YTD
                  </div>
                  <div
                    className={`text-xs font-bold ${
                      (realizedPnlYtdCents ?? 0) >= 0 ? 'text-[#26A69A]' : 'text-[#D1594D]'
                    }`}
                  >
                    {realizedPnlYtdCents !== null
                      ? privacyMode
                        ? PRIVACY_MASK_AMOUNT
                        : formatCentsDisplay(realizedPnlYtdCents, true)
                      : '—'}
                  </div>
                </div>
              </div>
            )}
            {activityItems.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#7D8492]">
                No session order activity recorded yet.
              </div>
            ) : (
              activityItems.map((item) => {
                const activitySymbol = (
                  posByOptionId.get(item.optionId)?.symbol ||
                  item.contractLabel.trim().match(/^([A-Z]{1,6}(?:\.[A-Z])?)\b/i)?.[1] ||
                  ''
                ).trim();
                const stateTone =
                  item.state === 'FILLED'
                    ? 'bg-[#26A69A]/14 text-[#2EB5A8]'
                    : item.state === 'REJECTED' || item.state === 'GUARD_REJECTED'
                      ? 'bg-[#D1594D]/14 text-[#DE6E62]'
                      : item.state === 'CANCELLED'
                        ? 'bg-white/[0.06] text-[#8F95A0]'
                        : CONTRACT_LOCKING_STATES.has(item.state)
                          ? 'bg-[#D4A14B]/16 text-[#D4A14B]'
                          : 'bg-white/[0.08] text-[#E8EAEE]';
                return (
                  <div
                    key={item.id}
                    className="px-2.5 py-2 hover:bg-[#1B1D22] transition-colors space-y-1 text-data"
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5 min-w-0">
                        {activitySymbol && <TickerLogo symbol={activitySymbol} size={13} />}
                        <span className="font-mono-num text-compact font-bold text-[#9BA1AE] shrink-0">
                          {item.action}
                        </span>
                        <span className="font-display font-semibold text-[#F4F5F7] truncate">
                          {item.contractLabel}
                        </span>
                      </div>
                      <span
                        className={`px-1.5 py-px rounded font-mono-num text-compact font-semibold shrink-0 ${stateTone}`}
                      >
                        {item.state}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 font-mono-num text-compact text-[#7D8492]">
                      <span>
                        {privacyMode
                          ? `${PRIVACY_MASK_QTY}/${PRIVACY_MASK_QTY}`
                          : `${item.filledQuantity}/${item.quantity}`}{' '}
                        @ ${formatSubCentsPlain(item.limitPriceSubCents)}
                      </span>
                      <span className="shrink-0">
                        {new Date(item.updatedAtMs).toLocaleTimeString([], {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                    </div>
                    {item.rejectReason && (
                      <div className="text-compact text-[#DE6E62] flex items-start gap-1">
                        <ShieldAlert className="w-3 h-3 shrink-0 mt-0.5" />
                        <span className="break-words">
                          {privacyMode
                            ? redactSensitiveMessage(item.rejectReason)
                            : item.rejectReason}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    );
  },
);
HoldingsContentPane.displayName = 'HoldingsContentPane';

export const HoldingsPanel = React.memo<HoldingsPanelProps>(
  ({
    snapshot,
    safetyMode,
    isFrozenQuotes,
    isLiveMode,
    isSwitchingAccount = false,
    activeAccountNumber: activeAccountNumberProp,
    isFlatteningAll = false,
    flatteningOptionIds,
    selectedOptionId,
    rowFlashByOptionId,
    pendingCancels,
    pendingWalks,
    onSelectContractFromPosition,
    onAddToPosition,
    onSelectOrderContract,
    onQuickBuy,
    onQuickExit,
    onFlattenPosition,
    onFlattenAllPositions,
    onWalkOrder,
    onCancelOrder,
    onUnlockReconciling,
    onCreatePriceTrigger,
    onCancelPriceTrigger,
    onToggleTradingMode,
    onOpenChartForSymbol,
    activeSymbol,
    onSelectSymbol,
    onAddWatchlistSymbol,
    onRemoveWatchlistSymbol,
    serverPreferences,
    onPersistPreference,
  }) => {
    const [activeTab, setActiveTab] = useState<HoldingsTab>('options');
    const [exitPeg, setExitPeg] = useState<ExitPeg>('SMART');
    const [sortBy, setSortBy] = useState<HoldingsSort>('expiry');
    const [isHoveringZone, setIsHoveringZone] = useState(false);
    const [activeInteractionCount, setActiveInteractionCount] = useState(0);
    const [triggerPopoverOptionId, setTriggerPopoverOptionId] = useState<string | null>(null);
    const [confirmEnableLive, setConfirmEnableLive] = useState(false);
    const [watchlistWidthPx, setWatchlistWidthPx] = useState<number>(readSavedWatchlistWidthPx);
    const [watchlistExpandedForSplitter, setWatchlistExpandedForSplitter] = useState(true);
    const [isDraggingWatchlistWidth, setIsDraggingWatchlistWidth] = useState(false);

    const watchlistWidthRef = useRef(watchlistWidthPx);
    watchlistWidthRef.current = watchlistWidthPx;
    const watchlistDragCleanupRef = useRef<(() => void) | null>(null);

    useEffect(() => {
      return () => {
        watchlistDragCleanupRef.current?.();
      };
    }, []);

    const persistWatchlistWidthPx = useCallback((nextPx: number) => {
      const clamped = clampWatchlistWidthPx(nextPx);
      setWatchlistWidthPx(clamped);
      try {
        window.localStorage.setItem(WATCHLIST_WIDTH_STORAGE_KEY, String(clamped));
      } catch {
        // ignore storage errors
      }
    }, []);

    const handleStartWatchlistResize = useCallback(
      (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.button !== 0) return;
        e.preventDefault();
        watchlistDragCleanupRef.current?.();
        const startX = e.clientX;
        const startWidth = watchlistWidthRef.current;
        setIsDraggingWatchlistWidth(true);
        document.body.style.cursor = 'col-resize';
        document.body.style.userSelect = 'none';

        let latestWidth = startWidth;
        const onMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          // Watchlist sits on the right: dragging left (dx < 0) widens Watchlist
          latestWidth = clampWatchlistWidthPx(startWidth - dx);
          setWatchlistWidthPx(latestWidth);
        };
        const cleanup = (persist: boolean) => {
          watchlistDragCleanupRef.current = null;
          setIsDraggingWatchlistWidth(false);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onEnd);
          window.removeEventListener('pointercancel', onEnd);
          if (persist) {
            persistWatchlistWidthPx(latestWidth);
          }
        };
        const onEnd = () => cleanup(true);
        watchlistDragCleanupRef.current = () => cleanup(false);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onEnd);
        window.addEventListener('pointercancel', onEnd);
      },
      [persistWatchlistWidthPx],
    );

    const handleResetWatchlistWidth = useCallback(() => {
      persistWatchlistWidthPx(DEFAULT_WATCHLIST_WIDTH_PX);
    }, [persistWatchlistWidthPx]);

    const handleWatchlistResizeKeyDown = useCallback(
      (e: React.KeyboardEvent<HTMLDivElement>) => {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          persistWatchlistWidthPx(watchlistWidthRef.current + 12);
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          persistWatchlistWidthPx(watchlistWidthRef.current - 12);
        } else if (e.key === 'Home') {
          e.preventDefault();
          persistWatchlistWidthPx(MIN_WATCHLIST_WIDTH_PX);
        } else if (e.key === 'End') {
          e.preventDefault();
          persistWatchlistWidthPx(MAX_WATCHLIST_WIDTH_PX);
        }
      },
      [persistWatchlistWidthPx],
    );

    const hydratedPrefsRef = useRef<boolean>(false);
    const dirtyPrefKeysRef = useRef<Set<string>>(new Set());

    // Hydrate Holdings preferences once when serverPreferences arrive
    useEffect(() => {
      if (!serverPreferences) {
        hydratedPrefsRef.current = false;
        return;
      }
      if (hydratedPrefsRef.current) return;
      hydratedPrefsRef.current = true;
      const dirty = dirtyPrefKeysRef.current;

      const rawHoldingsSort = serverPreferences.holdingsSort;
      if (
        !dirty.has('holdingsSort') &&
        (rawHoldingsSort === 'expiry' ||
          rawHoldingsSort === 'ticker' ||
          rawHoldingsSort === 'pnl_dollar' ||
          rawHoldingsSort === 'pnl_pct')
      ) {
        pinnedOrderRef.current = [];
        setSortBy(rawHoldingsSort);
      }

      const rawExitPeg = serverPreferences.exitPeg;
      if (
        !dirty.has('exitPeg') &&
        (rawExitPeg === 'SMART' ||
          rawExitPeg === 'MKT' ||
          rawExitPeg === 'BID' ||
          rawExitPeg === 'MID' ||
          rawExitPeg === 'ASK')
      ) {
        setExitPeg(rawExitPeg);
      }
    }, [serverPreferences]);

    // Hover-Freeze Anti-Misclick Guard: preserve row order snapshot while hovered or confirming/holding!
    const pinnedOrderRef = useRef<string[]>([]);

    const isDynamicSort = sortBy === 'pnl_dollar' || sortBy === 'pnl_pct';

    useEffect(() => {
      if (isLiveMode) setConfirmEnableLive(false);
    }, [isLiveMode]);

    useEffect(() => {
      if (!confirmEnableLive) return;
      const t = setTimeout(() => setConfirmEnableLive(false), 6_000);
      return () => clearTimeout(t);
    }, [confirmEnableLive]);

    useEffect(() => {
      if (!triggerPopoverOptionId) return;
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') setTriggerPopoverOptionId(null);
      };
      window.addEventListener('keydown', onKey);
      return () => window.removeEventListener('keydown', onKey);
    }, [triggerPopoverOptionId]);

    const handleInteractionActiveChange = useCallback((active: boolean) => {
      setActiveInteractionCount((c) => Math.max(0, c + (active ? 1 : -1)));
    }, []);

    const handleToggleTriggerPopover = useCallback((optionId: string) => {
      setTriggerPopoverOptionId((cur) => (cur === optionId ? null : optionId));
    }, []);

    // Always track pointer presence so switching into a dynamic P&L sort while already hovered engages freeze immediately
    const handleZoneMouseEnter = useCallback(() => {
      setIsHoveringZone(true);
    }, []);

    const handleZoneMouseLeave = useCallback(() => {
      setIsHoveringZone(false);
    }, []);

    const isOrderFrozen = (isHoveringZone && isDynamicSort) || activeInteractionCount > 0;

    const optionPositions = snapshot?.optionPositions ?? EMPTY_OPTIONS;
    const equityPositions = snapshot?.equityPositions ?? EMPTY_EQUITIES;
    const brokerOrders = snapshot?.brokerOrders ?? EMPTY_ORDERS;
    const localOrders = snapshot?.localOrders ?? EMPTY_LOCAL;
    const priceTriggers = snapshot?.priceTriggers ?? EMPTY_TRIGGERS;
    const underlyingQuotes = snapshot?.underlyingQuotes;
    const isSim = snapshot?.isSimServer ?? false;
    const activeAccount =
      snapshot?.accounts.find((a) => a.accountNumber === snapshot.activeAccountNumber) ??
      snapshot?.accounts[0] ??
      null;
    const isAccountTradable = activeAccount ? activeAccount.agenticAllowed : true;

    const watchlistSymbols = snapshot?.watchlistSymbols;
    const stableUnderlyingQuotes = useStableRecord(underlyingQuotes);
    const stableMarketPulse = useStableMarketPulse(snapshot?.marketPulse);
    const activeChainSymbol = snapshot?.activeChain?.symbol ?? null;
    const activeChainUnderlyingPriceSubCents =
      snapshot?.activeChain?.underlyingPriceSubCents ?? 0;
    const activeChainUnderlyingChangePct =
      snapshot?.activeChain?.underlyingChangePct ?? 0;
    const stableActiveChainSparkline = useStableArray(
      snapshot?.activeChain?.underlyingSparkline ?? EMPTY_SPARKLINE,
    );

    const serverPreferencesLoaded = Boolean(serverPreferences);
    const rawServerWatchlistSort = serverPreferences?.watchlistSort;
    const serverWatchlistSort: WatchlistSortMode | undefined =
      rawServerWatchlistSort === 'default' ||
      rawServerWatchlistSort === 'asc' ||
      rawServerWatchlistSort === 'desc'
        ? rawServerWatchlistSort
        : undefined;
    const serverWatchlistExpanded: boolean | undefined =
      typeof serverPreferences?.watchlistExpanded === 'boolean'
        ? serverPreferences.watchlistExpanded
        : undefined;

    const workingOrders = useMemo(
      () => brokerOrders.filter(isBrokerOrderWorking),
      [brokerOrders],
    );

    const rawOpenPositionCountBySymbol = useMemo(() => {
      const map = new Map<string, number>();
      for (const p of optionPositions) {
        const sym = resolveIndexQuoteSymbol(p.symbol);
        map.set(sym, (map.get(sym) ?? 0) + 1);
      }
      return map;
    }, [optionPositions]);
    const openPositionCountBySymbol = useStableMap(rawOpenPositionCountBySymbol);

    const rawEquityDayDirectionBySymbol = useMemo(() => {
      const map = new Map<string, 'up' | 'down'>();
      for (const eq of equityPositions) {
        const key = eq.symbol.toUpperCase();
        if (eq.dayPnlCents > 0) {
          map.set(key, 'up');
        } else if (eq.dayPnlCents < 0) {
          map.set(key, 'down');
        } else {
          map.delete(key);
        }
      }
      return map;
    }, [equityPositions]);
    const equityDayDirectionBySymbol = useStableMap(rawEquityDayDirectionBySymbol);

    // Map working orders to their parent option position (or standalone entry list)
    const { workingByOptionId, standaloneWorkingOrders } = useMemo(() => {
      const posIds = new Set(optionPositions.map((p) => p.optionId));
      const map = new Map<string, BrokerOrder[]>();
      const standalone: BrokerOrder[] = [];

      for (const o of workingOrders) {
        const firstOptId = o.legs[0]?.optionId;
        if (!o.isMultiLeg && firstOptId && posIds.has(firstOptId)) {
          const arr = map.get(firstOptId) ?? [];
          arr.push(o);
          map.set(firstOptId, arr);
        } else {
          standalone.push(o);
        }
      }
      return { workingByOptionId: map, standaloneWorkingOrders: standalone };
    }, [optionPositions, workingOrders]);

    // Active (ARMED / TRIGGERED) underlying price triggers keyed by accountNumber:optionId
    const armedTriggersByPosKey = useMemo(() => {
      const map = new Map<string, PriceTrigger[]>();
      for (const tr of priceTriggers) {
        if (tr.status === 'ARMED' || tr.status === 'TRIGGERED') {
          const key = `${tr.accountNumber}:${tr.optionId}`;
          const arr = map.get(key) ?? [];
          arr.push(tr);
          map.set(key, arr);
        }
      }
      return map;
    }, [priceTriggers]);

    // All contract-locking local orders per optionId
    const lockedLocalByOptionId = useMemo(() => {
      const map = new Map<string, LocalOrderRecord>();
      for (const lo of localOrders) {
        if (!CONTRACT_LOCKING_STATES.has(lo.state)) continue;
        const existing = map.get(lo.optionId);
        if (!existing) {
          map.set(lo.optionId, lo);
          continue;
        }
        const curImmediate = IMMEDIATE_UNLOCK_STATES.has(lo.state);
        const prevImmediate = IMMEDIATE_UNLOCK_STATES.has(existing.state);
        if (
          (curImmediate && !prevImmediate) ||
          (curImmediate === prevImmediate && lo.updatedAtMs > existing.updatedAtMs)
        ) {
          map.set(lo.optionId, lo);
        }
      }
      return map;
    }, [localOrders]);

    // Non-interruptible local orders that block Flatten (REPLACING & CANCEL_REQUESTED can be preempted by Flatten)
    const flattenLockedLocalByOptionId = useMemo(() => {
      const map = new Map<string, LocalOrderRecord>();
      for (const lo of localOrders) {
        if (!FLATTEN_BLOCKING_STATES.has(lo.state)) continue;
        const existing = map.get(lo.optionId);
        if (!existing) {
          map.set(lo.optionId, lo);
          continue;
        }
        const curImmediate = IMMEDIATE_UNLOCK_STATES.has(lo.state);
        const prevImmediate = IMMEDIATE_UNLOCK_STATES.has(existing.state);
        if (
          (curImmediate && !prevImmediate) ||
          (curImmediate === prevImmediate && lo.updatedAtMs > existing.updatedAtMs)
        ) {
          map.set(lo.optionId, lo);
        }
      }
      return map;
    }, [localOrders]);

    // Standalone locked local orders with no matching open position (e.g. stuck opening orders)
    const standaloneLockedLocals = useMemo(() => {
      const posIds = new Set(optionPositions.map((p) => p.optionId));
      const list: LocalOrderRecord[] = [];
      for (const lo of lockedLocalByOptionId.values()) {
        if (!posIds.has(lo.optionId)) {
          list.push(lo);
        }
      }
      return list;
    }, [optionPositions, lockedLocalByOptionId]);

    // Exact deadline wakeup for transient locking states (SUBMITTING/REPLACING/CANCEL_REQUESTED) crossing 10s
    const [lockClockVersion, setLockClockVersion] = useState(0);
    useEffect(() => {
      const now = Date.now();
      let nextDelayMs = Infinity;
      for (const lo of lockedLocalByOptionId.values()) {
        if (IMMEDIATE_UNLOCK_STATES.has(lo.state)) continue;
        const remaining = lo.updatedAtMs + STUCK_LOCK_UNLOCK_MS + 50 - now;
        if (remaining > 0 && remaining < nextDelayMs) {
          nextDelayMs = remaining;
        }
      }
      if (!Number.isFinite(nextDelayMs)) return;
      const timer = setTimeout(() => setLockClockVersion((v) => v + 1), nextDelayMs);
      return () => clearTimeout(timer);
    }, [lockedLocalByOptionId, lockClockVersion]);

    // Sorted positions with Hover-Freeze Guard
    const sortedPositions = useMemo(() => {
      const comparator = (a: OptionPosition, b: OptionPosition) => {
        switch (sortBy) {
          case 'expiry':
            return (
              a.expirationDate.localeCompare(b.expirationDate) ||
              a.symbol.localeCompare(b.symbol) ||
              a.strikeSubCents - b.strikeSubCents
            );
          case 'ticker':
            return (
              a.symbol.localeCompare(b.symbol) ||
              a.expirationDate.localeCompare(b.expirationDate) ||
              a.strikeSubCents - b.strikeSubCents
            );
          case 'pnl_dollar':
            return b.unrealizedPnlCents - a.unrealizedPnlCents || a.optionId.localeCompare(b.optionId);
          case 'pnl_pct':
            return b.unrealizedPnlPct - a.unrealizedPnlPct || a.optionId.localeCompare(b.optionId);
        }
      };

      if (isOrderFrozen && pinnedOrderRef.current.length > 0) {
        const indexMap = new Map(pinnedOrderRef.current.map((id, i) => [id, i]));
        return [...optionPositions].sort((a, b) => {
          const ia = indexMap.get(a.optionId);
          const ib = indexMap.get(b.optionId);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
          return comparator(a, b);
        });
      }

      const sorted = [...optionPositions].sort(comparator);
      pinnedOrderRef.current = sorted.map((p) => p.optionId);
      return sorted;
    }, [optionPositions, sortBy, isOrderFrozen]);

    const activityItems = useMemo(() => {
      const merged = [...localOrders].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
      return merged.slice(0, 40);
    }, [localOrders]);

    const posByOptionId = useMemo(
      () => new Map(optionPositions.map((p) => [p.optionId, p])),
      [optionPositions],
    );

    const chainQuoteByOptionId = useMemo(() => {
      if (workingOrders.length === 0) return EMPTY_CHAIN_QUOTES_MAP;
      const neededIds = new Set<string>();
      for (const ord of workingOrders) {
        const oid = ord.legs[0]?.optionId;
        if (oid) neededIds.add(oid);
      }
      if (neededIds.size === 0) return EMPTY_CHAIN_QUOTES_MAP;
      const map = new Map<
        string,
        {
          bidSubCents: number;
          askSubCents: number;
          minTicks: typeof PENNY_MIN_TICKS;
          overnightMarkOnly?: boolean;
        }
      >();
      for (const row of snapshot?.activeChain?.strikes ?? []) {
        if (row.call && neededIds.has(row.call.optionId)) map.set(row.call.optionId, row.call);
        if (row.put && neededIds.has(row.put.optionId)) map.set(row.put.optionId, row.put);
      }
      return map.size === 0 ? EMPTY_CHAIN_QUOTES_MAP : map;
    }, [workingOrders, snapshot?.activeChain?.strikes]);

    const getUnderlyingSubCents = useCallback(
      (symbol: string): number =>
        resolveUnderlyingSpotSubCents(
          symbol,
          stableUnderlyingQuotes,
          activeChainSymbol,
          activeChainUnderlyingPriceSubCents,
          stableMarketPulse,
        ),
      [
        stableUnderlyingQuotes,
        activeChainSymbol,
        activeChainUnderlyingPriceSubCents,
        stableMarketPulse,
      ],
    );

    // Only track underlying spot quotes for positions that currently have active triggers,
    // so unrelated watchlist quote ticks never re-render the holdings rows.
    const rawTriggeredUnderlyingSpotBySymbol = useMemo(() => {
      const map = new Map<string, number>();
      if (armedTriggersByPosKey.size === 0) return map;
      for (const pos of optionPositions) {
        const key = `${pos.accountNumber}:${pos.optionId}`;
        if (!armedTriggersByPosKey.has(key)) continue;
        if (map.has(pos.symbol)) continue;
        map.set(pos.symbol, getUnderlyingSubCents(pos.symbol));
      }
      return map;
    }, [optionPositions, armedTriggersByPosKey, getUnderlyingSubCents]);
    const triggeredUnderlyingSpotBySymbol = useStableMap(rawTriggeredUnderlyingSpotBySymbol);

    const triggerPopoverPos = triggerPopoverOptionId
      ? posByOptionId.get(triggerPopoverOptionId) ?? null
      : null;

    const triggerPopoverTriggers = useMemo(() => {
      if (!triggerPopoverPos) return EMPTY_TRIGGERS;
      return (
        armedTriggersByPosKey.get(
          `${triggerPopoverPos.accountNumber}:${triggerPopoverPos.optionId}`,
        ) ?? EMPTY_TRIGGERS
      );
    }, [triggerPopoverPos, armedTriggersByPosKey]);

    const handleEnableLiveClick = () => {
      if (isSim || confirmEnableLive) {
        setConfirmEnableLive(false);
        void onToggleTradingMode('LIVE');
      } else {
        setConfirmEnableLive(true);
      }
    };

    const resolvedActiveSymbol = resolveIndexQuoteSymbol(
      activeSymbol ?? snapshot?.activeChain?.symbol ?? '',
    );
    const activeAccountNumber = activeAccountNumberProp ?? snapshot?.activeAccountNumber ?? null;
    const tradableOptionCount = useMemo(
      () =>
        optionPositions.filter(
          (p) =>
            (!activeAccountNumber || p.accountNumber === activeAccountNumber) &&
            p.tradable &&
            p.quantity > 0,
        ).length,
      [optionPositions, activeAccountNumber],
    );
    const headerFlatAllDisabled =
      !isLiveMode ||
      safetyMode === 'SAFE' ||
      isFrozenQuotes ||
      isFlatteningAll ||
      tradableOptionCount === 0;
    const headerFlatAllDisabledTitle = isFlatteningAll
      ? 'Closing open option positions…'
      : !isLiveMode
        ? 'Switch from READ-ONLY to LIVE to Close All'
        : safetyMode === 'SAFE'
          ? 'ARM execution in top bar to Close All (300ms hold)'
          : isFrozenQuotes
            ? 'Quotes FROZEN — refresh before closing'
            : 'No tradable open option positions to close';

    const realizedPnlDayCents = snapshot?.realizedPnl?.dayCents ?? null;
    const realizedPnlYtdCents = snapshot?.realizedPnl?.ytdCents ?? null;
    const hasRealizedPnl = Boolean(
      snapshot?.realizedPnl && (realizedPnlDayCents !== null || realizedPnlYtdCents !== null),
    );
    const spreadWarningBps = snapshot?.policy.spreadWarningBps ?? 500;
    const allowMarketOrders = snapshot?.policy.allowMarketOrders ?? true;

    return (
      <section
        aria-label="Live Holdings and Instant Exit Ladder"
        onMouseEnter={handleZoneMouseEnter}
        onMouseLeave={handleZoneMouseLeave}
        className="@container/holdings relative h-full flex flex-col cockpit-panel bg-[#141517] rounded-[6px] overflow-hidden"
      >
        {/* Tier 1 Header (h-[36px]): Crisp Compact Underline Tabs + Prominent Flatten All (N) */}
        <div className="shrink-0 h-[36px] px-2 border-b border-white/[0.075] bg-[#141517] flex items-center justify-between gap-1.5 flex-nowrap">
          <div className="flex items-stretch justify-start gap-0.5 h-full flex-1 min-w-0 overflow-x-auto no-scrollbar" role="tablist">
            {(
              [
                { id: 'options', shortLabel: 'Options', fullLabel: 'Options', count: optionPositions.length },
                { id: 'working', shortLabel: 'Working', fullLabel: 'Working', count: workingOrders.length },
                { id: 'equities', shortLabel: 'Eq', fullLabel: 'Equities', count: equityPositions.length },
                { id: 'activity', shortLabel: 'Log', fullLabel: 'Activity', count: activityItems.length },
              ] as const
            ).map((t) => {
              const active = activeTab === t.id;
              const showCount = t.id !== 'activity' || t.count > 0;
              return (
                <button
                  key={t.id}
                  role="tab"
                  aria-selected={active}
                  type="button"
                  title={t.fullLabel}
                  onClick={() => setActiveTab(t.id)}
                  className={`h-full px-1.5 @[380px]:px-2.5 border-b-2 text-data @[380px]:text-xs flex items-center gap-1 whitespace-nowrap transition-colors shrink-0 ${
                    active
                      ? 'border-[#F4F5F7] text-[#F4F5F7] font-semibold'
                      : 'border-transparent text-[#7D8492] hover:text-[#F4F5F7] font-medium'
                  }`}
                >
                  <span>
                    <span className="@[380px]:hidden">{t.shortLabel}</span>
                    <span className="hidden @[380px]:inline">{t.fullLabel}</span>
                  </span>
                  {showCount && (
                    <span
                      className={`font-mono-num text-compact ${
                        active
                          ? 'text-[#9BA1AE]'
                          : t.id === 'working' && t.count > 0
                            ? 'text-[#D4A14B] font-semibold'
                            : 'text-[#646A75]'
                      }`}
                    >
                      {t.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {tradableOptionCount > 0 && (
            <div className="hidden @[360px]:block shrink-0">
              <HoldConfirmButton
                mode={safetyMode}
                tone="crimson"
                size="xs"
                holdDurationMs={300}
                requireHoldEvenWhenOneClick={true}
                disabled={headerFlatAllDisabled}
                disabledTitle={headerFlatAllDisabledTitle}
                holdHint={`Hold 300ms to cancel resting orders & close all ${tradableOptionCount} tradable option position${tradableOptionCount === 1 ? '' : 's'}`}
                label={
                  <span className="font-mono-num font-bold text-compact tracking-tight">
                    Close All ({tradableOptionCount})
                  </span>
                }
                confirmLabel={`Close All (${tradableOptionCount})`}
                executingLabel="Closing…"
                onExecute={onFlattenAllPositions}
                onInteractionActiveChange={handleInteractionActiveChange}
                className={`!h-[24px] !px-2 shrink-0 ${
                  headerFlatAllDisabled
                    ? '!text-[#DE6E62]/55 !border-[#D1594D]/25'
                    : '!bg-[#D1594D]/18 !border-[#D1594D]/55 !text-[#DE6E62] hover:!bg-[#D1594D]/28 hover:!text-white'
                }`}
                dataTestId="holdings-header-flatten-all-btn"
              />
            </div>
          )}
        </div>

        {/* Slim Read-Only Safety Lock Strip (vanishes cleanly when LIVE) */}
        {!isLiveMode && (
          <div className="shrink-0 h-[28px] px-2.5 border-b border-white/[0.075] bg-[#121316] flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 text-compact font-mono-num uppercase tracking-wider text-[#8F95A0] truncate">
              <Lock className="w-2.5 h-2.5 text-[#646A75] shrink-0" />
              <span>READ-ONLY</span>
            </span>
            <button
              type="button"
              onClick={handleEnableLiveClick}
              title={
                isSim
                  ? 'Enable LIVE order routing in simulation (1-click)'
                  : 'Switch from READ-ONLY to LIVE order routing'
              }
              className={`h-[20px] px-2 rounded border font-mono-num text-compact font-semibold inline-flex items-center gap-1 whitespace-nowrap transition-colors shrink-0 ${
                confirmEnableLive
                  ? 'bg-[#D4A14B] border-[#D4A14B] text-[#111214] font-bold'
                  : 'bg-[#181A1E] border-white/[0.11] text-[#D1D5DB] hover:bg-[#26A69A]/16 hover:border-[#26A69A]/45 hover:text-[#2EB5A8]'
              }`}
            >
              {confirmEnableLive ? <span>Confirm LIVE?</span> : <span>Enable LIVE</span>}
            </button>
          </div>
        )}

        {/* Tier 2 Sub-Toolbar (Options tab): Clearly Labeled Quick Exit Peg Pills + Sort Dropdown */}
        {activeTab === 'options' && (
          <div className="shrink-0 h-[32px] px-2 border-b border-white/[0.075] bg-[#141517] flex items-center justify-between gap-1 flex-nowrap">
            <div
              role="group"
              aria-label="Quick order type"
              className="flex items-center gap-0.5 shrink-0 whitespace-nowrap"
            >
              <span
                title="Order style used by row Buy 1 & Sell / Cover quick-action buttons"
                className="hidden @[360px]:inline text-2xs uppercase tracking-wider font-semibold text-[#6E7584] mr-1 select-none"
              >
                Order
              </span>
              {(
                [
                  { id: 'SMART', label: 'SMART', title: 'Best-Price Auto-Walk: starts at passive mid and walks smoothly to live touch' },
                  { id: 'MKT', label: 'MKT', title: 'Instant market order exit (fastest fill)' },
                  { id: 'BID', label: 'BID', title: 'Limit pegged to live BID' },
                  { id: 'MID', label: 'MID', title: 'Limit pegged to live MID' },
                  { id: 'ASK', label: 'ASK', title: 'Limit pegged to live ASK' },
                ] as const
              ).map((peg) => (
                <button
                  key={peg.id}
                  type="button"
                  title={peg.title}
                  onClick={() => {
                    dirtyPrefKeysRef.current.add('exitPeg');
                    setExitPeg(peg.id);
                    onPersistPreference?.({ exitPeg: peg.id });
                  }}
                  className={`h-[22px] px-1.5 rounded font-mono-num text-compact leading-none transition-colors whitespace-nowrap ${
                    exitPeg === peg.id
                      ? 'bg-[#E8EAEE] text-[#111214] font-bold'
                      : 'text-[#8F95A0] hover:text-[#E8EAEE] hover:bg-white/[0.06] font-medium'
                  }`}
                >
                  {peg.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-1 min-w-0 shrink">
              {isOrderFrozen && isDynamicSort && (
                <span
                  title="Row order is frozen while hovering or confirming to prevent misclicks"
                  className="inline-flex items-center gap-0.5 h-[20px] px-1 rounded bg-white/[0.07] text-compact text-[#C4C9D4] shrink-0"
                >
                  <Pin className="w-2.5 h-2.5 text-[#D4A14B]" />
                  <span className="hidden @[380px]:inline">Pinned</span>
                </span>
              )}

              <div className="relative inline-flex items-center min-w-0">
                <ArrowUpDown className="w-2.5 h-2.5 text-[#646A75] absolute left-1.5 pointer-events-none" />
                <select
                  value={sortBy}
                  onChange={(e) => {
                    const next = e.target.value as HoldingsSort;
                    pinnedOrderRef.current = [];
                    dirtyPrefKeysRef.current.add('holdingsSort');
                    setSortBy(next);
                    onPersistPreference?.({ holdingsSort: next });
                  }}
                  aria-label="Sort positions"
                  className="h-[22px] pl-4 pr-5 appearance-none rounded bg-white/[0.03] hover:bg-white/[0.07] border border-white/[0.08] text-compact text-[#8F95A0] hover:text-[#E8EAEE] font-medium max-w-[76px] @[360px]:max-w-none transition-colors cursor-pointer"
                >
                  <option value="expiry" className="bg-[#141517] text-[#E8EAEE]">Expiry</option>
                  <option value="ticker" className="bg-[#141517] text-[#E8EAEE]">Ticker</option>
                  <option value="pnl_dollar" className="bg-[#141517] text-[#E8EAEE]">P&amp;L $</option>
                  <option value="pnl_pct" className="bg-[#141517] text-[#E8EAEE]">P&amp;L %</option>
                </select>
              </div>
            </div>
          </div>
        )}

        {/* Main Scrollable Content + Adaptive Watchlist (side-by-side on >=470px Desk bottom pane, stacked on narrow rail) */}
        <div className="flex-1 min-h-0 flex flex-col @[470px]/holdings:flex-row overflow-hidden">
          <HoldingsContentPane
            activeTab={activeTab}
            sortedPositions={sortedPositions}
            workingOrders={workingOrders}
            workingByOptionId={workingByOptionId}
            standaloneWorkingOrders={standaloneWorkingOrders}
            armedTriggersByPosKey={armedTriggersByPosKey}
            lockedLocalByOptionId={lockedLocalByOptionId}
            flattenLockedLocalByOptionId={flattenLockedLocalByOptionId}
            standaloneLockedLocals={standaloneLockedLocals}
            lockClockVersion={lockClockVersion}
            equityPositions={equityPositions}
            activityItems={activityItems}
            posByOptionId={posByOptionId}
            chainQuoteByOptionId={chainQuoteByOptionId}
            triggeredUnderlyingSpotBySymbol={triggeredUnderlyingSpotBySymbol}
            hasRealizedPnl={hasRealizedPnl}
            realizedPnlDayCents={realizedPnlDayCents}
            realizedPnlYtdCents={realizedPnlYtdCents}
            spreadWarningBps={spreadWarningBps}
            allowMarketOrders={allowMarketOrders}
            serverNowMs={snapshot?.serverNowMs ?? 0}
            safetyMode={safetyMode}
            isLiveMode={isLiveMode}
            isFrozenQuotes={isFrozenQuotes}
            isSwitchingAccount={isSwitchingAccount}
            isAccountTradable={isAccountTradable}
            isFlatteningAll={isFlatteningAll}
            flatteningOptionIds={flatteningOptionIds}
            selectedOptionId={selectedOptionId}
            exitPeg={exitPeg}
            rowFlashByOptionId={rowFlashByOptionId}
            pendingCancels={pendingCancels}
            pendingWalks={pendingWalks}
            triggerPopoverOptionId={triggerPopoverOptionId}
            onSelectContractFromPosition={onSelectContractFromPosition}
            onAddToPosition={onAddToPosition}
            onSelectOrderContract={onSelectOrderContract}
            onQuickBuy={onQuickBuy}
            onQuickExit={onQuickExit}
            onFlattenPosition={onFlattenPosition}
            onWalkOrder={onWalkOrder}
            onCancelOrder={onCancelOrder}
            onUnlockReconciling={onUnlockReconciling}
            onCancelPriceTrigger={onCancelPriceTrigger}
            onOpenChartForSymbol={onOpenChartForSymbol}
            onSelectSymbol={onSelectSymbol}
            onInteractionActiveChange={handleInteractionActiveChange}
            onToggleTriggerPopover={handleToggleTriggerPopover}
          />

          {/* Draggable Vertical Resize Handle between Holdings & Watchlist on >=470px */}
          {watchlistExpandedForSplitter && (
            <div
              role="separator"
              tabIndex={0}
              aria-orientation="vertical"
              aria-label="Resize holdings and watchlist width"
              aria-valuenow={watchlistWidthPx}
              aria-valuemin={MIN_WATCHLIST_WIDTH_PX}
              aria-valuemax={MAX_WATCHLIST_WIDTH_PX}
              data-testid="holdings-watchlist-resize"
              data-dragging={isDraggingWatchlistWidth ? 'true' : undefined}
              onPointerDown={handleStartWatchlistResize}
              onDoubleClick={handleResetWatchlistWidth}
              onKeyDown={handleWatchlistResizeKeyDown}
              title="Drag to resize watchlist · Double-click to reset"
              className={`hidden @[470px]/holdings:flex w-[5px] shrink-0 cursor-col-resize select-none items-center justify-center transition-colors group ${
                isDraggingWatchlistWidth
                  ? 'bg-white/[0.22]'
                  : 'bg-transparent hover:bg-white/[0.14]'
              }`}
            >
              <span
                aria-hidden="true"
                className={`w-[1px] h-8 rounded-full transition-colors ${
                  isDraggingWatchlistWidth
                    ? 'bg-white/60'
                    : 'bg-white/[0.14] group-hover:bg-white/40'
                }`}
              />
            </div>
          )}

          {/* Integrated Collapsible Live Watchlist (Side-by-side right rail on >=470px; bottom strip on narrow rail) */}
          <WatchlistPane
            watchlistSymbols={watchlistSymbols}
            underlyingQuotes={stableUnderlyingQuotes}
            marketPulse={stableMarketPulse}
            resolvedActiveSymbol={resolvedActiveSymbol}
            activeChainSymbol={activeChainSymbol}
            activeChainUnderlyingPriceSubCents={activeChainUnderlyingPriceSubCents}
            activeChainUnderlyingChangePct={activeChainUnderlyingChangePct}
            activeChainUnderlyingSparkline={stableActiveChainSparkline}
            openPositionCountBySymbol={openPositionCountBySymbol}
            equityDayDirectionBySymbol={equityDayDirectionBySymbol}
            showOnNarrowRail={activeTab === 'options'}
            widthPx={watchlistWidthPx}
            serverPreferencesLoaded={serverPreferencesLoaded}
            serverWatchlistSort={serverWatchlistSort}
            serverWatchlistExpanded={serverWatchlistExpanded}
            onExpandedChange={setWatchlistExpandedForSplitter}
            onSelectSymbol={onSelectSymbol}
            onAddWatchlistSymbol={onAddWatchlistSymbol}
            onRemoveWatchlistSymbol={onRemoveWatchlistSymbol}
            onPersistPreference={onPersistPreference}
          />
        </div>

        {/* Pinned Portfolio Net Greeks & Flatten-All Footer */}
        <PortfolioGreeksFooter
          optionPositions={optionPositions}
          activeAccountNumber={activeAccountNumber}
          safetyMode={safetyMode}
          isLiveMode={isLiveMode}
          isFrozenQuotes={isFrozenQuotes}
          isSwitchingAccount={isSwitchingAccount}
          isFlatteningAll={isFlatteningAll}
          onFlattenAll={onFlattenAllPositions}
        />

        {/* Underlying Price Trigger & OCO Bracket Popover (handles its own modal backdrop & Esc) */}
        {triggerPopoverPos &&
          (() => {
            const spot = getUnderlyingSubCents(triggerPopoverPos.symbol);
            return (
              <Suspense fallback={null}>
                <PriceTriggerPopover
                  position={triggerPopoverPos}
                  underlyingPriceSubCents={spot > 0 ? spot : null}
                  existingTriggers={triggerPopoverTriggers}
                  isLiveMode={isLiveMode}
                  onCreateTrigger={onCreatePriceTrigger}
                  onCancelTrigger={onCancelPriceTrigger}
                  onClose={() => setTriggerPopoverOptionId(null)}
                />
              </Suspense>
            );
          })()}
      </section>
    );
  },
);
HoldingsPanel.displayName = 'HoldingsPanel';
