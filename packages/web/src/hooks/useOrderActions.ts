import { useCallback, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import {
  computeSideFavorableMidSubCents,
  resolveOptionSessionRouting,
  roundToTick,
  TERMINAL_ORDER_STATES,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CockpitSnapshot,
  type CreatePriceTriggerRequest,
  type EquityOrderIntentInput,
  type EquityPosition,
  type LocalOrderRecord,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type OrderExecutionType,
  type SingleLegOrderIntent,
} from '@better-robinhood/shared';
import { ApiError, cockpitApi } from '../api/client';
import type { ExitPeg, RowFlashKind } from '../components/HoldingsPanel';
import type { ToastItem } from '../components/ModalsAndDrawers';
import {
  getExecutionBoundaryBlock,
  isOptionOvernightStaleRth,
  partitionFlattenAllOptions,
} from '../lib/executionGuards';
import { PRIVACY_MASK_QTY, redactSensitiveMessage } from '../state/privacyMode';
import { formatActionableError } from '../utils/errorCopy';
import { formatStrikeCompact, generateUuidV4 } from '../utils/format';
import { soundEngine } from '../utils/soundEngine';

const WORKING_STATES = WORKING_ORDER_STATE_SET;
const EQUITY_OPTION_ID_RE = /^eq:([A-Z0-9._-]{1,16})$/i;

export function parseEquityUnlockSymbol(optionId: string): string | null {
  const match = EQUITY_OPTION_ID_RE.exec(optionId.trim());
  return match ? match[1]!.toUpperCase() : null;
}

export async function dispatchUnlockReconciling(
  api: Pick<typeof cockpitApi, 'unlockEquitySymbol' | 'unlockReconciling'>,
  optionId: string,
  orderId?: string,
): Promise<{ isEquity: boolean; symbol: string | null }> {
  const equitySymbol = parseEquityUnlockSymbol(optionId);
  if (equitySymbol) {
    await api.unlockEquitySymbol(equitySymbol, orderId);
    return { isEquity: true, symbol: equitySymbol };
  }
  await api.unlockReconciling(optionId, orderId);
  return { isEquity: false, symbol: null };
}

function formatFlattenToastDetail(
  res: {
    cancelledOrdersCount?: number;
    cancelledTriggersCount?: number;
    qtyClosed?: number;
  },
  fallbackClosingText: string,
  privacyMode = false,
): string {
  const cancelledParts: string[] = [];
  const ordCount = res.cancelledOrdersCount ?? 0;
  const trigCount = res.cancelledTriggersCount ?? 0;
  if (ordCount > 0) {
    cancelledParts.push(`${ordCount} ${ordCount === 1 ? 'order' : 'orders'}`);
  }
  if (trigCount > 0) {
    cancelledParts.push(`${trigCount} ${trigCount === 1 ? 'trigger' : 'triggers'}`);
  }
  const closePart =
    typeof res.qtyClosed === 'number' && res.qtyClosed > 0
      ? `closing ${privacyMode ? PRIVACY_MASK_QTY : res.qtyClosed}×.`
      : fallbackClosingText;
  if (cancelledParts.length > 0) {
    return `Cancelled ${cancelledParts.join(' & ')} · ${closePart}`;
  }
  if (res.cancelledOrdersCount !== undefined || res.cancelledTriggersCount !== undefined) {
    return closePart.charAt(0).toUpperCase() + closePart.slice(1);
  }
  return `Cancelled working orders & triggers · ${closePart}`;
}

export function getFlattenFailureReason(res: {
  ok?: boolean;
  alreadyFlat?: boolean;
  haltedForManual?: boolean;
  reason?: string;
  order?: LocalOrderRecord;
}): string | null {
  const orderState = res.order?.state;
  const failedState =
    orderState === 'REJECTED' ||
    orderState === 'GUARD_REJECTED' ||
    orderState === 'NOT_FOUND_EXPIRED' ||
    orderState === 'NEEDS_MANUAL_INTERVENTION' ||
    (orderState === 'CANCELLED' && (res.order?.filledQuantity ?? 0) === 0 && !res.alreadyFlat);
  if (res.ok === false || res.haltedForManual || failedState) {
    return (
      res.reason ||
      res.order?.rejectReason ||
      (res.haltedForManual
        ? 'Halted for manual intervention'
        : failedState && orderState
          ? `Flatten order ${orderState.toLowerCase().replace(/_/g, ' ')}`
          : 'Flatten did not complete')
    );
  }
  return null;
}

export type EquityWalkOutcome =
  | { kind: 'replaced'; title: string }
  | { kind: 'already_filled' }
  | { kind: 'aborted'; title: string; detail: string };

export function evaluateEquityWalkOutcome(
  res: { ok?: boolean; aborted?: boolean; reason?: string; order?: { state?: string | null } } | null | undefined,
  newLimitPriceSubCents: number,
): EquityWalkOutcome {
  if (res?.ok === false || res?.aborted) {
    const orderState = res.order?.state?.trim() ?? '';
    const rawReason = res.reason?.trim() ?? '';
    if (
      orderState.toLowerCase() === 'filled' ||
      (res.aborted && /already filled/i.test(rawReason))
    ) {
      return { kind: 'already_filled' };
    }
    const detail =
      rawReason ||
      (orderState
        ? `Order state: ${orderState}`
        : 'Equity walk aborted before replacement');
    return {
      kind: 'aborted',
      title: 'Equity Walk Aborted',
      detail,
    };
  }
  return {
    kind: 'replaced',
    title: `Replaced Equity Limit @ $${(newLimitPriceSubCents / 10_000).toFixed(2)}`,
  };
}

export interface UseOrderActionsOptions {
  isFrozenQuotes: boolean;
  isChainLoadingRef?: MutableRefObject<boolean>;
  snapshotRef: MutableRefObject<CockpitSnapshot | null>;
  orderTypeRef: MutableRefObject<OrderExecutionType>;
  ticketQtyRef: MutableRefObject<number>;
  smartFastPaceRef: MutableRefObject<boolean>;
  smartFallbackToMarketRef: MutableRefObject<boolean>;
  privacyModeRef: MutableRefObject<boolean>;
  optimisticOrdersRef: MutableRefObject<Map<string, LocalOrderRecord>>;
  flatteningAllRef: MutableRefObject<boolean>;
  flatteningOptionIdsRef: MutableRefObject<Set<string>>;
  cancellingAllRef: MutableRefObject<boolean>;
  pendingWalkInFlightRef: MutableRefObject<Set<string>>;
  pendingCancelInFlightRef: MutableRefObject<Set<string>>;
  setSnapshot: Dispatch<SetStateAction<CockpitSnapshot | null>>;
  setIsCancellingAll: Dispatch<SetStateAction<boolean>>;
  setIsFlatteningAll: Dispatch<SetStateAction<boolean>>;
  setFlatteningOptionIds: Dispatch<SetStateAction<ReadonlySet<string>>>;
  setPendingCancels: Dispatch<SetStateAction<Set<string>>>;
  setPendingWalks: Dispatch<SetStateAction<Map<string, number>>>;
  triggerRowFlash: (optionId: string, kind: RowFlashKind) => void;
  pushToast: (level: ToastItem['level'], title: string, detail?: string) => void;
}

/**
 * Owns all live brokerage execution mutations (submit, direct ladder fire, quick buy/exit,
 * flatten single/contract/all, walk, cancel/cancel-all, reconciling unlock, and price triggers).
 */
export function useOrderActions(opts: UseOrderActionsOptions) {
  const {
    isFrozenQuotes,
    isChainLoadingRef,
    snapshotRef,
    orderTypeRef,
    ticketQtyRef,
    smartFastPaceRef,
    smartFallbackToMarketRef,
    privacyModeRef,
    optimisticOrdersRef,
    flatteningAllRef,
    flatteningOptionIdsRef,
    cancellingAllRef,
    pendingWalkInFlightRef,
    pendingCancelInFlightRef,
    setSnapshot,
    setIsCancellingAll,
    setIsFlatteningAll,
    setFlatteningOptionIds,
    setPendingCancels,
    setPendingWalks,
    triggerRowFlash,
    pushToast,
  } = opts;

  const flatteningEquitySymbolsRef = useRef<Set<string>>(new Set());

  const formatErrorDetail = useCallback((err: unknown, fallback?: string): string | undefined => {
    const raw = err instanceof Error ? err.message : fallback;
    if (!raw) return undefined;
    return privacyModeRef.current ? redactSensitiveMessage(raw) : raw;
  }, []);

  const handleSubmitOrder = useCallback(
    async (refId: string, intent: SingleLegOrderIntent): Promise<boolean> => {
      const snap = snapshotRef.current;
      const boundaryBlock = getExecutionBoundaryBlock({
        snapshot: snap,
        isFrozenQuotes,
        actionLabel: 'Order',
        targetAccountNumber: intent.accountNumber,
        overnightStaleRth: isOptionOvernightStaleRth(snap, intent.optionId),
      });
      if (boundaryBlock) {
        pushToast('warning', boundaryBlock.title, boundaryBlock.detail);
        return false;
      }
      const nowMs = Date.now();
      const expShort =
        intent.expirationDate.length >= 10
          ? `${intent.expirationDate.slice(5, 7)}/${intent.expirationDate.slice(8, 10)}`
          : intent.expirationDate;
      const optimisticId = `opt-${refId}`;
      const optimisticOrder: LocalOrderRecord = {
        id: optimisticId,
        refId,
        payloadHash: refId,
        brokerOrderId: null,
        parentOrderId: null,
        sagaId: null,
        accountNumber: intent.accountNumber,
        assetClass: 'option',
        symbol: intent.symbol,
        optionId: intent.optionId,
        contractLabel: `${intent.symbol} ${formatStrikeCompact(intent.strikeSubCents)}${
          intent.optionType === 'call' ? 'C' : 'P'
        } ${expShort}`,
        action: intent.action,
        orderType: intent.orderType,
        side: intent.action === 'BTO' || intent.action === 'BTC' ? 'buy' : 'sell',
        positionEffect: intent.action === 'BTO' || intent.action === 'STO' ? 'open' : 'close',
        quantity: intent.quantity,
        filledQuantity: 0,
        limitPriceSubCents: intent.limitPriceSubCents,
        multiplier: 100,
        state: 'SUBMITTING',
        rejectReason: null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };

      // Instant t=0ms tactile feedback + optimistic SUBMITTING local order
      soundEngine.playSubmit();
      triggerRowFlash(intent.optionId, 'submit');
      optimisticOrdersRef.current.set(refId, optimisticOrder);
      setSnapshot((cur) => {
        if (!cur) return cur;
        if (cur.localOrders.some((o) => o.refId === refId)) return cur;
        return { ...cur, localOrders: [optimisticOrder, ...cur.localOrders] };
      });

      try {
        const res = await cockpitApi.submitOrder({ refId, intent });
        optimisticOrdersRef.current.delete(refId);
        const serverOrder = res?.order;
        if (serverOrder) {
          setSnapshot((cur) => {
            if (!cur) return cur;
            if (cur.activeAccountNumber && serverOrder.accountNumber !== cur.activeAccountNumber) {
              return {
                ...cur,
                localOrders: cur.localOrders.filter((o) => o.id !== optimisticId),
              };
            }
            const idx = cur.localOrders.findIndex(
              (o) => o.id === serverOrder.id || o.refId === refId || o.id === optimisticId,
            );
            if (idx >= 0) {
              const existing = cur.localOrders[idx]!;
              // Never overwrite a newer/terminal authoritative server order delivered earlier via WS
              if (
                !existing.id.startsWith('opt-') &&
                (TERMINAL_ORDER_STATES.has(existing.state) ||
                  existing.updatedAtMs > serverOrder.updatedAtMs ||
                  existing.filledQuantity > serverOrder.filledQuantity)
              ) {
                return cur;
              }
              return {
                ...cur,
                localOrders: cur.localOrders.map((o, i) => (i === idx ? serverOrder : o)),
              };
            }
            return { ...cur, localOrders: [serverOrder, ...cur.localOrders] };
          });
        } else if (res?.ok === false) {
          setSnapshot((cur) =>
            cur
              ? {
                  ...cur,
                  localOrders: cur.localOrders.filter(
                    (o) => o.id !== optimisticId && o.refId !== refId,
                  ),
                }
              : cur,
          );
          return false;
        }
        return true;
      } catch (err) {
        optimisticOrdersRef.current.delete(refId);
        setSnapshot((cur) =>
          cur
            ? {
                ...cur,
                localOrders: cur.localOrders.filter((o) => o.id !== optimisticId),
              }
            : cur,
        );
        triggerRowFlash(intent.optionId, 'reject');
        soundEngine.playReject();
        const rawErr = formatActionableError(
          err instanceof Error ? err.message : 'Unable to submit order.',
        );
        pushToast(
          'error',
          'Order Rejected',
          privacyModeRef.current ? redactSensitiveMessage(rawErr) : rawErr,
        );
        return false;
      }
    },
    [isFrozenQuotes, pushToast, triggerRowFlash],
  );

  const handleDirectLadderOrder = useCallback(
    async (quote: OptionContractQuote, action: OptionAction) => {
      const snap = snapshotRef.current;
      const activeAccountNumber = snap?.activeAccountNumber;
      if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Direct Fire Blocked', 'Enable LIVE mode with an active account first.');
        return;
      }
      const activeAcct = snap.accounts.find((a) => a.accountNumber === activeAccountNumber);
      if (!activeAcct || !activeAcct.agenticAllowed) {
        pushToast('warning', 'Read-Only Account', 'Switch to Agentic account to route orders.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before routing orders.');
        return;
      }
      if (isChainLoadingRef?.current) {
        pushToast(
          'warning',
          'Chain Revalidating',
          'Wait for live option chain quotes to finish loading before Direct Fire.',
        );
        return;
      }
      if (quote.overnightStaleRth) {
        pushToast(
          'warning',
          'Stale Overnight Quote',
          'Overnight GTH quote is stale (awaiting live 24/5 mark) — Direct Fire blocked.',
        );
        return;
      }

      const isClose = action === 'STC' || action === 'BTC';
      const isBuy = action === 'BTO' || action === 'BTC';
      const currentOrderType = orderTypeRef.current;
      const heldPos = snap.optionPositions.find(
        (p) => p.optionId === quote.optionId && p.accountNumber === activeAccountNumber,
      );
      const nowMs = snap.serverNowMs || Date.now();
      const routing = resolveOptionSessionRouting({
        nowMs,
        symbol: quote.symbol,
        expirationDate: quote.expirationDate,
        settleOnOpen: quote.settleOnOpen ?? heldPos?.settleOnOpen,
        overnightMarkOnly: quote.overnightMarkOnly,
        overnightStaleRth: quote.overnightStaleRth,
        markSubCents: quote.markSubCents,
      });
      if (currentOrderType === 'market' && routing.marketOrdersBlocked) {
        pushToast(
          'warning',
          'Market Orders Disabled',
          'Market orders are disabled outside RTH — switch to SMART or Limit',
        );
        return;
      }
      const hasLiveQuoteOrMark =
        quote.bidSubCents > 0 || quote.askSubCents > 0 || quote.markSubCents > 0;
      if (!hasLiveQuoteOrMark) {
        pushToast(
          'warning',
          'No Live Quote',
          'Wait for a live option quote or GTH mark before routing.',
        );
        return;
      }
      const qty = isClose
        ? Math.max(1, Math.min(ticketQtyRef.current, heldPos?.availableQty ?? 1))
        : Math.max(1, ticketQtyRef.current);

      const rawPx =
        currentOrderType === 'smart_chase'
          ? computeSideFavorableMidSubCents(
              isBuy ? 'buy' : 'sell',
              quote.bidSubCents,
              quote.askSubCents,
              quote.minTicks,
              quote.markSubCents,
            )
          : isBuy
            ? quote.askSubCents > 0
              ? quote.askSubCents
              : quote.markSubCents
            : quote.bidSubCents > 0
              ? quote.bidSubCents
              : quote.markSubCents;
      const limitPriceSubCents = roundToTick(
        rawPx > 0 ? rawPx : quote.markSubCents,
        quote.minTicks,
        'nearest',
      );

      const allowMktFallback =
        !routing.marketOrdersBlocked &&
        smartFallbackToMarketRef.current &&
        (snap.policy.allowMarketOrders ?? true);

      const intent: SingleLegOrderIntent = {
        accountNumber: activeAccountNumber,
        optionId: quote.optionId,
        symbol: quote.symbol,
        strikeSubCents: quote.strikeSubCents,
        expirationDate: quote.expirationDate,
        optionType: quote.optionType,
        action,
        orderType: currentOrderType,
        quantity: qty,
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: routing.marketHours,
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: false,
        smartMaxSteps: smartFastPaceRef.current ? 2 : 3,
        smartFastPace: smartFastPaceRef.current,
        smartFallbackToMarket: allowMktFallback,
      };
      await handleSubmitOrder(generateUuidV4(), intent);
    },
    [handleSubmitOrder, isFrozenQuotes, pushToast],
  );

  const handleQuickBuy = useCallback(
    async (pos: OptionPosition, qty: number, peg: ExitPeg) => {
      const snap = snapshotRef.current;
      const activeAccountNumber = snap?.activeAccountNumber;
      if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Quick Buy Blocked', 'Enable LIVE mode with an active account first.');
        return;
      }
      const activeAcct = snap.accounts.find((a) => a.accountNumber === activeAccountNumber);
      if (
        !activeAcct ||
        !activeAcct.agenticAllowed ||
        !pos.tradable ||
        pos.accountNumber !== activeAccountNumber
      ) {
        pushToast('warning', 'Read-Only Account', 'Switch to Agentic account to route orders.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before routing orders.');
        return;
      }
      if (pos.overnightStaleRth) {
        pushToast(
          'warning',
          'Stale Overnight RTH Quote',
          'Overnight GTH quote is still using regular-hours closing mark — wait for live 24/5 mark.',
        );
        return;
      }
      const nowMs = snap.serverNowMs || Date.now();
      const routing = resolveOptionSessionRouting({
        nowMs,
        symbol: pos.symbol,
        expirationDate: pos.expirationDate,
        settleOnOpen: pos.settleOnOpen,
        overnightMarkOnly: pos.overnightMarkOnly,
        overnightStaleRth: pos.overnightStaleRth,
        markSubCents: pos.markSubCents,
      });
      if (peg === 'MKT' && routing.marketOrdersBlocked) {
        pushToast(
          'warning',
          'Market Orders Disabled',
          'Market orders are disabled outside RTH — switch to SMART or Limit',
        );
        return;
      }
      const hasLiveQuoteOrMark =
        pos.bidSubCents > 0 || pos.askSubCents > 0 || pos.markSubCents > 0;
      if (!hasLiveQuoteOrMark) {
        pushToast(
          'warning',
          'No Live Quote',
          'Wait for a live option quote or GTH mark before buying.',
        );
        return;
      }
      const buyOrderType: OrderExecutionType =
        peg === 'MKT' ? 'market' : peg === 'SMART' ? 'smart_chase' : 'limit';
      const rawPx =
        peg === 'BID'
          ? pos.bidSubCents
          : peg === 'ASK' || peg === 'MKT'
            ? pos.askSubCents
            : computeSideFavorableMidSubCents(
                'buy',
                pos.bidSubCents,
                pos.askSubCents,
                pos.minTicks,
                pos.markSubCents,
              );
      const limitPriceSubCents = roundToTick(
        rawPx > 0 ? rawPx : pos.markSubCents,
        pos.minTicks,
        'nearest',
      );
      const intent: SingleLegOrderIntent = {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        symbol: pos.symbol,
        strikeSubCents: pos.strikeSubCents,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        action: 'BTO',
        orderType: buyOrderType,
        quantity: Math.max(1, Math.trunc(qty)),
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: routing.marketHours,
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: false,
        smartMaxSteps: smartFastPaceRef.current ? 2 : 3,
        smartFastPace: smartFastPaceRef.current,
        smartFallbackToMarket:
          !routing.marketOrdersBlocked &&
          smartFallbackToMarketRef.current &&
          (snap.policy.allowMarketOrders ?? true),
      };
      await handleSubmitOrder(generateUuidV4(), intent);
    },
    [handleSubmitOrder, isFrozenQuotes, pushToast],
  );

  const handleQuickExit = useCallback(
    async (pos: OptionPosition, qty: number, peg: ExitPeg) => {
      const snap = snapshotRef.current;
      const activeAccountNumber = snap?.activeAccountNumber;
      if (!snap || !activeAccountNumber || snap.policy.mode !== 'LIVE') {
        pushToast('warning', 'Quick Exit Blocked', 'Enable LIVE mode with an active account first.');
        return;
      }
      if (isFrozenQuotes) {
        pushToast('warning', 'Quotes Frozen', 'Refresh telemetry before routing exits.');
        return;
      }
      const activeAcct = snap.accounts.find((a) => a.accountNumber === activeAccountNumber);
      if (
        !activeAcct ||
        !activeAcct.agenticAllowed ||
        !pos.tradable ||
        pos.accountNumber !== activeAccountNumber
      ) {
        pushToast('warning', 'Read-Only Position', 'Switch to Agentic account to route exits.');
        return;
      }
      if (pos.overnightStaleRth) {
        pushToast(
          'warning',
          'Stale Overnight RTH Quote',
          'Overnight GTH quote is still using regular-hours closing mark — wait for live 24/5 mark.',
        );
        return;
      }
      const nowMs = snap.serverNowMs || Date.now();
      const routing = resolveOptionSessionRouting({
        nowMs,
        symbol: pos.symbol,
        expirationDate: pos.expirationDate,
        settleOnOpen: pos.settleOnOpen,
        overnightMarkOnly: pos.overnightMarkOnly,
        overnightStaleRth: pos.overnightStaleRth,
        markSubCents: pos.markSubCents,
      });
      if (peg === 'MKT' && routing.marketOrdersBlocked) {
        pushToast(
          'warning',
          'Market Orders Disabled',
          'Market orders are disabled outside RTH — switch to SMART or Limit',
        );
        return;
      }
      const hasLiveQuoteOrMark =
        pos.bidSubCents > 0 || pos.askSubCents > 0 || pos.markSubCents > 0;
      if (!hasLiveQuoteOrMark) {
        pushToast(
          'warning',
          'No Live Quote',
          'Wait for a live option quote or GTH mark before exiting.',
        );
        return;
      }
      const action: OptionAction = pos.positionType === 'short' ? 'BTC' : 'STC';
      const isBuyExit = action === 'BTC';
      const exitOrderType: OrderExecutionType =
        peg === 'MKT' ? 'market' : peg === 'SMART' ? 'smart_chase' : 'limit';
      const rawPx =
        peg === 'BID'
          ? pos.bidSubCents
          : peg === 'ASK'
            ? pos.askSubCents
            : peg === 'MKT'
              ? isBuyExit
                ? pos.askSubCents
                : pos.bidSubCents
              : computeSideFavorableMidSubCents(
                  isBuyExit ? 'buy' : 'sell',
                  pos.bidSubCents,
                  pos.askSubCents,
                  pos.minTicks,
                  pos.markSubCents,
                );
      const limitPriceSubCents = roundToTick(
        rawPx > 0 ? rawPx : pos.markSubCents,
        pos.minTicks,
        'nearest',
      );
      const intent: SingleLegOrderIntent = {
        accountNumber: pos.accountNumber,
        optionId: pos.optionId,
        symbol: pos.symbol,
        strikeSubCents: pos.strikeSubCents,
        expirationDate: pos.expirationDate,
        optionType: pos.optionType,
        action,
        orderType: exitOrderType,
        quantity: qty,
        limitPriceSubCents,
        timeInForce: 'gfd',
        marketHours: routing.marketHours,
        skipBrokerReview: true,
        ack0dte: true,
        ackWideSpread: true,
        ackCollarOverride: peg === 'BID' || peg === 'ASK',
        smartMaxSteps: smartFastPaceRef.current ? 2 : 3,
        smartFastPace: smartFastPaceRef.current,
        smartFallbackToMarket:
          !routing.marketOrdersBlocked &&
          smartFallbackToMarketRef.current &&
          (snapshotRef.current?.policy.allowMarketOrders ?? true),
      };
      await handleSubmitOrder(generateUuidV4(), intent);
    },
    [handleSubmitOrder, isFrozenQuotes, pushToast],
  );

  const handleFlattenPosition = useCallback(
    async (pos: OptionPosition): Promise<boolean> => {
      const snap = snapshotRef.current;
      const boundaryBlock = getExecutionBoundaryBlock({
        snapshot: snap,
        isFrozenQuotes,
        actionLabel: 'Flatten',
        targetAccountNumber: pos.accountNumber,
        tradable: pos.tradable,
        overnightStaleRth: Boolean(pos.overnightStaleRth),
      });
      if (boundaryBlock) {
        pushToast('warning', boundaryBlock.title, boundaryBlock.detail);
        return false;
      }
      if (flatteningAllRef.current || flatteningOptionIdsRef.current.has(pos.optionId)) {
        return false;
      }
      flatteningOptionIdsRef.current.add(pos.optionId);
      setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      try {
        soundEngine.playSubmit();
        triggerRowFlash(pos.optionId, 'submit');
        const res = await cockpitApi.flattenPosition({
          accountNumber: pos.accountNumber,
          optionId: pos.optionId,
          aggressionTicks: 1,
          smartProtective: true,
        });
        const failReason = getFlattenFailureReason(res);
        if (failReason) {
          triggerRowFlash(pos.optionId, 'reject');
          soundEngine.playReject();
          pushToast(
            'error',
            `Flatten ${pos.symbol} Failed`,
            privacyModeRef.current ? redactSensitiveMessage(failReason) : failReason,
          );
          return false;
        } else if (res.alreadyFlat) {
          const alreadyMsg = res.reason ?? 'Position is already closed.';
          pushToast(
            'info',
            `${pos.symbol} Already Flat`,
            privacyModeRef.current ? redactSensitiveMessage(alreadyMsg) : alreadyMsg,
          );
          return true;
        } else {
          pushToast(
            'warning',
            `Flattening ${pos.symbol}`,
            formatFlattenToastDetail(res, 'closing remaining qty.', privacyModeRef.current),
          );
          return true;
        }
      } catch (err) {
        triggerRowFlash(pos.optionId, 'reject');
        soundEngine.playReject();
        const errMsg = err instanceof Error ? err.message : undefined;
        pushToast(
          'error',
          'Flatten Failed',
          errMsg && privacyModeRef.current ? redactSensitiveMessage(errMsg) : errMsg,
        );
        return false;
      } finally {
        flatteningOptionIdsRef.current.delete(pos.optionId);
        setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      }
    },
    [isFrozenQuotes, pushToast, triggerRowFlash],
  );

  const handleFlattenContract = useCallback(
    async (quote: OptionContractQuote, heldQty: number) => {
      const snap = snapshotRef.current;
      const preBlock = getExecutionBoundaryBlock({
        snapshot: snap,
        isFrozenQuotes,
        actionLabel: 'Flatten',
        overnightStaleRth: Boolean(quote.overnightStaleRth),
      });
      if (preBlock || !snap || !snap.activeAccountNumber) {
        if (preBlock) pushToast('warning', preBlock.title, preBlock.detail);
        return;
      }
      const activeAccountNumber = snap.activeAccountNumber;
      const matchedPos = snap.optionPositions.find(
        (p) => p.optionId === quote.optionId && p.accountNumber === activeAccountNumber,
      );
      if (!matchedPos || matchedPos.quantity <= 0) {
        pushToast('info', 'Position Already Flat', 'No open position found on active account.');
        return;
      }
      const posBlock = getExecutionBoundaryBlock({
        snapshot: snap,
        isFrozenQuotes,
        actionLabel: 'Flatten',
        targetAccountNumber: matchedPos.accountNumber,
        tradable: matchedPos.tradable,
        overnightStaleRth: Boolean(matchedPos.overnightStaleRth),
      });
      if (posBlock) {
        pushToast('warning', posBlock.title, posBlock.detail);
        return;
      }
      if (flatteningAllRef.current || flatteningOptionIdsRef.current.has(quote.optionId)) {
        return;
      }
      flatteningOptionIdsRef.current.add(quote.optionId);
      setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      const cp = quote.optionType === 'call' ? 'C' : 'P';
      const label = `${quote.symbol} ${formatStrikeCompact(quote.strikeSubCents)}${cp}`;
      try {
        soundEngine.playSubmit();
        triggerRowFlash(quote.optionId, 'submit');
        const res = await cockpitApi.flattenPosition({
          accountNumber: matchedPos.accountNumber,
          optionId: quote.optionId,
          aggressionTicks: 1,
          smartProtective: true,
        });
        const failReason = getFlattenFailureReason(res);
        if (failReason) {
          triggerRowFlash(quote.optionId, 'reject');
          soundEngine.playReject();
          pushToast(
            'error',
            `Flatten ${label} Failed`,
            privacyModeRef.current ? redactSensitiveMessage(failReason) : failReason,
          );
        } else if (res.alreadyFlat) {
          const alreadyMsg = res.reason ?? 'Position is already closed.';
          pushToast(
            'info',
            `${label} Already Flat`,
            privacyModeRef.current ? redactSensitiveMessage(alreadyMsg) : alreadyMsg,
          );
        } else {
          pushToast(
            'warning',
            `Flattening ${privacyModeRef.current ? PRIVACY_MASK_QTY : Math.abs(heldQty)}× ${label}`,
            formatFlattenToastDetail(
              res,
              'closing full contract position.',
              privacyModeRef.current,
            ),
          );
        }
      } catch (err) {
        triggerRowFlash(quote.optionId, 'reject');
        soundEngine.playReject();
        const errMsg = err instanceof Error ? err.message : undefined;
        pushToast(
          'error',
          `Flatten ${label} Failed`,
          errMsg && privacyModeRef.current ? redactSensitiveMessage(errMsg) : errMsg,
        );
      } finally {
        flatteningOptionIdsRef.current.delete(quote.optionId);
        setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
      }
    },
    [isFrozenQuotes, pushToast, triggerRowFlash],
  );

  const handleFlattenAllPositions = useCallback(async () => {
    const snap = snapshotRef.current;
    const preBlock = getExecutionBoundaryBlock({
      snapshot: snap,
      isFrozenQuotes,
      actionLabel: 'Flatten All',
    });
    if (preBlock || !snap || !snap.activeAccountNumber) {
      if (preBlock) pushToast('warning', preBlock.title, preBlock.detail);
      return;
    }
    const activeAccountNumber = snap.activeAccountNumber;
    if (flatteningAllRef.current) return;
    const allTradableOptions = snap.optionPositions.filter(
      (p) => p.accountNumber === activeAccountNumber && p.tradable && p.quantity > 0,
    );
    const {
      tradableOptions,
      skippedStaleOptions,
      skippedShortCallSymbols,
      skippedStaleLabels,
    } = partitionFlattenAllOptions(allTradableOptions, formatStrikeCompact);
    const tradableEquities = snap.equityPositions.filter(
      (p) => p.accountNumber === activeAccountNumber && p.tradable && p.quantity > 0,
    );
    if (
      allTradableOptions.length > 0 &&
      tradableOptions.length === 0 &&
      tradableEquities.length === 0
    ) {
      const staleBlock = getExecutionBoundaryBlock({
        snapshot: snap,
        isFrozenQuotes,
        actionLabel: 'Flatten All',
        overnightStaleRth: true,
      });
      if (staleBlock) pushToast('warning', staleBlock.title, staleBlock.detail);
      return;
    }
    if (tradableOptions.length === 0 && tradableEquities.length === 0) {
      pushToast('info', 'No Tradable Positions', 'Nothing open to flatten in active account.');
      return;
    }
    flatteningAllRef.current = true;
    setIsFlatteningAll(true);
    for (const pos of tradableOptions) {
      flatteningOptionIdsRef.current.add(pos.optionId);
    }
    setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
    try {
      soundEngine.playSubmit();
      for (const pos of tradableOptions) {
        triggerRowFlash(pos.optionId, 'submit');
      }
      // Step 1: Close all option positions first (releases any covered-call equity collateral)
      const optResults = await Promise.allSettled(
        tradableOptions.map((pos) =>
          cockpitApi.flattenPosition({
            accountNumber: pos.accountNumber,
            optionId: pos.optionId,
            aggressionTicks: 1,
            smartProtective: true,
          }),
        ),
      );
      // Track any short-call symbols that did not confirm FILLED (or alreadyFlat),
      // seeded with any skipped stale-overnight short calls so covered-call collateral isn't blindly raced
      const unfilledShortCallSymbols = new Set<string>(skippedShortCallSymbols);
      optResults.forEach((res, idx) => {
        const pos = tradableOptions[idx]!;
        if (pos.positionType === 'short' && pos.optionType === 'call') {
          const satisfied =
            res.status === 'fulfilled' &&
            (res.value?.order?.state === 'FILLED' || res.value?.alreadyFlat === true);
          if (!satisfied) {
            unfilledShortCallSymbols.add(pos.symbol.trim().toUpperCase());
          }
        }
      });

      // Step 2: Liquidate all tradable stock / ETF positions (server refreshes collateral positions when needed)
      const eqResults = await Promise.allSettled(
        tradableEquities.map((eq) => {
          const sym = eq.symbol.trim().toUpperCase();
          if ((eq.collateralHeldQty ?? 0) > 0 && unfilledShortCallSymbols.has(sym)) {
            return Promise.reject(
              new Error(
                `${sym} short call has not filled yet — shares remain locked as covered-call collateral`,
              ),
            );
          }
          return cockpitApi.flattenEquityPosition({
            accountNumber: eq.accountNumber,
            symbol: eq.symbol,
            aggressionTicks: 1,
          });
        }),
      );
      const failedLabels: string[] = [...skippedStaleLabels];
      let firstErrorMsg: string | null = null;
      optResults.forEach((res, idx) => {
        const pos = tradableOptions[idx]!;
        const cp = pos.optionType === 'call' ? 'C' : 'P';
        const contractLabel = `${pos.symbol} ${formatStrikeCompact(pos.strikeSubCents)}${cp}`;
        if (res.status === 'rejected') {
          triggerRowFlash(pos.optionId, 'reject');
          failedLabels.push(contractLabel);
          if (!firstErrorMsg && res.reason instanceof Error && res.reason.message) {
            firstErrorMsg = res.reason.message;
          }
          return;
        }
        const failReason = getFlattenFailureReason(res.value);
        if (failReason) {
          triggerRowFlash(pos.optionId, 'reject');
          failedLabels.push(contractLabel);
          if (!firstErrorMsg) {
            firstErrorMsg = failReason;
          }
        }
      });
      eqResults.forEach((res, idx) => {
        const eq = tradableEquities[idx]!;
        if (res.status === 'rejected') {
          failedLabels.push(`${eq.symbol} shares`);
          if (!firstErrorMsg && res.reason instanceof Error && res.reason.message) {
            firstErrorMsg = res.reason.message;
          }
          return;
        }
        const failReason = getFlattenFailureReason(res.value);
        if (failReason) {
          failedLabels.push(`${eq.symbol} shares`);
          if (!firstErrorMsg) {
            firstErrorMsg = failReason;
          }
        }
      });
      if (skippedStaleOptions.length > 0 && !firstErrorMsg) {
        firstErrorMsg = 'Skipped stale overnight GTH option quote(s) (awaiting live 24/5 mark)';
      }
      const totalAttempted =
        tradableOptions.length + skippedStaleOptions.length + tradableEquities.length;
      const failed = failedLabels.length;
      const succeeded = totalAttempted - failed;
      if (failed === 0) {
        pushToast(
          'warning',
          `Flatten All Dispatched (${succeeded})`,
          `Closing ${tradableOptions.length} option${tradableOptions.length === 1 ? '' : 's'} and ${tradableEquities.length} stock${tradableEquities.length === 1 ? '' : 's'}.`,
        );
      } else {
        soundEngine.playReject();
        const failedPreview = failedLabels.slice(0, 3).join(', ');
        const more = failedLabels.length > 3 ? ` +${failedLabels.length - 3} more` : '';
        const safeErrMsg =
          firstErrorMsg && privacyModeRef.current
            ? redactSensitiveMessage(firstErrorMsg)
            : firstErrorMsg;
        const detail = `${failedPreview}${more}${safeErrMsg ? ` — ${safeErrMsg}` : ''}`;
        pushToast(
          'error',
          succeeded === 0
            ? `Flatten All Failed (${failed})`
            : `Flatten All Partial (${succeeded}/${totalAttempted})`,
          detail,
        );
      }
    } finally {
      flatteningAllRef.current = false;
      setIsFlatteningAll(false);
      for (const pos of tradableOptions) {
        flatteningOptionIdsRef.current.delete(pos.optionId);
      }
      setFlatteningOptionIds(new Set(flatteningOptionIdsRef.current));
    }
  }, [isFrozenQuotes, pushToast, triggerRowFlash]);

  const handleWalkOrder = useCallback(
    async (order: BrokerOrder, newLimitPriceSubCents: number, ackCollarOverride = false) => {
      if (pendingWalkInFlightRef.current.has(order.brokerOrderId)) return;
      pendingWalkInFlightRef.current.add(order.brokerOrderId);
      setPendingWalks((prev) => {
        const next = new Map(prev);
        next.set(order.brokerOrderId, newLimitPriceSubCents);
        return next;
      });
      try {
        soundEngine.playGlassyTick();
        const res = await cockpitApi.walkOrder({
          brokerOrderId: order.brokerOrderId,
          newLimitPriceSubCents,
          ackCollarOverride,
        });
        if (res.ok === false || res.aborted) {
          if (res.aborted && /already filled/i.test(res.reason ?? '')) {
            // Order filled cleanly during walk/chase — let the authoritative fill toast handle notification
            return;
          }
          const optId = res.order?.optionId ?? order.legs[0]?.optionId;
          if (optId) {
            triggerRowFlash(optId, 'reject');
          }
          soundEngine.playReject();
          const rawWalkReason = res.reason ?? 'Walk aborted';
          pushToast(
            'warning',
            `Walk ${order.chainSymbol} Aborted`,
            privacyModeRef.current ? redactSensitiveMessage(rawWalkReason) : rawWalkReason,
          );
        } else {
          pushToast(
            'info',
            `Walking ${order.chainSymbol}`,
            `New limit $${(newLimitPriceSubCents / 10_000).toFixed(2)}`,
          );
        }
      } catch (err) {
        const optId = order.legs[0]?.optionId;
        if (optId) {
          triggerRowFlash(optId, 'reject');
        }
        soundEngine.playReject();
        const walkErr = err instanceof Error ? err.message : undefined;
        pushToast(
          'error',
          'Walk Failed',
          walkErr && privacyModeRef.current ? redactSensitiveMessage(walkErr) : walkErr,
        );
      } finally {
        pendingWalkInFlightRef.current.delete(order.brokerOrderId);
        setPendingWalks((prev) => {
          if (!prev.has(order.brokerOrderId)) return prev;
          const next = new Map(prev);
          next.delete(order.brokerOrderId);
          return next;
        });
      }
    },
    [pushToast, triggerRowFlash],
  );

  const handleCancelOrder = useCallback(
    async (brokerOrderId: string) => {
      if (pendingCancelInFlightRef.current.has(brokerOrderId)) return;
      pendingCancelInFlightRef.current.add(brokerOrderId);
      setPendingCancels((prev) => {
        const next = new Set(prev);
        next.add(brokerOrderId);
        return next;
      });
      try {
        soundEngine.playCancel();
        const res = await cockpitApi.cancelOrder(brokerOrderId);
        const rawBrokerState = res?.brokerState?.toLowerCase() ?? null;
        const terminalState: 'CANCELLED' | 'FILLED' | 'REJECTED' | null =
          res?.order?.state === 'CANCELLED' || rawBrokerState === 'cancelled' || rawBrokerState === 'canceled'
            ? 'CANCELLED'
            : res?.order?.state === 'FILLED' || rawBrokerState === 'filled'
              ? 'FILLED'
              : res?.order?.state === 'REJECTED' || rawBrokerState === 'rejected' || rawBrokerState === 'failed'
                ? 'REJECTED'
                : null;
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            brokerOrders: cur.brokerOrders.map((o) => {
              if (o.brokerOrderId !== brokerOrderId) return o;
              if (terminalState === 'CANCELLED') {
                return { ...o, state: 'cancelled', remainingQuantity: 0 };
              }
              if (terminalState === 'FILLED') {
                return {
                  ...o,
                  state: 'filled',
                  processedQuantity: o.quantity,
                  remainingQuantity: 0,
                };
              }
              if (terminalState === 'REJECTED') {
                return { ...o, state: 'rejected', remainingQuantity: 0 };
              }
              // Never downgrade an already-terminal order (e.g. settled via WS before HTTP resolved) back to pending_cancel
              if (!WORKING_STATES.has(o.state.toLowerCase()) || o.remainingQuantity <= 0) {
                return o;
              }
              return { ...o, state: 'pending_cancel' };
            }),
          };
        });
        if (terminalState === 'CANCELLED') {
          pushToast('info', 'Order Cancelled', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else if (terminalState === 'FILLED') {
          pushToast('info', 'Order Already Filled', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else if (terminalState === 'REJECTED') {
          pushToast('info', 'Order Already Rejected', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else {
          pushToast('info', 'Cancel Requested', `Order ${brokerOrderId.slice(0, 8)}… settling`);
        }
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Cancel Failed', formatErrorDetail(err));
      } finally {
        pendingCancelInFlightRef.current.delete(brokerOrderId);
        setPendingCancels((prev) => {
          if (!prev.has(brokerOrderId)) return prev;
          const next = new Set(prev);
          next.delete(brokerOrderId);
          return next;
        });
      }
    },
    [pushToast],
  );

  const handleCancelAll = useCallback(async () => {
    if (cancellingAllRef.current) return;
    cancellingAllRef.current = true;
    setIsCancellingAll(true);
    try {
      soundEngine.playCancel();
      const res = await cockpitApi.cancelAllOrders();
      const failedCount = res.failedCount ?? 0;
      if (res.ok === false || failedCount > 0) {
        soundEngine.playReject();
        pushToast(
          'error',
          'CANCEL ALL Incomplete',
          `Cancelled ${res.cancelledCount ?? 0} order(s), ${failedCount} failed — check Working tab.`,
        );
      } else {
        // Optimistically clear working order count in TopBar & Holdings immediately
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            brokerOrders: cur.brokerOrders.map((o) =>
              WORKING_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0
                ? { ...o, state: 'cancelled', remainingQuantity: 0 }
                : o,
            ),
            equityOrders: (cur.equityOrders ?? []).map((o) =>
              WORKING_STATES.has(o.state.toLowerCase()) && o.remainingQuantity > 0
                ? { ...o, state: 'cancelled', remainingQuantity: 0 }
                : o,
            ),
          };
        });
        setPendingCancels(new Set());
        if (res.cancelledCount === 0) {
          pushToast('info', 'No Working Orders', 'Kill-switch synced — 0 active working orders.');
        } else {
          pushToast(
            'warning',
            'CANCEL ALL Dispatched',
            res.cancelledCount !== undefined
              ? `Cancelled ${res.cancelledCount} working order(s).`
              : 'All working orders cancel requested.',
          );
        }
      }
    } catch (err) {
      soundEngine.playReject();
      pushToast('error', 'Cancel All Failed', formatErrorDetail(err));
    } finally {
      cancellingAllRef.current = false;
      setIsCancellingAll(false);
    }
  }, [pushToast]);

  const handleUnlockReconciling = useCallback(
    async (optionId: string, orderId?: string) => {
      try {
        const res = await dispatchUnlockReconciling(cockpitApi, optionId, orderId);
        soundEngine.playGlassyTick();
        pushToast(
          'success',
          res.isEquity && res.symbol ? `${res.symbol} Unlocked` : 'Contract Unlocked',
          'Manual verification recorded in audit ledger.',
        );
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Unlock Failed', formatErrorDetail(err));
      }
    },
    [pushToast],
  );

  const handleCreatePriceTrigger = useCallback(
    async (req: CreatePriceTriggerRequest) => {
      try {
        const created = await cockpitApi.createPriceTrigger(req);
        soundEngine.playGlassyTick();
        if (created.length > 0) {
          setSnapshot((cur) => {
            if (!cur) return cur;
            const createdIds = new Set(created.map((t) => t.id));
            const merged = [
              ...created,
              ...cur.priceTriggers.filter((t) => !createdIds.has(t.id)),
            ];
            return { ...cur, priceTriggers: merged };
          });
        }
        // Note: server broadcasts authoritative "Armed OCO Bracket / Price Trigger" WS toast — avoid duplicate toast!
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Trigger Creation Failed', formatErrorDetail(err));
        throw err;
      }
    },
    [pushToast],
  );


  const handleMovePriceTrigger = useCallback(
    async (triggerId: string, newTargetSubCents: number) => {
      try {
        await cockpitApi.movePriceTrigger(triggerId, newTargetSubCents);
        soundEngine.playGlassyTick();
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            priceTriggers: cur.priceTriggers.map((t) =>
              t.id === triggerId
                ? { ...t, targetUnderlyingSubCents: newTargetSubCents, consecutiveHits: 0 }
                : t,
            ),
          };
        });
        pushToast('info', `Moved trigger to $${(newTargetSubCents / 10_000).toFixed(2)}`);
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Failed to Move Trigger', formatErrorDetail(err));
        throw err;
      }
    },
    [pushToast],
  );

  const handleCancelPriceTrigger = useCallback(
    async (triggerId: string, cancelGroup = false) => {
      try {
        const res = await cockpitApi.cancelPriceTrigger(triggerId, cancelGroup);
        const cancelledResult = res?.cancelled;
        const nothingCancelled =
          res?.ok === false ||
          cancelledResult === false ||
          cancelledResult === 0 ||
          (Array.isArray(cancelledResult) && cancelledResult.length === 0);
        if (nothingCancelled) {
          pushToast(
            'warning',
            'Trigger Not Cancelled',
            'Trigger already fired or is no longer armed — check Orders for the resulting order.',
          );
          return;
        }
        soundEngine.playCancel();
        setSnapshot((cur) => {
          if (!cur) return cur;
          const target = cur.priceTriggers.find((t) => t.id === triggerId);
          const groupId = cancelGroup ? target?.ocoGroupId : null;
          return {
            ...cur,
            priceTriggers: cur.priceTriggers.map((t) =>
              t.id === triggerId || (groupId && t.ocoGroupId === groupId)
                ? { ...t, status: 'CANCELLED' as const }
                : t,
            ),
          };
        });
        pushToast(
          'info',
          cancelGroup ? 'OCO Bracket Cancelled' : 'Price Trigger Cancelled',
        );
      } catch (err) {
        soundEngine.playReject();
        if (
          err instanceof ApiError &&
          (err.code === 'TRIGGER_ALREADY_FIRED' || (err.status === 409 && /already fired/i.test(err.message)))
        ) {
          pushToast(
            'warning',
            'Trigger Already Fired',
            'The trigger fired before it could be cancelled — check Orders for the resulting order.',
          );
          return;
        }
        pushToast('error', 'Cancel Trigger Failed', formatErrorDetail(err));
      }
    },
    [pushToast],
  );

  const handleSubmitEquityOrder = useCallback(
    async (refId: string, intent: EquityOrderIntentInput): Promise<boolean> => {
      const boundaryBlock = getExecutionBoundaryBlock({
        snapshot: snapshotRef.current,
        isFrozenQuotes,
        actionLabel: 'Equity Order',
        targetAccountNumber: intent.accountNumber,
      });
      if (boundaryBlock) {
        pushToast('warning', boundaryBlock.title, boundaryBlock.detail);
        return false;
      }
      try {
        soundEngine.playSubmit();
        const res = await cockpitApi.submitEquityOrder({
          refId,
          intent: {
            ...intent,
            symbol: intent.symbol.trim().toUpperCase(),
            orderType: intent.orderType ?? 'limit',
            limitPriceSubCents: intent.limitPriceSubCents ?? 0,
            timeInForce: intent.timeInForce ?? 'gfd',
            marketHours: intent.marketHours ?? 'regular_hours',
            skipBrokerReview: intent.skipBrokerReview ?? true,
            ackWideSpread: intent.ackWideSpread ?? false,
            ackCollarOverride: intent.ackCollarOverride ?? false,
          },
        });
        const safeContractLabel = privacyModeRef.current
          ? redactSensitiveMessage(res.order.contractLabel)
          : res.order.contractLabel;
        if (res.order.state === 'FILLED') {
          soundEngine.playFill();
          pushToast(
            'success',
            `${intent.side.toUpperCase()} ${intent.symbol.toUpperCase()} Filled`,
            safeContractLabel,
          );
        } else {
          pushToast(
            'info',
            `${intent.side.toUpperCase()} ${intent.symbol.toUpperCase()} Submitted`,
            `${safeContractLabel} (${res.order.state})`,
          );
        }
        return true;
      } catch (err) {
        soundEngine.playReject();
        const rawMsg = err instanceof Error ? err.message : 'Equity order failed';
        const formatted = formatActionableError(rawMsg);
        pushToast(
          'error',
          `${intent.symbol.toUpperCase()} Order Rejected`,
          privacyModeRef.current ? redactSensitiveMessage(formatted || rawMsg) : (formatted || rawMsg),
        );
        return false;
      }
    },
    [isFrozenQuotes, pushToast],
  );

  const handleCancelEquityOrder = useCallback(
    async (brokerOrderId: string) => {
      if (pendingCancelInFlightRef.current.has(brokerOrderId)) return;
      pendingCancelInFlightRef.current.add(brokerOrderId);
      setPendingCancels((prev) => {
        const next = new Set(prev);
        next.add(brokerOrderId);
        return next;
      });
      try {
        soundEngine.playCancel();
        const res = await cockpitApi.cancelEquityOrder(brokerOrderId);
        const rawBrokerState = res?.brokerOrder?.state?.toLowerCase() ?? null;
        const terminalState =
          rawBrokerState === 'cancelled' || rawBrokerState === 'canceled'
            ? 'cancelled'
            : rawBrokerState === 'filled'
              ? 'filled'
              : rawBrokerState === 'rejected' || rawBrokerState === 'failed'
                ? 'rejected'
                : rawBrokerState === 'expired'
                  ? 'expired'
                  : null;
        setSnapshot((cur) => {
          if (!cur) return cur;
          return {
            ...cur,
            equityOrders: (cur.equityOrders ?? []).map((o) => {
              if (o.brokerOrderId !== brokerOrderId) return o;
              if (terminalState === 'filled') {
                return { ...o, state: 'filled', processedQuantity: o.quantity, remainingQuantity: 0 };
              }
              if (terminalState) {
                return { ...o, state: terminalState, remainingQuantity: 0 };
              }
              if (!WORKING_STATES.has(o.state.toLowerCase()) || o.remainingQuantity <= 0) {
                return o;
              }
              return { ...o, state: 'pending_cancel' };
            }),
          };
        });
        if (terminalState === 'cancelled') {
          pushToast('info', 'Equity Order Cancelled', `Order ${brokerOrderId.slice(0, 8)}…`);
        } else if (terminalState) {
          pushToast('info', `Equity Order Already ${terminalState}`, `Order ${brokerOrderId.slice(0, 8)}…`);
        } else {
          pushToast('info', 'Cancel Requested', `Order ${brokerOrderId.slice(0, 8)}… settling`);
        }
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Cancel Equity Order Failed', formatErrorDetail(err));
      } finally {
        pendingCancelInFlightRef.current.delete(brokerOrderId);
        setPendingCancels((prev) => {
          if (!prev.has(brokerOrderId)) return prev;
          const next = new Set(prev);
          next.delete(brokerOrderId);
          return next;
        });
      }
    },
    [formatErrorDetail, pushToast, setPendingCancels, setSnapshot],
  );

  const handleWalkEquityOrder = useCallback(
    async (brokerOrderId: string, newLimitPriceSubCents: number, ackCollarOverride = false) => {
      if (pendingWalkInFlightRef.current.has(brokerOrderId)) return;
      pendingWalkInFlightRef.current.add(brokerOrderId);
      setPendingWalks((prev) => {
        const next = new Map(prev);
        next.set(brokerOrderId, newLimitPriceSubCents);
        return next;
      });
      try {
        soundEngine.playGlassyTick();
        const res = await cockpitApi.walkEquityOrder({
          brokerOrderId,
          newLimitPriceSubCents,
          ackWideSpread: false,
          ackCollarOverride,
        });
        const outcome = evaluateEquityWalkOutcome(res, newLimitPriceSubCents);
        if (outcome.kind === 'already_filled') {
          return;
        }
        if (outcome.kind === 'aborted') {
          soundEngine.playReject();
          pushToast(
            'warning',
            outcome.title,
            privacyModeRef.current ? redactSensitiveMessage(outcome.detail) : outcome.detail,
          );
          return;
        }
        pushToast('info', outcome.title);
      } catch (err) {
        soundEngine.playReject();
        pushToast('error', 'Walk Equity Order Failed', formatErrorDetail(err));
      } finally {
        pendingWalkInFlightRef.current.delete(brokerOrderId);
        setPendingWalks((prev) => {
          if (!prev.has(brokerOrderId)) return prev;
          const next = new Map(prev);
          next.delete(brokerOrderId);
          return next;
        });
      }
    },
    [formatErrorDetail, pushToast, setPendingWalks],
  );

  const handleFlattenEquityPosition = useCallback(
    async (pos: EquityPosition, maxQuantity?: number): Promise<boolean> => {
      const snap = snapshotRef.current;
      const boundaryBlock = getExecutionBoundaryBlock({
        snapshot: snap,
        isFrozenQuotes,
        actionLabel: 'Flatten',
        targetAccountNumber: pos.accountNumber,
        tradable: pos.tradable,
      });
      if (boundaryBlock) {
        pushToast('warning', boundaryBlock.title, boundaryBlock.detail);
        return false;
      }
      const mutexKey = `${pos.accountNumber}:${pos.symbol.trim().toUpperCase()}`;
      if (flatteningAllRef.current || flatteningEquitySymbolsRef.current.has(mutexKey)) {
        return false;
      }
      flatteningEquitySymbolsRef.current.add(mutexKey);
      try {
        soundEngine.playSubmit();
        const res = await cockpitApi.flattenEquityPosition({
          accountNumber: pos.accountNumber,
          symbol: pos.symbol,
          aggressionTicks: 1,
          ...(maxQuantity !== undefined ? { maxQuantity } : {}),
        });
        const failReason = getFlattenFailureReason(res);
        if (failReason) {
          soundEngine.playReject();
          pushToast(
            'error',
            `Flatten ${pos.symbol} Failed`,
            privacyModeRef.current ? redactSensitiveMessage(failReason) : failReason,
          );
          return false;
        } else if (res.alreadyFlat) {
          const alreadyMsg = res.reason ?? 'Position is already closed.';
          pushToast(
            'info',
            `${pos.symbol} Already Flat`,
            privacyModeRef.current ? redactSensitiveMessage(alreadyMsg) : alreadyMsg,
          );
          return true;
        }
        pushToast(
          'warning',
          maxQuantity !== undefined
            ? `Selling ${privacyModeRef.current ? PRIVACY_MASK_QTY : maxQuantity} ${pos.symbol}`
            : `Flattening ${pos.symbol} Shares`,
          'Order routed to Robinhood MCP.',
        );
        return true;
      } catch (err) {
        soundEngine.playReject();
        const errMsg = err instanceof Error ? err.message : 'Flatten equity failed';
        pushToast(
          'error',
          `Flatten ${pos.symbol} Failed`,
          privacyModeRef.current ? redactSensitiveMessage(errMsg) : errMsg,
        );
        return false;
      } finally {
        flatteningEquitySymbolsRef.current.delete(mutexKey);
      }
    },
    [isFrozenQuotes, pushToast],
  );

  return {
    handleSubmitOrder,
    handleDirectLadderOrder,
    handleQuickBuy,
    handleQuickExit,
    handleFlattenPosition,
    handleFlattenContract,
    handleFlattenAllPositions,
    handleWalkOrder,
    handleCancelOrder,
    handleCancelAll,
    handleUnlockReconciling,
    handleCreatePriceTrigger,
    handleMovePriceTrigger,
    handleCancelPriceTrigger,
    handleSubmitEquityOrder,
    handleCancelEquityOrder,
    handleWalkEquityOrder,
    handleFlattenEquityPosition,
  };
}
