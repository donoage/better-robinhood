import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  computeSpreadBps,
  CONTRACT_LOCKING_STATES,
  EQUITY_MIN_TICKS,
  formatCentsDisplay,
  formatSubCentsDisplay,
  PENNY_MIN_TICKS,
  resolveIndexQuoteSymbol,
  resolveOptionSessionRouting,
  roundToTick,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityBrokerOrder,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionPosition,
  type PriceTrigger,
} from '@better-robinhood/shared';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Lock,
  Pin,
  ShieldAlert,
  Unlock,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  redactSensitiveMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { CockpitSelect, type CockpitSelectOption } from './CockpitSelect';

const HOLDINGS_SORT_OPTIONS: readonly CockpitSelectOption<HoldingsSort>[] = [
  { value: 'expiry', label: 'Expiry' },
  { value: 'ticker', label: 'Ticker' },
  { value: 'pnl_dollar', label: 'P&L $' },
  { value: 'pnl_pct', label: 'P&L %' },
];
import { TickerLogo } from './TickerLogo';
import { getOptionFlattenGuard } from '../lib/executionGuards';
import {
  formatClockTime,
  formatDteBadge,
  formatExpNumeric,
  formatMax4EnUs,
  formatPct,
  formatStrikeCompact,
  formatSubCentsPlain,
  GTH_MARK_BADGE_LABEL,
  GTH_MARK_TOOLTIP_LABEL,
} from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import {
  clampWatchlistWidthPx,
  computeBuyPrice,
  computeExitPrice,
  DEFAULT_WATCHLIST_WIDTH_PX,
  FLATTEN_BLOCKING_STATES,
  formatExitIdleLabel,
  IMMEDIATE_UNLOCK_STATES,
  isBrokerOrderWorking,
  MAX_WATCHLIST_WIDTH_PX,
  MIN_WATCHLIST_WIDTH_PX,
  PositionTriggersRail,
  PriceFlashCell,
  readSavedWatchlistWidthPx,
  STUCK_LOCK_UNLOCK_MS,
  useStableArray,
  useStableMap,
  useStableMapWith,
  useStableMarketPulse,
  useStableRecord,
  useStableUnderlyingQuoteDetails,
  WATCHLIST_WIDTH_STORAGE_KEY,
  WORKING_BROKER_STATES,
  WorkingOrderSubRow,
  type ExitPeg,
} from './HoldingsSubRows';
import { PortfolioGreeksFooter } from './PortfolioGreeksFooter';
import {
  WatchlistPane,
  resolveUnderlyingSpotSubCents,
  type WatchlistPositionSummary,
  type WatchlistSortMode,
} from './WatchlistPane';

const PriceTriggerPopover = React.lazy(() =>
  import('./PriceTriggerPopover').then((m) => ({ default: m.PriceTriggerPopover })),
);

export type { ExitPeg } from './HoldingsSubRows';
export type HoldingsSort = 'expiry' | 'ticker' | 'pnl_dollar' | 'pnl_pct';
export type HoldingsTab = 'options' | 'working' | 'equities' | 'activity';

export type RowFlashKind = 'fill' | 'submit' | 'reject';
export interface RowFlashEntry {
  kind: RowFlashKind;
  key: number;
}

export function isWalkableEquityOrderType(orderType: string): boolean {
  return orderType.trim().toLowerCase() === 'limit';
}

export function canWalkWorkingEquityOrder(params: {
  orderType: string;
  hasWalkHandler: boolean;
  currentLimitSubCents: number;
  isLiveMode: boolean;
  isAccountTradable: boolean;
  isFrozenQuotes: boolean;
  isCancelling: boolean;
  hasPendingWalk: boolean;
}): boolean {
  return (
    params.hasWalkHandler &&
    isWalkableEquityOrderType(params.orderType) &&
    params.currentLimitSubCents > 0 &&
    params.isLiveMode &&
    params.isAccountTradable &&
    !params.isFrozenQuotes &&
    !params.isCancelling &&
    !params.hasPendingWalk
  );
}

export function reconcileTriggerPopoverOptionId(
  currentOptionId: string | null,
  positionsByOptionId: ReadonlyMap<string, OptionPosition>,
): string | null {
  if (currentOptionId === null) return null;
  return positionsByOptionId.has(currentOptionId) ? currentOptionId : null;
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
  requestedTab?: { tab: HoldingsTab; nonce: number } | null;
  selectedOptionId: string | null;
  rowFlashByOptionId: Record<string, RowFlashEntry>;
  pendingCancels: ReadonlySet<string>;
  pendingWalks: ReadonlyMap<string, number>;
  onSelectContractFromPosition: (pos: OptionPosition) => void;
  onAddToPosition: (pos: OptionPosition) => void;
  onRollPosition?: (pos: OptionPosition) => void;
  onSelectOrderContract: (order: BrokerOrder) => void;
  onQuickBuy?: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onQuickExit: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<boolean | void>;
  onFlattenEquityPosition?: (pos: EquityPosition, maxQuantity?: number) => Promise<boolean | void>;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void>;
  onWalkEquityOrder?: (
    brokerOrderId: string,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onTradeShares?: (symbol: string) => void;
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
  onOpenLadderForPosition?: (pos: OptionPosition) => void;
  activeSymbol?: string;
  onSelectSymbol?: (symbol: string) => void;
  onAddWatchlistSymbol?: (symbol: string) => Promise<boolean | void>;
  onRemoveWatchlistSymbol?: (symbol: string) => Promise<boolean | void>;
  serverPreferences?: Record<string, unknown> | null;
  onPersistPreference?: (patch: Record<string, unknown>) => void;
}

const positionSummariesEqual = (
  a: WatchlistPositionSummary,
  b: WatchlistPositionSummary,
): boolean =>
  a.optionCount === b.optionCount &&
  a.shareQty === b.shareQty &&
  a.totalPnlCents === b.totalPnlCents;

const activeActivitiesEqual = (
  a: { workingOrders: number; armedTriggers: number },
  b: { workingOrders: number; armedTriggers: number },
): boolean =>
  a.workingOrders === b.workingOrders && a.armedTriggers === b.armedTriggers;

function areWorkingOrderChainQuotesEqual(
  ps: CockpitSnapshot,
  ns: CockpitSnapshot,
): boolean {
  if (ps.activeChain?.strikes === ns.activeChain?.strikes) return true;
  const neededIds = new Set<string>();
  for (const ord of ps.brokerOrders) {
    if (!isBrokerOrderWorking(ord)) continue;
    const oid = ord.legs[0]?.optionId;
    if (oid) neededIds.add(oid);
  }
  if (neededIds.size === 0) return true;
  const prevStrikes = ps.activeChain?.strikes ?? [];
  const nextStrikes = ns.activeChain?.strikes ?? [];
  const prevById = new Map<
    string,
    { bidSubCents: number; askSubCents: number; minTicks: typeof PENNY_MIN_TICKS; overnightMarkOnly?: boolean }
  >();
  for (const row of prevStrikes) {
    if (row.call && neededIds.has(row.call.optionId)) prevById.set(row.call.optionId, row.call);
    if (row.put && neededIds.has(row.put.optionId)) prevById.set(row.put.optionId, row.put);
  }
  let matchedNext = 0;
  for (const row of nextStrikes) {
    const check = (q: typeof row.call) => {
      if (!q || !neededIds.has(q.optionId)) return true;
      matchedNext += 1;
      const prev = prevById.get(q.optionId);
      if (!prev) return false;
      return (
        prev.bidSubCents === q.bidSubCents &&
        prev.askSubCents === q.askSubCents &&
        prev.overnightMarkOnly === q.overnightMarkOnly &&
        prev.minTicks.aboveTickSubCents === q.minTicks.aboveTickSubCents &&
        prev.minTicks.belowTickSubCents === q.minTicks.belowTickSubCents &&
        prev.minTicks.cutoffPriceSubCents === q.minTicks.cutoffPriceSubCents
      );
    };
    if (!check(row.call) || !check(row.put)) return false;
  }
  return matchedNext === prevById.size;
}

const EMPTY_OPTIONS: OptionPosition[] = [];
const EMPTY_EQUITIES: EquityPosition[] = [];
const EMPTY_ORDERS: BrokerOrder[] = [];
const EMPTY_EQ_ORDERS: EquityBrokerOrder[] = [];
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
  workingEquityOrders: readonly EquityBrokerOrder[];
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
  portfolioTotalValueCents: number;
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
  onRollPosition?: (pos: OptionPosition) => void;
  onSelectOrderContract: (order: BrokerOrder) => void;
  onQuickBuy?: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onQuickExit: (pos: OptionPosition, qty: number, peg: ExitPeg) => Promise<void>;
  onFlattenPosition: (pos: OptionPosition) => Promise<boolean | void>;
  onFlattenEquityPosition?: (pos: EquityPosition, maxQuantity?: number) => Promise<boolean | void>;
  onCancelEquityOrder?: (brokerOrderId: string) => Promise<void>;
  onWalkEquityOrder?: (
    brokerOrderId: string,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onTradeShares?: (symbol: string) => void;
  onWalkOrder: (
    order: BrokerOrder,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder: (brokerOrderId: string) => Promise<void>;
  onUnlockReconciling: (optionId: string, orderId?: string) => Promise<void>;
  onCancelPriceTrigger: (triggerId: string, cancelGroup?: boolean) => Promise<void>;
  onOpenChartForSymbol?: (symbol: string) => void;
  onOpenLadderForPosition?: (pos: OptionPosition) => void;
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
    workingEquityOrders,
    activityItems,
    posByOptionId,
    chainQuoteByOptionId,
    triggeredUnderlyingSpotBySymbol,
    hasRealizedPnl,
    realizedPnlDayCents,
    realizedPnlYtdCents,
    spreadWarningBps,
    allowMarketOrders,
    portfolioTotalValueCents,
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
    onRollPosition,
    onSelectOrderContract,
    onQuickBuy,
    onQuickExit,
    onFlattenPosition,
    onFlattenEquityPosition,
    onCancelEquityOrder,
    onWalkEquityOrder,
    onTradeShares,
    onWalkOrder,
    onCancelOrder,
    onUnlockReconciling,
    onCancelPriceTrigger,
    onOpenChartForSymbol,
    onOpenLadderForPosition,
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
                <strong className="mr-1 text-[#E8EAEE]">
                  {privacyMode
                    ? redactSensitiveMessage(lockedLocal.contractLabel)
                    : lockedLocal.contractLabel}{' '}
                  ·
                </strong>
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
                const posRouting = resolveOptionSessionRouting({
                  nowMs: serverNowMs > 0 ? serverNowMs : Date.now(),
                  symbol: pos.symbol,
                  expirationDate: pos.expirationDate,
                  settleOnOpen: pos.settleOnOpen,
                  overnightMarkOnly: pos.overnightMarkOnly,
                  overnightStaleRth: pos.overnightStaleRth,
                  markSubCents: pos.markSubCents,
                });
                const isStaleOvernightRth = Boolean(pos.overnightStaleRth);
                const hasGthLiveMark = posRouting.hasGthLiveMark;
                const exitTouchSubCents = isShort ? pos.askSubCents : pos.bidSubCents;
                const mktDisallowed = exitPeg === 'MKT' && !allowMarketOrders;
                const mktExtendedBlocked = exitPeg === 'MKT' && posRouting.marketOrdersBlocked;
                const zeroTouchMkt = exitPeg === 'MKT' && exitTouchSubCents <= 0;
                const zeroTouchSmart =
                  exitPeg === 'SMART' && exitTouchSubCents <= 0 && !hasGthLiveMark;
                const exitPegBlocked =
                  mktDisallowed || mktExtendedBlocked || zeroTouchMkt || zeroTouchSmart;
                const isPosFlattening =
                  isFlatteningAll || Boolean(flatteningOptionIds?.has(pos.optionId));
                const baseExitGuard = getOptionFlattenGuard({
                  isLiveMode,
                  tradable: pos.tradable,
                  isFrozenQuotes,
                  isStaleOvernightRth,
                  isFlattening: isPosFlattening,
                  lockedState: lockedLocal?.state ?? null,
                });
                const flattenGuard = getOptionFlattenGuard({
                  isLiveMode,
                  tradable: pos.tradable,
                  isFrozenQuotes,
                  isStaleOvernightRth,
                  isFlattening: isPosFlattening,
                  lockedState: flattenLockedLocal?.state ?? null,
                });
                const buttonsDisabled = baseExitGuard.disabled || exitPegBlocked;
                const flatDisabled = flattenGuard.disabled;
                const baseDisabledReason = baseExitGuard.disabledTitle;
                const flatDisabledReason = flattenGuard.disabledTitle;
                const disabledReason =
                  baseDisabledReason ??
                  (mktDisallowed
                    ? 'Market orders disabled in Risk Settings'
                    : mktExtendedBlocked
                      ? 'GTH / All-Hours: Market exit disabled outside RTH — use SMART or LMT'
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
                const allocPct =
                  portfolioTotalValueCents > 0
                    ? (Math.abs(positionValueCents) / portfolioTotalValueCents) * 100
                    : null;

                const exitTone = isShort ? 'emerald' : 'crimson';
                const closeActionCode = isShort ? 'BTC' : 'STC';
                const buyMktBlocked =
                  exitPeg === 'MKT' &&
                  (!allowMarketOrders || posRouting.marketOrdersBlocked || pos.askSubCents <= 0);
                const buySmartBlocked =
                  exitPeg === 'SMART' && pos.askSubCents <= 0 && !hasGthLiveMark;
                const buyPegBlocked = buyMktBlocked || buySmartBlocked;
                const buy1Disabled =
                  !isLiveMode ||
                  !pos.tradable ||
                  isFrozenQuotes ||
                  isStaleOvernightRth ||
                  Boolean(lockedLocal) ||
                  isPosFlattening ||
                  buyPegBlocked;
                const buy1DisabledReason =
                  baseDisabledReason ??
                  (exitPeg === 'MKT' && !allowMarketOrders
                    ? 'Market orders disabled in Risk Settings'
                    : mktExtendedBlocked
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

                        {/* Single-Line Capital Allocation % + Total $ Value + Inline Tabular P&L $ & % */}
                        <div className="shrink-0 flex items-baseline gap-1.5 font-mono-num leading-none whitespace-nowrap">
                          {allocPct != null && (
                            <span
                              data-testid={`holdings-row-alloc-${pos.optionId}`}
                              title={
                                privacyMode
                                  ? 'Privacy Mode active — capital allocation hidden'
                                  : `Capital allocation: ${allocPct.toFixed(1)}% of Net Liq (${formatCentsDisplay(Math.abs(positionValueCents))} / ${formatCentsDisplay(portfolioTotalValueCents)})`
                              }
                              className={`text-2xs font-semibold rounded px-1.5 py-[2px] border tabular-nums ${
                                privacyMode
                                  ? 'text-[#8F95A0] bg-white/[0.04] border-white/[0.07]'
                                  : allocPct >= 40
                                    ? 'text-[#EDA199] bg-[#D1594D]/14 border-[#D1594D]/35'
                                    : allocPct >= 25
                                      ? 'text-[#E6C27D] bg-[#D4A14B]/14 border-[#D4A14B]/35'
                                      : 'text-[#9BA1AE] bg-white/[0.04] border-white/[0.07]'
                              }`}
                            >
                              {privacyMode ? '••%' : `${allocPct.toFixed(1)}%`}
                            </span>
                          )}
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
                            pos.overnightStaleRth
                              ? ' · Stale RTH Close (awaiting 24/5 mark)'
                              : pos.overnightMarkOnly
                                ? ` · ${GTH_MARK_BADGE_LABEL} Mark (NBBO paused)`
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
                          {pos.overnightStaleRth ? (
                            <span
                              title="Stale RTH close quote (awaiting live 24/5 overnight mark — execution blocked)"
                              className="hidden @[440px]:inline-flex items-center px-1 py-px rounded-[3px] bg-[#D4A14B]/14 border border-[#D4A14B]/35 text-2xs font-semibold text-[#E6C27D] shrink-0"
                            >
                              Stale RTH
                            </span>
                          ) : pos.overnightMarkOnly ? (
                            <span
                              title={GTH_MARK_TOOLTIP_LABEL}
                              className="hidden @[440px]:inline-flex items-center px-1 py-px rounded-[3px] bg-[#26A69A]/12 border border-[#26A69A]/28 text-2xs font-semibold text-[#64CFC4] shrink-0"
                            >
                              {GTH_MARK_BADGE_LABEL}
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
                          {!pos.overnightMarkOnly && !pos.overnightStaleRth && isWideSpread && (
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
                                  holdDurationMs={220}
                                  requireHoldEvenWhenOneClick={true}
                                  label="Flatten"
                                  confirmLabel={`FLATTEN ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}`}
                                  executingLabel="Flattening…"
                                  onWarmStart={() =>
                                    void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                  }
                                  onExecute={async () => {
                                    await onFlattenPosition(pos);
                                  }}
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
                                    holdDurationMs={220}
                                    requireHoldEvenWhenOneClick={true}
                                    label="Flatten"
                                    confirmLabel={`FLATTEN ${privacyMode ? PRIVACY_MASK_QTY : pos.quantity}`}
                                    executingLabel="Flattening…"
                                    onWarmStart={() =>
                                      void cockpitApi.warmQuote(pos.optionId, { source: 'intent' })
                                    }
                                    onExecute={async () => {
                                    await onFlattenPosition(pos);
                                  }}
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
                              {onRollPosition && (
                                <button
                                  type="button"
                                  onClick={() => onRollPosition(pos)}
                                  title={`Roll ${pos.symbol} to another expiration or strike`}
                                  aria-label={`Roll ${pos.symbol} position`}
                                  className="h-[20px] px-1.5 rounded bg-white/[0.04] hover:bg-[#26A69A]/16 text-[#9BA1AE] hover:text-[#64CFC4] font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors shrink-0"
                                >
                                  Roll
                                </button>
                              )}
                            </>
                          )}

                          {onOpenLadderForPosition && (
                            <button
                              type="button"
                              data-testid={`holdings-row-dom-${pos.optionId}`}
                              onClick={() => onOpenLadderForPosition(pos)}
                              title={`Open ${pos.symbol} ${formatStrikeCompact(pos.strikeSubCents)}${pos.optionType === 'call' ? 'C' : 'P'} in DOM Price Ladder`}
                              aria-label={`Open DOM ladder for ${pos.symbol}`}
                              className="h-[20px] px-1.5 rounded bg-white/[0.04] hover:bg-[#26A69A]/16 text-[#9BA1AE] hover:text-[#64CFC4] font-mono-num text-compact font-semibold inline-flex items-center justify-center whitespace-nowrap transition-colors shrink-0"
                            >
                              DOM
                            </button>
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

        {/* Working Orders Full Tab (Options + Equities) */}
        {activeTab === 'working' && (
          <div>
            {workingOrders.length === 0 && workingEquityOrders.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#7D8492]">
                No active working option or share orders.
              </div>
            ) : (
              <>
                {workingOrders.map((wo) => {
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
                })}
                {workingEquityOrders.map((eo) => {
                  const eoStateLower = eo.state.toLowerCase();
                  const isCancellingEq =
                    pendingCancels.has(eo.brokerOrderId) ||
                    eoStateLower === 'pending_cancel' ||
                    eoStateLower === 'pending_cancelled' ||
                    eoStateLower === 'pending_canceled' ||
                    eoStateLower === 'cancelling' ||
                    eoStateLower === 'canceling';
                  const pendingEqWalkSub = pendingWalks.get(eo.brokerOrderId);
                  const currentEqLimitSub = pendingEqWalkSub ?? eo.limitPriceSubCents ?? 0;
                  const isWalkableEqOrderType = isWalkableEquityOrderType(eo.orderType);
                  const canWalkEq = canWalkWorkingEquityOrder({
                    orderType: eo.orderType,
                    hasWalkHandler: Boolean(onWalkEquityOrder),
                    currentLimitSubCents: currentEqLimitSub,
                    isLiveMode,
                    isAccountTradable,
                    isFrozenQuotes,
                    isCancelling: isCancellingEq,
                    hasPendingWalk: pendingEqWalkSub !== undefined,
                  });
                  return (
                    <div
                      key={eo.brokerOrderId}
                      data-testid={`working-equity-row-${eo.brokerOrderId}`}
                      onClick={() => onTradeShares?.(eo.symbol)}
                      className={`px-2.5 py-2 border-b border-white/[0.055] bg-[#141517] hover:bg-[#1B1D22] flex flex-wrap items-center justify-between gap-2 text-compact font-mono-num ${
                        onTradeShares ? 'cursor-pointer' : ''
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="px-1 py-0.5 rounded bg-white/[0.08] text-2xs font-bold text-[#9BA1AE]">
                          EQ
                        </span>
                        <span
                          className={`font-bold ${
                            eo.side === 'buy' ? 'text-[#33B8AB]' : 'text-[#E06D61]'
                          }`}
                        >
                          {eo.side.toUpperCase()}
                        </span>
                        <span className="font-display font-bold text-[#E8EAEE]">{eo.symbol}</span>
                        <span className="text-[#9BA1AE]">
                          {privacyMode ? PRIVACY_MASK_QTY : eo.remainingQuantity} sh
                        </span>
                        <span className="text-[#7D8492] uppercase">{eo.orderType}</span>
                        {currentEqLimitSub > 0 ? (
                          <span
                            className={
                              pendingEqWalkSub !== undefined ? 'text-[#D4A14B]' : 'text-[#E8EAEE]'
                            }
                          >
                            @{formatSubCentsDisplay(currentEqLimitSub)}
                          </span>
                        ) : null}
                        {eo.stopPriceSubCents ? (
                          <span className="text-[#E5B869]">
                            STP {formatSubCentsDisplay(eo.stopPriceSubCents)}
                          </span>
                        ) : null}
                      </div>
                      <div
                        className="flex items-center gap-1 shrink-0"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {onWalkEquityOrder && isWalkableEqOrderType && currentEqLimitSub > 0 && (
                          <div className="inline-flex items-center gap-0.5">
                            {(
                              [
                                { label: '-5¢', delta: -500 },
                                { label: '-1¢', delta: -100 },
                                { label: '+1¢', delta: 100 },
                                { label: '+5¢', delta: 500 },
                              ] as const
                            ).map((step) => {
                              const nextPrice = roundToTick(
                                Math.max(100, currentEqLimitSub + step.delta),
                                EQUITY_MIN_TICKS,
                                'nearest',
                              );
                              return (
                                <HoldConfirmButton
                                  key={step.label}
                                  mode={safetyMode}
                                  tone="slate"
                                  size="xs"
                                  holdDurationMs={160}
                                  requireHoldEvenWhenOneClick={false}
                                  disabled={!canWalkEq || nextPrice === currentEqLimitSub}
                                  onExecute={() => onWalkEquityOrder(eo.brokerOrderId, nextPrice)}
                                  idleTitle={`Walk ${eo.symbol} limit to ${formatSubCentsDisplay(nextPrice)}`}
                                  confirmLabel={formatSubCentsDisplay(nextPrice)}
                                  executingLabel="…"
                                  label={step.label}
                                  className="!h-5 !px-1.5 !text-2xs font-mono-num"
                                />
                              );
                            })}
                          </div>
                        )}
                        {onCancelEquityOrder && (
                          <button
                            type="button"
                            disabled={!isAccountTradable || isCancellingEq}
                            onClick={() => void onCancelEquityOrder(eo.brokerOrderId)}
                            className="px-2 py-0.5 rounded bg-[#D1594D]/15 hover:bg-[#D1594D]/30 border border-[#D1594D]/40 text-[#F2B8B3] text-2xs font-semibold shrink-0 disabled:opacity-40"
                          >
                            {isCancellingEq ? 'Cancelling…' : 'Cancel'}
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}

        {/* Equities Tab — Actionable Share Holdings with Sell / Flatten / Trade & Collateral Badges */}
        {activeTab === 'equities' && (
          <div className="divide-y divide-white/[0.055]">
            {equityPositions.length === 0 ? (
              <div className="p-6 text-center text-xs text-[#7D8492]">
                No stock / ETF positions reported on this account.
              </div>
            ) : (
              equityPositions.map((eq) => {
                const up = eq.totalPnlCents >= 0;
                const collateralHeld = eq.collateralHeldQty ?? 0;
                const availShares =
                  eq.availableQty !== undefined
                    ? eq.availableQty
                    : Math.max(0, eq.quantity - (eq.workingCloseQty ?? 0) - collateralHeld);
                const halfShares = Number((availShares / 2).toFixed(4));
                const canSell = isLiveMode && isAccountTradable && eq.tradable && !isFrozenQuotes && availShares > 0;
                const eqSellDisabledReason = !eq.tradable
                  ? 'Position held in read-only Primary account'
                  : !isAccountTradable
                    ? 'Switch to Agentic account to sell shares'
                    : !isLiveMode
                      ? 'Switch to LIVE mode to sell shares'
                      : isFrozenQuotes
                        ? 'Quotes FROZEN — refresh before selling'
                        : availShares <= 0
                          ? collateralHeld > 0
                            ? 'All shares locked as covered-call collateral — close short calls first'
                            : 'No unencumbered shares available to sell'
                          : undefined;
                return (
                  <div
                    key={`${eq.accountNumber}-${eq.symbol}`}
                    onClick={() => onSelectSymbol?.(eq.symbol)}
                    className={`px-2 py-1.5 hover:bg-[#1B1D22] transition-colors space-y-1 ${
                      onSelectSymbol ? 'cursor-pointer' : ''
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        <TickerLogo symbol={eq.symbol} size={16} />
                        <span className="font-display font-bold text-xs text-[#E8EAEE]">
                          {eq.symbol}
                        </span>
                        <span className="font-mono-num text-compact text-[#8F95A0]">
                          {privacyMode
                            ? `${PRIVACY_MASK_QTY} sh`
                            : `${formatMax4EnUs(eq.quantity)} sh`}
                        </span>
                        {collateralHeld > 0 && (
                          <span
                            title="Shares locked as covered-call options collateral — close short calls first"
                            className="px-1 py-0.5 rounded bg-[#D4A14B]/15 border border-[#D4A14B]/35 font-mono-num text-2xs text-[#E5B869]"
                          >
                            {privacyMode ? PRIVACY_MASK_QTY : collateralHeld} CC locked
                          </span>
                        )}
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
                        Avg <span className="text-[#9BA1AE]">{formatSubCentsDisplay(eq.averageCostSubCents)}</span>
                        {' · '}Last <span className="text-[#D1D5DB]">{formatSubCentsDisplay(eq.lastPriceSubCents)}</span>
                      </span>
                      <span className="inline-flex items-center gap-1.5 text-[#9BA1AE] shrink-0">
                        {portfolioTotalValueCents > 0 && (() => {
                          const eqAllocPct =
                            (Math.abs(eq.marketValueCents) / portfolioTotalValueCents) * 100;
                          return (
                            <span
                              data-testid={`holdings-eq-alloc-${eq.symbol}`}
                              title={
                                privacyMode
                                  ? 'Privacy Mode active — capital allocation hidden'
                                  : `Capital allocation: ${eqAllocPct.toFixed(1)}% of Net Liq (${formatCentsDisplay(Math.abs(eq.marketValueCents))} / ${formatCentsDisplay(portfolioTotalValueCents)})`
                              }
                              className={`text-2xs font-semibold rounded px-1 py-px border tabular-nums ${
                                privacyMode
                                  ? 'text-[#8F95A0] bg-white/[0.04] border-white/[0.07]'
                                  : eqAllocPct >= 40
                                    ? 'text-[#EDA199] bg-[#D1594D]/14 border-[#D1594D]/35'
                                    : eqAllocPct >= 25
                                      ? 'text-[#E6C27D] bg-[#D4A14B]/14 border-[#D4A14B]/35'
                                      : 'text-[#9BA1AE] bg-white/[0.04] border-white/[0.07]'
                              }`}
                            >
                              {privacyMode ? '••%' : `${eqAllocPct.toFixed(1)}%`}
                            </span>
                          );
                        })()}
                        <span>
                          {privacyMode
                            ? PRIVACY_MASK_AMOUNT
                            : formatCentsDisplay(eq.marketValueCents)}
                        </span>
                      </span>
                    </div>
                    <div
                      className="flex items-center gap-1 pt-0.5 flex-wrap"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {onTradeShares && (
                        <button
                          type="button"
                          onClick={() => onTradeShares(eq.symbol)}
                          className="h-[20px] px-2 rounded bg-[#26A69A]/15 hover:bg-[#26A69A]/25 border border-[#26A69A]/35 text-[#33B8AB] font-mono-num text-2xs font-semibold"
                        >
                          Trade Shares
                        </button>
                      )}
                      {onFlattenEquityPosition && halfShares >= 0.0001 && (
                        <HoldConfirmButton
                          key={`eq-sell-half:${eq.accountNumber}:${eq.symbol}:${halfShares}`}
                          label="Sell 50%"
                          confirmLabel={`Sell ${privacyMode ? '50%' : `${halfShares} sh`}`}
                          executingLabel="Selling…"
                          tone="slate"
                          mode={safetyMode}
                          size="xs"
                          disabled={!canSell}
                          disabledTitle={eqSellDisabledReason}
                          onExecute={async () => {
                            await onFlattenEquityPosition(eq, halfShares);
                          }}
                          onInteractionActiveChange={onInteractionActiveChange}
                          className="!h-[20px] !px-2 rounded font-mono-num !text-2xs font-semibold"
                        />
                      )}
                      {onFlattenEquityPosition && (
                        <HoldConfirmButton
                          key={`eq-flatten:${eq.accountNumber}:${eq.symbol}:${eq.quantity}`}
                          label="Flatten"
                          tone="amber"
                          mode={safetyMode}
                          size="xs"
                          holdDurationMs={220}
                          requireHoldEvenWhenOneClick={true}
                          disabled={!canSell}
                          disabledTitle={eqSellDisabledReason}
                          onExecute={async () => {
                            await onFlattenEquityPosition(eq);
                          }}
                          onInteractionActiveChange={onInteractionActiveChange}
                          className="!h-[20px] !px-2 rounded font-mono-num !text-2xs font-semibold"
                        />
                      )}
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
                          {privacyMode
                            ? redactSensitiveMessage(item.contractLabel)
                            : item.contractLabel}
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
                        {formatClockTime(item.updatedAtMs)}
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
    requestedTab,
    selectedOptionId,
    rowFlashByOptionId,
    pendingCancels,
    pendingWalks,
    onSelectContractFromPosition,
    onAddToPosition,
    onRollPosition,
    onSelectOrderContract,
    onQuickBuy,
    onQuickExit,
    onFlattenPosition,
    onFlattenEquityPosition,
    onCancelEquityOrder,
    onWalkEquityOrder,
    onTradeShares,
    onFlattenAllPositions,
    onWalkOrder,
    onCancelOrder,
    onUnlockReconciling,
    onCreatePriceTrigger,
    onCancelPriceTrigger,
    onToggleTradingMode,
    onOpenChartForSymbol,
    onOpenLadderForPosition,
    activeSymbol,
    onSelectSymbol,
    onAddWatchlistSymbol,
    onRemoveWatchlistSymbol,
    serverPreferences,
    onPersistPreference,
  }) => {
    const [activeTab, setActiveTab] = useState<HoldingsTab>('options');
    useEffect(() => {
      if (requestedTab) {
        setActiveTab(requestedTab.tab);
      }
    }, [requestedTab]);
    const [exitPeg, setExitPeg] = useState<ExitPeg>('SMART');
    const [sortBy, setSortBy] = useState<HoldingsSort>('expiry');
    const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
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
        let rafId: number | null = null;
        let pendingWidth: number | null = null;
        const flushPendingWidth = () => {
          rafId = null;
          if (pendingWidth !== null) {
            setWatchlistWidthPx(pendingWidth);
            pendingWidth = null;
          }
        };
        let cleaned = false;
        const onMove = (ev: PointerEvent) => {
          const dx = ev.clientX - startX;
          // Watchlist sits on the right: dragging left (dx < 0) widens Watchlist
          latestWidth = clampWatchlistWidthPx(startWidth - dx);
          pendingWidth = latestWidth;
          if (rafId === null) {
            rafId = window.requestAnimationFrame(flushPendingWidth);
          }
        };
        const cleanup = (persist: boolean) => {
          if (cleaned) return;
          cleaned = true;
          if (rafId !== null) {
            window.cancelAnimationFrame(rafId);
            rafId = null;
          }
          watchlistDragCleanupRef.current = null;
          setIsDraggingWatchlistWidth(false);
          document.body.style.cursor = '';
          document.body.style.userSelect = '';
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onEnd);
          window.removeEventListener('pointercancel', onEnd);
          window.removeEventListener('blur', onEnd);
          if (persist) {
            if (pendingWidth !== null) {
              setWatchlistWidthPx(pendingWidth);
              pendingWidth = null;
            }
            persistWatchlistWidthPx(latestWidth);
          } else {
            pendingWidth = null;
          }
        };
        const onEnd = () => cleanup(true);
        watchlistDragCleanupRef.current = () => cleanup(false);
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onEnd);
        window.addEventListener('pointercancel', onEnd);
        window.addEventListener('blur', onEnd);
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
      const rawHoldingsSortDir = serverPreferences.holdingsSortDir;
      if (
        !dirty.has('holdingsSort') &&
        (rawHoldingsSort === 'expiry' ||
          rawHoldingsSort === 'ticker' ||
          rawHoldingsSort === 'pnl_dollar' ||
          rawHoldingsSort === 'pnl_pct')
      ) {
        pinnedOrderRef.current = [];
        setSortBy(rawHoldingsSort);
        if (!dirty.has('holdingsSortDir')) {
          setSortDir(
            rawHoldingsSortDir === 'asc' || rawHoldingsSortDir === 'desc'
              ? rawHoldingsSortDir
              : rawHoldingsSort === 'pnl_dollar' || rawHoldingsSort === 'pnl_pct'
                ? 'desc'
                : 'asc',
          );
        }
      } else if (
        !dirty.has('holdingsSortDir') &&
        (rawHoldingsSortDir === 'asc' || rawHoldingsSortDir === 'desc')
      ) {
        pinnedOrderRef.current = [];
        setSortDir(rawHoldingsSortDir);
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

    const activeAccountNumber = activeAccountNumberProp ?? snapshot?.activeAccountNumber ?? null;
    const optionPositions = snapshot?.optionPositions ?? EMPTY_OPTIONS;
    const equityPositions = snapshot?.equityPositions ?? EMPTY_EQUITIES;
    const brokerOrders = snapshot?.brokerOrders ?? EMPTY_ORDERS;
    const rawEquityOrders = snapshot?.equityOrders ?? EMPTY_EQ_ORDERS;
    const rawLocalOrders = snapshot?.localOrders ?? EMPTY_LOCAL;
    const rawPriceTriggers = snapshot?.priceTriggers ?? EMPTY_TRIGGERS;
    const equityOrders = useMemo(
      () =>
        activeAccountNumber
          ? rawEquityOrders.filter((o) => o.accountNumber === activeAccountNumber)
          : rawEquityOrders,
      [rawEquityOrders, activeAccountNumber],
    );
    const localOrders = useMemo(
      () =>
        activeAccountNumber
          ? rawLocalOrders.filter((o) => !o.accountNumber || o.accountNumber === activeAccountNumber)
          : rawLocalOrders,
      [rawLocalOrders, activeAccountNumber],
    );
    const priceTriggers = useMemo(
      () =>
        activeAccountNumber
          ? rawPriceTriggers.filter(
              (t) => !t.accountNumber || t.accountNumber === activeAccountNumber,
            )
          : rawPriceTriggers,
      [rawPriceTriggers, activeAccountNumber],
    );
    const underlyingQuotes = snapshot?.underlyingQuotes;
    const isSim = snapshot?.isSimServer ?? false;
    const activeAccount = snapshot?.activeAccountNumber
      ? (snapshot.accounts.find((a) => a.accountNumber === snapshot.activeAccountNumber) ?? null)
      : null;
    const isAccountTradable = Boolean(activeAccount?.agenticAllowed);

    const watchlistSymbols = snapshot?.watchlistSymbols;
    const stableUnderlyingQuotes = useStableRecord(underlyingQuotes);
    const stableUnderlyingQuoteDetails = useStableUnderlyingQuoteDetails(
      snapshot?.underlyingQuoteDetails,
    );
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
      rawServerWatchlistSort === 'desc' ||
      rawServerWatchlistSort === 'chg_desc' ||
      rawServerWatchlistSort === 'chg_asc'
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

    const workingEquityOrders = useMemo(
      () =>
        equityOrders.filter(
          (o) => WORKING_BROKER_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0,
        ),
      [equityOrders],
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

    const rawPositionSummaryBySymbol = useMemo(() => {
      const map = new Map<string, WatchlistPositionSummary>();
      for (const p of optionPositions) {
        const sym = resolveIndexQuoteSymbol(p.symbol);
        const cur = map.get(sym);
        if (cur) {
          cur.optionCount += 1;
          cur.totalPnlCents += p.unrealizedPnlCents;
        } else {
          map.set(sym, {
            optionCount: 1,
            shareQty: 0,
            totalPnlCents: p.unrealizedPnlCents,
          });
        }
      }
      for (const eq of equityPositions) {
        if (eq.quantity <= 0) continue;
        const sym = resolveIndexQuoteSymbol(eq.symbol);
        const cur = map.get(sym);
        if (cur) {
          cur.shareQty += eq.quantity;
          cur.totalPnlCents += eq.totalPnlCents;
        } else {
          map.set(sym, {
            optionCount: 0,
            shareQty: eq.quantity,
            totalPnlCents: eq.totalPnlCents,
          });
        }
      }
      return map;
    }, [optionPositions, equityPositions]);
    const positionSummaryBySymbol = useStableMapWith(
      rawPositionSummaryBySymbol,
      positionSummariesEqual,
    );

    const rawActiveActivityBySymbol = useMemo(() => {
      const map = new Map<string, { workingOrders: number; armedTriggers: number }>();
      const bump = (rawSym: string, field: 'workingOrders' | 'armedTriggers') => {
        const sym = resolveIndexQuoteSymbol(rawSym);
        if (!sym) return;
        const cur = map.get(sym);
        if (cur) {
          cur[field] += 1;
        } else {
          map.set(sym, {
            workingOrders: field === 'workingOrders' ? 1 : 0,
            armedTriggers: field === 'armedTriggers' ? 1 : 0,
          });
        }
      };
      for (const o of workingOrders) bump(o.chainSymbol, 'workingOrders');
      for (const o of workingEquityOrders) bump(o.symbol, 'workingOrders');
      for (const t of priceTriggers) {
        if (t.status === 'ARMED' || t.status === 'TRIGGERED') {
          bump(t.underlyingSymbol, 'armedTriggers');
        }
      }
      return map;
    }, [workingOrders, workingEquityOrders, priceTriggers]);
    const activeActivityBySymbol = useStableMapWith(
      rawActiveActivityBySymbol,
      activeActivitiesEqual,
    );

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
      const dirMul = sortDir === 'asc' ? 1 : -1;
      const comparator = (a: OptionPosition, b: OptionPosition) => {
        switch (sortBy) {
          case 'expiry':
            return (
              dirMul * a.expirationDate.localeCompare(b.expirationDate) ||
              a.symbol.localeCompare(b.symbol) ||
              a.strikeSubCents - b.strikeSubCents
            );
          case 'ticker':
            return (
              dirMul * a.symbol.localeCompare(b.symbol) ||
              a.expirationDate.localeCompare(b.expirationDate) ||
              a.strikeSubCents - b.strikeSubCents
            );
          case 'pnl_dollar':
            return (
              dirMul * (a.unrealizedPnlCents - b.unrealizedPnlCents) ||
              a.optionId.localeCompare(b.optionId)
            );
          case 'pnl_pct':
            return (
              dirMul * (a.unrealizedPnlPct - b.unrealizedPnlPct) ||
              a.optionId.localeCompare(b.optionId)
            );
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
    }, [optionPositions, sortBy, sortDir, isOrderFrozen]);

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

    // Clear trigger popover state on account switch so another account's same optionId never phantom-opens
    useEffect(() => {
      setTriggerPopoverOptionId(null);
    }, [activeAccountNumber]);

    // Clear trigger popover state when the targeted option position closes/disappears
    useEffect(() => {
      setTriggerPopoverOptionId((cur) =>
        reconcileTriggerPopoverOptionId(cur, posByOptionId),
      );
    }, [posByOptionId]);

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
    const tradableEquityCount = useMemo(
      () =>
        equityPositions.filter(
          (p) =>
            (!activeAccountNumber || p.accountNumber === activeAccountNumber) &&
            p.tradable &&
            p.quantity > 0,
        ).length,
      [equityPositions, activeAccountNumber],
    );
    const tradableTotalCount = tradableOptionCount + tradableEquityCount;
    const headerFlatAllDisabled =
      !isLiveMode ||
      safetyMode === 'SAFE' ||
      isFrozenQuotes ||
      isFlatteningAll ||
      tradableTotalCount === 0;
    const headerFlatAllDisabledTitle = isFlatteningAll
      ? 'Closing open positions…'
      : !isLiveMode
        ? 'Switch from READ-ONLY to LIVE to Close All'
        : safetyMode === 'SAFE'
          ? 'ARM execution in top bar to Close All (300ms hold)'
          : isFrozenQuotes
            ? 'Quotes FROZEN — refresh before closing'
            : 'No tradable open option or stock positions to close';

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
        className="@container/holdings relative h-full flex flex-col cockpit-panel !border-0 !rounded-none !shadow-none bg-[#141517] overflow-hidden"
      >
        {/* Tier 1 Header (h-[36px]): Crisp Compact Underline Tabs + Prominent Flatten All (N) */}
        <div className="shrink-0 h-[36px] px-2 border-b border-white/[0.075] bg-[#141517] flex items-center justify-between gap-1.5 flex-nowrap">
          <div className="flex items-stretch justify-start gap-0.5 h-full flex-1 min-w-0 overflow-x-auto no-scrollbar" role="tablist">
            {(
              [
                { id: 'options', shortLabel: 'Options', fullLabel: 'Options', keyHint: 'O', count: optionPositions.length },
                { id: 'working', shortLabel: 'Working', fullLabel: 'Working', keyHint: 'W', count: workingOrders.length + workingEquityOrders.length },
                { id: 'equities', shortLabel: 'Eq', fullLabel: 'Equities', keyHint: 'Q', count: equityPositions.length },
                { id: 'activity', shortLabel: 'Log', fullLabel: 'Activity', keyHint: 'H', count: activityItems.length },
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
                  title={`${t.fullLabel} tab (Press ${t.keyHint})`}
                  onClick={() => setActiveTab(t.id)}
                  className={`h-full px-1.5 @[380px]:px-2.5 border-b-2 text-data @[380px]:text-xs font-semibold flex items-center gap-1 whitespace-nowrap transition-colors shrink-0 ${
                    active
                      ? 'border-[#F4F5F7] text-[#F4F5F7]'
                      : 'border-transparent text-[#7D8492] hover:text-[#F4F5F7]'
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
                            ? 'text-[#D4A14B]'
                            : 'text-[#646A75]'
                      }`}
                    >
                      {t.count}
                    </span>
                  )}
                  <kbd
                    aria-hidden="true"
                    className="hidden @[560px]:inline-flex items-center justify-center px-1 h-3.5 rounded bg-white/[0.04] border border-white/[0.08] font-mono-num text-[9px] text-[#646A75]"
                  >
                    {t.keyHint}
                  </kbd>
                </button>
              );
            })}
          </div>

          {tradableTotalCount > 0 && (
            <div className="hidden @[360px]:block shrink-0">
              <HoldConfirmButton
                mode={safetyMode}
                tone="crimson"
                size="xs"
                holdDurationMs={300}
                requireHoldEvenWhenOneClick={true}
                disabled={headerFlatAllDisabled}
                disabledTitle={headerFlatAllDisabledTitle}
                holdHint={`Hold 300ms to review & close all ${tradableOptionCount} option + ${tradableEquityCount} stock position${tradableTotalCount === 1 ? '' : 's'}`}
                label={
                  <span className="font-mono-num font-bold text-compact tracking-tight">
                    Close All ({tradableTotalCount})
                  </span>
                }
                confirmLabel={`Close All (${tradableTotalCount})`}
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

              <CockpitSelect
                value={sortBy}
                options={HOLDINGS_SORT_OPTIONS}
                onChange={(next) => {
                  const defaultDir: 'asc' | 'desc' =
                    next === 'pnl_dollar' || next === 'pnl_pct' ? 'desc' : 'asc';
                  pinnedOrderRef.current = [];
                  dirtyPrefKeysRef.current.add('holdingsSort');
                  dirtyPrefKeysRef.current.add('holdingsSortDir');
                  setSortBy(next);
                  setSortDir(defaultDir);
                  onPersistPreference?.({ holdingsSort: next, holdingsSortDir: defaultDir });
                }}
                aria-label="Sort positions"
                size="xs"
                align="right"
                minMenuWidth={104}
                leadingIcon={<ArrowUpDown className="w-2.5 h-2.5 text-[#646A75]" />}
                triggerClassName="!h-[22px] font-medium max-w-[92px] @[360px]:max-w-none"
              />
              <button
                type="button"
                data-testid="holdings-sort-dir-btn"
                onClick={() => {
                  const nextDir: 'asc' | 'desc' = sortDir === 'asc' ? 'desc' : 'asc';
                  pinnedOrderRef.current = [];
                  dirtyPrefKeysRef.current.add('holdingsSortDir');
                  setSortDir(nextDir);
                  onPersistPreference?.({ holdingsSortDir: nextDir });
                }}
                aria-label={sortDir === 'asc' ? 'Sort descending' : 'Sort ascending'}
                title={
                  sortBy === 'pnl_dollar' || sortBy === 'pnl_pct'
                    ? sortDir === 'desc'
                      ? 'Sorted highest P&L first (click for biggest losers first)'
                      : 'Sorted biggest losers first (click for highest P&L first)'
                    : sortDir === 'asc'
                      ? 'Sorted ascending (click for descending)'
                      : 'Sorted descending (click for ascending)'
                }
                className="h-[22px] w-[22px] rounded bg-[#181A1E] border border-white/[0.08] hover:border-white/[0.16] text-[#9BA1AE] hover:text-[#F4F5F7] inline-flex items-center justify-center shrink-0 transition-colors"
              >
                {sortDir === 'asc' ? (
                  <ArrowUp className="w-3 h-3" />
                ) : (
                  <ArrowDown className="w-3 h-3" />
                )}
              </button>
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
            workingEquityOrders={workingEquityOrders}
            activityItems={activityItems}
            posByOptionId={posByOptionId}
            chainQuoteByOptionId={chainQuoteByOptionId}
            triggeredUnderlyingSpotBySymbol={triggeredUnderlyingSpotBySymbol}
            hasRealizedPnl={hasRealizedPnl}
            realizedPnlDayCents={realizedPnlDayCents}
            realizedPnlYtdCents={realizedPnlYtdCents}
            spreadWarningBps={spreadWarningBps}
            allowMarketOrders={allowMarketOrders}
            portfolioTotalValueCents={snapshot?.portfolio?.totalValueCents ?? 0}
            serverNowMs={
              snapshot?.serverNowMs ? Math.floor(snapshot.serverNowMs / 60_000) * 60_000 : 0
            }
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
            onRollPosition={onRollPosition}
            onSelectOrderContract={onSelectOrderContract}
            onQuickBuy={onQuickBuy}
            onQuickExit={onQuickExit}
            onFlattenPosition={onFlattenPosition}
            onFlattenEquityPosition={onFlattenEquityPosition}
            onCancelEquityOrder={onCancelEquityOrder}
            onWalkEquityOrder={onWalkEquityOrder}
            onTradeShares={onTradeShares}
            onWalkOrder={onWalkOrder}
            onCancelOrder={onCancelOrder}
            onUnlockReconciling={onUnlockReconciling}
            onCancelPriceTrigger={onCancelPriceTrigger}
            onOpenChartForSymbol={onOpenChartForSymbol}
            onOpenLadderForPosition={onOpenLadderForPosition}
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
              data-orientation="vertical"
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
              className="split-resize-handle hidden @[470px]/holdings:flex shrink-0"
            />
          )}

          {/* Integrated Collapsible Live Watchlist (Side-by-side right rail on >=470px; bottom strip on narrow rail) */}
          <WatchlistPane
            watchlistSymbols={watchlistSymbols}
            underlyingQuotes={stableUnderlyingQuotes}
            underlyingQuoteDetails={stableUnderlyingQuoteDetails}
            marketPulse={stableMarketPulse}
            resolvedActiveSymbol={resolvedActiveSymbol}
            activeChainSymbol={activeChainSymbol}
            activeChainUnderlyingPriceSubCents={activeChainUnderlyingPriceSubCents}
            activeChainUnderlyingChangePct={activeChainUnderlyingChangePct}
            activeChainUnderlyingSparkline={stableActiveChainSparkline}
            openPositionCountBySymbol={openPositionCountBySymbol}
            positionSummaryBySymbol={positionSummaryBySymbol}
            activeActivityBySymbol={activeActivityBySymbol}
            equityDayDirectionBySymbol={equityDayDirectionBySymbol}
            showOnNarrowRail={true}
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
          equityPositions={equityPositions}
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
                  key={`${triggerPopoverPos.accountNumber}:${triggerPopoverPos.optionId}`}
                  position={triggerPopoverPos}
                  underlyingPriceSubCents={spot > 0 ? spot : null}
                  existingTriggers={triggerPopoverTriggers}
                  isLiveMode={isLiveMode}
                  isFrozenQuotes={isFrozenQuotes}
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
  (prev, next) => {
    for (const k of Object.keys(prev) as Array<keyof HoldingsPanelProps>) {
      if (k === 'snapshot') continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    for (const k of Object.keys(next) as Array<keyof HoldingsPanelProps>) {
      if (k === 'snapshot' || k in prev) continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    if (prev.snapshot === next.snapshot) return true;
    if (!prev.snapshot || !next.snapshot) return false;
    const ps = prev.snapshot;
    const ns = next.snapshot;
    return (
      ps.accounts === ns.accounts &&
      ps.activeAccountNumber === ns.activeAccountNumber &&
      ps.brokerOrders === ns.brokerOrders &&
      ps.equityOrders === ns.equityOrders &&
      ps.equityPositions === ns.equityPositions &&
      ps.isSimServer === ns.isSimServer &&
      ps.localOrders === ns.localOrders &&
      ps.marketPulse === ns.marketPulse &&
      ps.optionPositions === ns.optionPositions &&
      ps.policy === ns.policy &&
      ps.priceTriggers === ns.priceTriggers &&
      ps.realizedPnl === ns.realizedPnl &&
      ps.underlyingQuotes === ns.underlyingQuotes &&
      ps.underlyingQuoteDetails === ns.underlyingQuoteDetails &&
      ps.watchlistSymbols === ns.watchlistSymbols &&
      ps.activeChain?.symbol === ns.activeChain?.symbol &&
      ps.activeChain?.underlyingPriceSubCents === ns.activeChain?.underlyingPriceSubCents &&
      ps.activeChain?.underlyingChangePct === ns.activeChain?.underlyingChangePct &&
      ps.activeChain?.underlyingSparkline === ns.activeChain?.underlyingSparkline &&
      areWorkingOrderChainQuotesEqual(ps, ns) &&
      Math.floor((ps.serverNowMs ?? 0) / 60_000) === Math.floor((ns.serverNowMs ?? 0) / 60_000)
    );
  },
);
HoldingsPanel.displayName = 'HoldingsPanel';
