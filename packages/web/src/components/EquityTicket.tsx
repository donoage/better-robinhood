import React, {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  EQUITY_MIN_TICKS,
  computeNotionalCents,
  computeSideFavorableMidSubCents,
  formatCentsDisplay,
  formatSubCentsDisplay,
  getEquityMarketSessionStatus,
  parseDecimalToSubCents,
  roundToTick,
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  type CockpitSnapshot,
  type EquityMarketHours,
  type EquityOrderIntentInput,
  type EquityOrderType,
  type EquityPosition,
  type EquityPriceBookSnapshot,
  type EquityTimeInForce,
  type GuardEvaluation,
  type OptionSide,
} from '@better-robinhood/shared';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Layers,
  Minus,
  Plus,
  ShieldAlert,
  Zap,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { getEquityTicketFooterGate } from '../lib/executionGuards';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  sanitizeGuardrailMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { formatMax4EnUs, generateUuidV4 } from '../utils/format';
import { HoldConfirmButton } from './HoldConfirmButton';
import { TickerLogo } from './TickerLogo';
import { CockpitSelect, type CockpitSelectOption } from './CockpitSelect';

const EQUITY_SESSION_OPTIONS: readonly CockpitSelectOption<EquityMarketHours>[] = [
  { value: 'regular_hours', label: 'Regular (9:30–16:00)' },
  { value: 'extended_hours', label: 'Extended (7:00–20:00)' },
  { value: 'all_day_hours', label: '24-Hour Market' },
];

const EQUITY_TIF_OPTIONS: readonly CockpitSelectOption<EquityTimeInForce>[] = [
  { value: 'gfd', label: 'Day (GFD)' },
  { value: 'gtc', label: 'Good Til Cancel (GTC)' },
];

export interface EquityTicketHandle {
  triggerPrimarySubmit: () => void;
  cancelPendingConfirm: () => boolean;
}

export interface EquityTicketProps {
  snapshot: CockpitSnapshot | null;
  symbol: string;
  spotSubCents: number;
  position: EquityPosition | null;
  safetyMode: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isLiveMode: boolean;
  onSubmitEquityOrder: (refId: string, intent: EquityOrderIntentInput) => Promise<boolean>;
  onToggleTradingMode: (nextMode: 'READ_ONLY' | 'LIVE') => Promise<void>;
}

const SHARE_PRESETS = [1, 5, 10, 25, 100] as const;
const DOLLAR_PRESETS = [100, 500, 1000, 2500] as const;
const SELL_PCT_PRESETS = [
  { label: '25%', pct: 0.25 },
  { label: '50%', pct: 0.5 },
  { label: '75%', pct: 0.75 },
  { label: 'All', pct: 1 },
] as const;

export function computeSeededEquityStopPriceSubCents(
  spotSubCents: number,
  side: OptionSide,
): number {
  if (!Number.isFinite(spotSubCents) || spotSubCents <= 0) return 0;
  return roundToTick(
    side === 'buy' ? Math.round(spotSubCents * 1.01) : Math.round(spotSubCents * 0.99),
    EQUITY_MIN_TICKS,
    'nearest',
  );
}

/**
 * Floors a fractional share quantity to at most `decimals` places without ever rounding up
 * past `maxShares` (prevents `EXCEEDS_AVAILABLE_SHARES` on 5-6 decimal fractional holdings).
 */
export function floorEquityShares(
  qty: number,
  decimals = 6,
  maxShares?: number,
): number {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  const factor = 10 ** decimals;
  let floored = Math.floor(qty * factor + 1e-9) / factor;
  floored = Number(floored.toFixed(decimals));
  if (floored > qty) {
    floored = Number((Math.floor(qty * factor) / factor).toFixed(decimals));
  }
  if (maxShares !== undefined && Number.isFinite(maxShares) && floored > maxShares) {
    floored = Number((Math.floor(maxShares * factor) / factor).toFixed(decimals));
  }
  return Math.max(0, floored);
}

export function computeSellPresetEquityShares(availableShares: number, pct: number): number {
  if (!Number.isFinite(availableShares) || availableShares <= 0 || pct <= 0) return 0;
  if (pct >= 1) {
    return floorEquityShares(availableShares, 6, availableShares);
  }
  return floorEquityShares(availableShares * pct, 4, availableShares);
}

export function computeMaxSellEquityNotionalCents(
  refPriceSubCents: number,
  availableShares: number,
  pct = 1,
): number {
  if (
    !Number.isFinite(refPriceSubCents) ||
    refPriceSubCents <= 0 ||
    !Number.isFinite(availableShares) ||
    availableShares <= 0 ||
    pct <= 0
  ) {
    return 0;
  }
  const rawMaxCents = (refPriceSubCents * availableShares) / 100;
  let maxCents = Math.floor(rawMaxCents + 1e-9);
  while (maxCents > 0 && (maxCents * 100) / refPriceSubCents > availableShares + 1e-9) {
    maxCents -= 1;
  }
  if (pct >= 1) return Math.max(0, maxCents);
  return Math.max(0, Math.floor(maxCents * pct + 1e-9));
}

export const EquityTicket = React.memo(
  React.forwardRef<EquityTicketHandle, EquityTicketProps>(
    (
      {
        snapshot,
        symbol,
        spotSubCents,
        position,
        safetyMode,
        isFrozenQuotes,
        isLiveMode,
        onSubmitEquityOrder,
        onToggleTradingMode,
      },
      ref,
    ) => {
  const privacyMode = usePrivacyMode();
  const sym = symbol.trim().toUpperCase();
  const [side, setSide] = useState<OptionSide>('buy');
  const [orderType, setOrderType] = useState<EquityOrderType>('smart_chase');
  const [sizingMode, setSizingMode] = useState<'shares' | 'dollars'>('shares');
  const [qtyText, setQtyText] = useState<string>('10');
  const [dollarText, setDollarText] = useState<string>('500');
  const [limitPriceSubCents, setLimitPriceSubCents] = useState<number>(0);
  const [limitPriceDraft, setLimitPriceDraft] = useState<string>('');
  const [stopPriceSubCents, setStopPriceSubCents] = useState<number>(0);
  const [stopPriceDraft, setStopPriceDraft] = useState<string>('');
  const seededSymRef = useRef<string | null>(null);
  const seededStopSideRef = useRef<OptionSide | null>(null);
  const userEditedStopRef = useRef<boolean>(false);
  const userEditedStopBeforeEditRef = useRef<boolean>(false);
  const formatPriceDraft = useCallback(
    (subCents: number) =>
      subCents > 0
        ? (subCents / SUBCENTS_PER_DOLLAR).toFixed(subCents < SUBCENTS_PER_DOLLAR ? 4 : 2)
        : '',
    [],
  );
  const updateLimitPrice = useCallback(
    (nextSub: number) => {
      setLimitPriceSubCents(nextSub);
      setLimitPriceDraft(formatPriceDraft(nextSub));
    },
    [formatPriceDraft],
  );
  const updateStopPrice = useCallback(
    (nextSub: number) => {
      setStopPriceSubCents(nextSub);
      setStopPriceDraft(formatPriceDraft(nextSub));
    },
    [formatPriceDraft],
  );
  const [timeInForce, setTimeInForce] = useState<EquityTimeInForce>('gfd');
  const [marketHours, setMarketHours] = useState<EquityMarketHours>('regular_hours');
  const [ackCollarOverride, setAckCollarOverride] = useState(false);
  const [confirmEnableLive, setConfirmEnableLive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef<boolean>(false);
  const refIdRef = useRef<{ key: string; refId: string } | null>(null);
  const [previewEval, setPreviewEval] = useState<GuardEvaluation | null>(null);
  const [showL2, setShowL2] = useState(false);
  const [l2Book, setL2Book] = useState<EquityPriceBookSnapshot | null>(null);
  const [l2Loading, setL2Loading] = useState<boolean>(false);
  const userEditedMarketHoursRef = useRef<boolean>(false);
  const lastSessionSymRef = useRef<string | null>(null);
  const qtyBeforeEditRef = useRef<string>('10');
  const dollarBeforeEditRef = useRef<string>('500');
  const limitBeforeEditRef = useRef<number>(0);
  const stopBeforeEditRef = useRef<number>(0);
  const cancelLimitOnBlurRef = useRef<boolean>(false);
  const cancelStopOnBlurRef = useRef<boolean>(false);
  const [kbdConfirmWaiting, setKbdConfirmWaiting] = useState(false);
  const kbdConfirmWaitingRef = useRef(false);
  const kbdConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearKbdConfirm = useCallback(() => {
    if (kbdConfirmTimerRef.current !== null) {
      clearTimeout(kbdConfirmTimerRef.current);
      kbdConfirmTimerRef.current = null;
    }
    kbdConfirmWaitingRef.current = false;
    setKbdConfirmWaiting(false);
  }, []);

  const armKbdConfirm = useCallback(() => {
    clearKbdConfirm();
    kbdConfirmWaitingRef.current = true;
    setKbdConfirmWaiting(true);
    kbdConfirmTimerRef.current = setTimeout(() => {
      kbdConfirmTimerRef.current = null;
      kbdConfirmWaitingRef.current = false;
      setKbdConfirmWaiting(false);
    }, 8_000);
  }, [clearKbdConfirm]);

  useEffect(() => () => clearKbdConfirm(), [clearKbdConfirm]);

  const isSim = Boolean(snapshot?.isSimServer);

  useEffect(() => {
    if (isLiveMode) setConfirmEnableLive(false);
  }, [isLiveMode]);

  useEffect(() => {
    if (!confirmEnableLive) return;
    const t = window.setTimeout(() => setConfirmEnableLive(false), 6_000);
    return () => window.clearTimeout(t);
  }, [confirmEnableLive]);

  const handleEnableLiveClick = () => {
    if (isSim || confirmEnableLive) {
      setConfirmEnableLive(false);
      void onToggleTradingMode('LIVE');
    } else {
      setConfirmEnableLive(true);
    }
  };

  const serverNowMinuteMs = snapshot?.serverNowMs
    ? Math.floor(snapshot.serverNowMs / 60_000) * 60_000
    : 0;
  const session = useMemo(
    () => getEquityMarketSessionStatus(serverNowMinuteMs || Date.now()),
    [serverNowMinuteMs],
  );

  // Sync default marketHours with current session when symbol changes (respecting manual selection)
  useEffect(() => {
    if (lastSessionSymRef.current !== sym) {
      lastSessionSymRef.current = sym;
      userEditedMarketHoursRef.current = false;
    }
    if (userEditedMarketHoursRef.current) return;
    if (session.is24HourSession) setMarketHours('all_day_hours');
    else if (session.isExtendedHours) setMarketHours('extended_hours');
    else setMarketHours('regular_hours');
  }, [sym, session.is24HourSession, session.isExtendedHours]);

  const activeL2Book =
    l2Book && l2Book.symbol.trim().toUpperCase() === sym ? l2Book : null;
  const l2BidSub = activeL2Book?.bids?.[0]?.priceSubCents ?? 0;
  const l2AskSub = activeL2Book?.asks?.[0]?.priceSubCents ?? 0;
  const bidSub =
    l2BidSub > 0
      ? l2BidSub
      : position?.bidSubCents && position.bidSubCents > 0
        ? position.bidSubCents
        : spotSubCents;
  const askSub =
    l2AskSub > 0
      ? l2AskSub
      : position?.askSubCents && position.askSubCents > 0
        ? position.askSubCents
        : spotSubCents;
  const midSub = useMemo(
    () => computeSideFavorableMidSubCents(side, bidSub, askSub, EQUITY_MIN_TICKS, spotSubCents),
    [side, bidSub, askSub, spotSubCents],
  );

  // Seed limit & stop price on symbol switch AND when async quote first arrives (spotSubCents > 0);
  // re-seed untouched auto-populated stop price when switching Buy/Sell so Sell stops stay below spot.
  useEffect(() => {
    if (seededSymRef.current !== sym) {
      seededSymRef.current = null;
      seededStopSideRef.current = null;
      userEditedStopRef.current = false;
      setAckCollarOverride(false);
      if (spotSubCents <= 0) {
        updateLimitPrice(0);
        updateStopPrice(0);
      }
    }
    if (seededSymRef.current === null && spotSubCents > 0) {
      seededSymRef.current = sym;
      seededStopSideRef.current = side;
      updateLimitPrice(roundToTick(spotSubCents, EQUITY_MIN_TICKS, 'nearest'));
      updateStopPrice(computeSeededEquityStopPriceSubCents(spotSubCents, side));
    } else if (
      seededSymRef.current === sym &&
      spotSubCents > 0 &&
      !userEditedStopRef.current &&
      seededStopSideRef.current !== side
    ) {
      seededStopSideRef.current = side;
      updateStopPrice(computeSeededEquityStopPriceSubCents(spotSubCents, side));
    }
  }, [sym, spotSubCents, side, updateLimitPrice, updateStopPrice]);

  // Fetch L2 book when expanded (pauses automatically when window/tab is hidden or quotes frozen)
  useEffect(() => {
    setL2Book((prev) => (prev && prev.symbol.trim().toUpperCase() === sym ? prev : null));
    if (!showL2 || !sym || isFrozenQuotes) {
      setL2Loading(false);
      return;
    }
    let alive = true;
    let inFlight = false;
    let activeController: AbortController | null = null;
    setL2Loading(true);

    const load = async () => {
      if (!alive || inFlight) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      inFlight = true;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      try {
        const book = await cockpitApi.getEquityPriceBook(sym, controller.signal);
        if (alive && !controller.signal.aborted) {
          setL2Book(book);
          setL2Loading(false);
        }
      } catch {
        // Non-fatal: L2 book may be unavailable for some tickers or aborted on symbol switch/unmount
        if (alive && !controller.signal.aborted) {
          setL2Book(null);
          setL2Loading(false);
        }
      } finally {
        if (activeController === controller) {
          activeController = null;
          inFlight = false;
        }
      }
    };
    void load();
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void load();
    }, 3_000);
    const onVis = () => {
      if (!document.hidden) void load();
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      alive = false;
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVis);
      activeController?.abort();
    };
  }, [showL2, sym, isFrozenQuotes]);

  const activeAccountNumber = snapshot?.activeAccountNumber ?? '';
  const activeAccount = useMemo(
    () => snapshot?.accounts.find((a) => a.accountNumber === activeAccountNumber) ?? null,
    [snapshot?.accounts, activeAccountNumber],
  );
  const isAccountTradable = Boolean(activeAccount?.agenticAllowed);
  const eqBpCents = snapshot?.portfolio?.buyingPowerCents ?? 0;
  const availableShares = useMemo(() => {
    if (!position) return 0;
    if (position.availableQty !== undefined) return position.availableQty;
    return Math.max(0, position.quantity - (position.workingCloseQty ?? 0) - (position.collateralHeldQty ?? 0));
  }, [position]);

  const parsedShares = useMemo(() => {
    const n = Number(qtyText);
    return Number.isFinite(n) && n > 0 ? Number(n.toFixed(6)) : 0;
  }, [qtyText]);

  const parsedNotionalCents = useMemo(() => {
    const n = Number(dollarText);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
  }, [dollarText]);

  const effectiveOrderType: EquityOrderType = sizingMode === 'dollars' ? 'market' : orderType;

  const effectiveRefPriceSub =
    effectiveOrderType === 'limit' || effectiveOrderType === 'stop_limit'
      ? limitPriceSubCents || spotSubCents
      : effectiveOrderType === 'stop'
        ? stopPriceSubCents || spotSubCents
        : side === 'buy'
          ? askSub || spotSubCents
          : bidSub || spotSubCents;

  const estShares =
    sizingMode === 'shares'
      ? parsedShares
      : effectiveRefPriceSub > 0 && parsedNotionalCents > 0
        ? Number(((parsedNotionalCents * 100) / effectiveRefPriceSub).toFixed(4))
        : 0;

  const estNotionalCents =
    sizingMode === 'dollars'
      ? parsedNotionalCents
      : effectiveRefPriceSub > 0 && parsedShares > 0
        ? computeNotionalCents(effectiveRefPriceSub, parsedShares, 1)
        : 0;

  const bpPct = eqBpCents > 0 && estNotionalCents > 0 ? (estNotionalCents / eqBpCents) * 100 : 0;

  const requiresLimitPrice = effectiveOrderType === 'limit' || effectiveOrderType === 'stop_limit';
  const requiresStopPrice = effectiveOrderType === 'stop' || effectiveOrderType === 'stop_limit';
  const missingRequiredPrice =
    (requiresLimitPrice && limitPriceSubCents <= 0) ||
    (requiresStopPrice && stopPriceSubCents <= 0);

  const buildIntent = useCallback((): EquityOrderIntentInput | null => {
    if (!activeAccountNumber || !sym) return null;
    if (sizingMode === 'shares' && parsedShares <= 0) return null;
    if (sizingMode === 'dollars' && parsedNotionalCents <= 0) return null;
    if (requiresLimitPrice && limitPriceSubCents <= 0) return null;
    if (requiresStopPrice && stopPriceSubCents <= 0) return null;
    const normalizedLimitSubCents = requiresLimitPrice
      ? roundToTick(limitPriceSubCents, EQUITY_MIN_TICKS, 'nearest')
      : 0;
    const normalizedStopSubCents = requiresStopPrice
      ? roundToTick(stopPriceSubCents, EQUITY_MIN_TICKS, 'nearest')
      : 0;
    return {
      accountNumber: activeAccountNumber,
      symbol: sym,
      side,
      orderType: effectiveOrderType,
      ...(sizingMode === 'shares' ? { quantity: parsedShares } : { notionalCents: parsedNotionalCents }),
      limitPriceSubCents: normalizedLimitSubCents,
      ...(requiresStopPrice ? { stopPriceSubCents: normalizedStopSubCents } : {}),
      timeInForce: effectiveOrderType === 'market' ? 'gfd' : timeInForce,
      marketHours,
      skipBrokerReview: true,
      ackWideSpread: true,
      ackCollarOverride,
    };
  }, [
    activeAccountNumber,
    sym,
    sizingMode,
    parsedShares,
    parsedNotionalCents,
    requiresLimitPrice,
    requiresStopPrice,
    side,
    effectiveOrderType,
    limitPriceSubCents,
    stopPriceSubCents,
    timeInForce,
    marketHours,
    ackCollarOverride,
  ]);

  // Debounced preview check — clear stale preview immediately on input changes or error
  useEffect(() => {
    setPreviewEval(null);
    const intent = buildIntent();
    if (!intent || !snapshot || snapshot.transportState !== 'READY') {
      return;
    }
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      void cockpitApi
        .previewEquityOrder(intent, ctrl.signal)
        .then((res) => {
          if (!ctrl.signal.aborted) {
            setPreviewEval(res.evaluation);
          }
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            setPreviewEval(null);
          }
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [
    buildIntent,
    snapshot?.transportState,
    snapshot?.policy.mode,
    snapshot?.portfolio?.buyingPowerCents,
    position?.quantity,
    position?.collateralHeldQty,
    position?.workingCloseQty,
  ]);

  const blockingChecks = useMemo(
    () => (previewEval?.checks ?? []).filter((c) => !c.allowed && c.code !== 'READ_ONLY_MODE'),
    [previewEval],
  );
  const warningChecks = useMemo(
    () => (previewEval?.checks ?? []).filter((c) => c.allowed && c.severity === 'WARN'),
    [previewEval],
  );
  const needsCollarAck = blockingChecks.some((c) => c.requiresAck === 'COLLAR');
  // Fail-closed until broker equity capabilities confirm place_equity_order is available
  const hasPlaceEquityCap = snapshot?.equityCapabilities?.hasPlaceEquityOrder ?? false;
  const footerGate = useMemo(
    () =>
      getEquityTicketFooterGate({
        isAccountTradable,
        isLiveMode,
        isFrozenQuotes,
        hasPlaceEquityCap,
      }),
    [isAccountTradable, isLiveMode, isFrozenQuotes, hasPlaceEquityCap],
  );

  const displayLimitSubCents =
    limitPriceSubCents > 0
      ? roundToTick(limitPriceSubCents, EQUITY_MIN_TICKS, 'nearest')
      : limitPriceSubCents;
  const displayStopSubCents =
    stopPriceSubCents > 0
      ? roundToTick(stopPriceSubCents, EQUITY_MIN_TICKS, 'nearest')
      : stopPriceSubCents;
  const sizingInputKey = sizingMode === 'dollars' ? dollarText : qtyText;
  const equitySubmitKey = `${activeAccountNumber}:${sym}:${side}:${effectiveOrderType}:${sizingMode}:${sizingInputKey}:${requiresLimitPrice ? displayLimitSubCents : 0}:${requiresStopPrice ? displayStopSubCents : 0}:${marketHours}:${timeInForce}:${ackCollarOverride ? 1 : 0}`;

  const handleSubmit = useCallback(async () => {
    const intent = buildIntent();
    if (!intent || submittingRef.current) return;
    if (
      requiresLimitPrice &&
      intent.limitPriceSubCents !== undefined &&
      intent.limitPriceSubCents !== limitPriceSubCents
    ) {
      updateLimitPrice(intent.limitPriceSubCents);
    }
    if (
      requiresStopPrice &&
      intent.stopPriceSubCents !== undefined &&
      intent.stopPriceSubCents !== stopPriceSubCents
    ) {
      updateStopPrice(intent.stopPriceSubCents);
    }
    submittingRef.current = true;
    setSubmitting(true);
    if (!refIdRef.current || refIdRef.current.key !== equitySubmitKey) {
      refIdRef.current = { key: equitySubmitKey, refId: generateUuidV4() };
    }
    const refId = refIdRef.current.refId;
    try {
      const ok = await onSubmitEquityOrder(refId, intent);
      if (ok) {
        refIdRef.current = null;
        setAckCollarOverride(false);
        clearKbdConfirm();
      }
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [
    buildIntent,
    requiresLimitPrice,
    requiresStopPrice,
    limitPriceSubCents,
    stopPriceSubCents,
    updateLimitPrice,
    updateStopPrice,
    equitySubmitKey,
    onSubmitEquityOrder,
    clearKbdConfirm,
  ]);

  const submitDisabled =
    !isLiveMode ||
    !isAccountTradable ||
    !hasPlaceEquityCap ||
    isFrozenQuotes ||
    submitting ||
    estShares <= 0 ||
    missingRequiredPrice ||
    blockingChecks.length > 0;

  // Clear pending keyboard confirm whenever order key or safety mode shifts
  useEffect(() => {
    clearKbdConfirm();
  }, [equitySubmitKey, safetyMode, isLiveMode, clearKbdConfirm]);

  const triggerPrimarySubmit = useCallback(() => {
    if (submitDisabled || submittingRef.current) return;
    const requireTwoStepKbd =
      safetyMode !== 'ARMED_ONE_CLICK' ||
      (side === 'buy' && (orderType === 'market' || sizingMode === 'dollars'));
    if (requireTwoStepKbd) {
      if (kbdConfirmWaitingRef.current) {
        clearKbdConfirm();
        void handleSubmit();
      } else {
        armKbdConfirm();
      }
    } else {
      void handleSubmit();
    }
  }, [
    submitDisabled,
    safetyMode,
    side,
    orderType,
    sizingMode,
    clearKbdConfirm,
    armKbdConfirm,
    handleSubmit,
  ]);

  useImperativeHandle(
    ref,
    () => ({
      triggerPrimarySubmit,
      cancelPendingConfirm: () => {
        if (!kbdConfirmWaitingRef.current) return false;
        clearKbdConfirm();
        return true;
      },
    }),
    [triggerPrimarySubmit, clearKbdConfirm],
  );

  const handleMax = () => {
    if (sizingMode === 'dollars') {
      if (side === 'sell') {
        if (availableShares <= 0 || effectiveRefPriceSub <= 0) {
          setDollarText('0');
          return;
        }
        const maxCents = computeMaxSellEquityNotionalCents(effectiveRefPriceSub, availableShares, 1);
        setDollarText(maxCents > 0 ? (maxCents / 100).toFixed(2) : '0');
      } else {
        if (eqBpCents <= 0) {
          setDollarText('0');
          return;
        }
        setDollarText((eqBpCents / 100).toFixed(2));
      }
      return;
    }
    if (side === 'sell') {
      if (availableShares <= 0) {
        setQtyText('0');
        return;
      }
      setQtyText(String(floorEquityShares(availableShares, 6, availableShares)));
    } else if (effectiveRefPriceSub > 0 && eqBpCents > 0) {
      const maxSh = Math.floor((eqBpCents * 100) / effectiveRefPriceSub);
      setQtyText(String(Math.max(0, maxSh)));
    } else {
      setQtyText('0');
    }
  };

  const sellRealizedPnl = useMemo(() => {
    if (
      side !== 'sell' ||
      !position ||
      position.averageCostSubCents <= 0 ||
      estShares <= 0 ||
      effectiveRefPriceSub <= 0
    ) {
      return null;
    }
    const sellQty = Math.min(estShares, position.quantity > 0 ? position.quantity : estShares);
    const perShareSub = effectiveRefPriceSub - position.averageCostSubCents;
    const pnlCents = Math.round((perShareSub * sellQty) / 100);
    const pnlPct = (perShareSub / position.averageCostSubCents) * 100;
    return {
      sellQty,
      avgSub: position.averageCostSubCents,
      exitSub: effectiveRefPriceSub,
      pnlCents,
      pnlPct,
    };
  }, [side, position, estShares, effectiveRefPriceSub]);

  const sessionPillTone = session.isRegularHours
    ? 'bg-[#26A69A]/15 text-[#33B8AB] border-[#26A69A]/30'
    : session.isExtendedHours || session.is24HourSession
      ? 'bg-[#D4A14B]/15 text-[#E5B869] border-[#D4A14B]/30'
      : 'bg-white/[0.06] text-[#8F95A0] border-white/[0.1]';

  const submitLabel =
    sizingMode === 'dollars'
      ? `${side === 'buy' ? 'BUY' : 'SELL'} ${privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(parsedNotionalCents)} ${sym} MKT`
      : `${orderType === 'smart_chase' ? 'SMART ' : ''}${side === 'buy' ? 'BUY' : 'SELL'} ${privacyMode ? PRIVACY_MASK_QTY : estShares} ${sym}${
          orderType === 'limit' || orderType === 'stop_limit'
            ? ` @ ${formatSubCentsDisplay(displayLimitSubCents)}`
            : orderType === 'stop'
              ? ` STP ${formatSubCentsDisplay(displayStopSubCents)}`
              : ''
        }`;

  return (
    <div
      className="flex flex-col gap-2.5 px-3 py-2.5 text-xs select-none"
      data-equity-ticket="true"
    >
      {/* Header: Symbol, Live Spot & Equity Session Badge */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <TickerLogo symbol={sym} size={20} />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="font-display font-bold text-sm text-[#E8EAEE]">{sym}</span>
              <span className="px-1.5 py-0.5 rounded text-2xs font-mono-num uppercase bg-white/[0.06] text-[#9BA1AE]">
                SHARES
              </span>
            </div>
            <div className="font-mono-num text-compact text-[#8F95A0]">
              {position ? (
                <>
                  Held:{' '}
                  <span className="text-[#E8EAEE] font-semibold">
                    {privacyMode ? PRIVACY_MASK_QTY : `${formatMax4EnUs(position.quantity)} sh`}
                  </span>
                  {(position.collateralHeldQty ?? 0) > 0 && (
                    <span className="ml-1 text-[#E5B869]">
                      ({privacyMode ? PRIVACY_MASK_QTY : position.collateralHeldQty} CC locked)
                    </span>
                  )}
                </>
              ) : (
                'No shares held'
              )}
            </div>
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className="font-mono-num font-bold text-sm text-[#E8EAEE]">
            {spotSubCents > 0 ? formatSubCentsDisplay(spotSubCents) : '—'}
          </div>
          <span
            className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-2xs font-mono-num ${sessionPillTone}`}
          >
            <Clock className="w-2.5 h-2.5" />
            {session.isRegularHours
              ? 'RTH'
              : session.isExtendedHours
                ? 'EXT'
                : session.is24HourSession
                  ? '24H'
                  : 'CLOSED'}
          </span>
        </div>
      </div>

      {/* Buy / Sell Tabs */}
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          onClick={() => setSide('buy')}
          className={`py-2 rounded font-display font-bold text-xs tracking-wide transition-colors ${
            side === 'buy'
              ? 'bg-[#26A69A] text-[#0B1211] shadow-sm'
              : 'bg-[#181A1E] text-[#8F95A0] border border-white/[0.08] hover:text-[#E8EAEE]'
          }`}
        >
          Buy {sym}
        </button>
        <button
          type="button"
          onClick={() => setSide('sell')}
          className={`py-2 rounded font-display font-bold text-xs tracking-wide transition-colors ${
            side === 'sell'
              ? 'bg-[#D1594D] text-white shadow-sm'
              : 'bg-[#181A1E] text-[#8F95A0] border border-white/[0.08] hover:text-[#E8EAEE]'
          }`}
        >
          Sell {sym}
        </button>
      </div>

      {/* Order Type Selector */}
      <div className="grid grid-cols-5 gap-1 bg-[#111214] p-1 rounded border border-white/[0.07]">
        {(
          [
            ['smart_chase', 'SMART'],
            ['limit', 'Limit'],
            ['market', 'MKT'],
            ['stop', 'Stop'],
            ['stop_limit', 'StpLmt'],
          ] as const
        ).map(([val, label]) => {
          const disabledByDollars = sizingMode === 'dollars' && val !== 'market';
          return (
            <button
              key={val}
              type="button"
              disabled={disabledByDollars}
              onClick={() => setOrderType(val)}
              className={`py-1 rounded text-2xs font-semibold transition-colors flex items-center justify-center gap-0.5 ${
                effectiveOrderType === val && !disabledByDollars
                  ? 'bg-[#202328] text-[#E8EAEE] border border-white/[0.14]'
                  : disabledByDollars
                    ? 'text-[#4B515C] cursor-not-allowed'
                    : 'text-[#8F95A0] hover:text-[#E8EAEE]'
              }`}
            >
              {val === 'smart_chase' && <Zap className="w-2.5 h-2.5 text-[#D4A14B]" />}
              {label}
            </button>
          );
        })}
      </div>

      {/* Sizing: Shares vs $ Notional */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between text-compact">
          <div className="inline-flex rounded bg-[#111214] p-0.5 border border-white/[0.08]">
            <button
              type="button"
              onClick={() => setSizingMode('shares')}
              className={`px-2 py-0.5 rounded text-2xs font-semibold ${
                sizingMode === 'shares' ? 'bg-[#202328] text-[#E8EAEE]' : 'text-[#8F95A0]'
              }`}
            >
              Shares
            </button>
            <button
              type="button"
              onClick={() => setSizingMode('dollars')}
              className={`px-2 py-0.5 rounded text-2xs font-semibold ${
                sizingMode === 'dollars' ? 'bg-[#202328] text-[#E8EAEE]' : 'text-[#8F95A0]'
              }`}
            >
              Dollars ($)
            </button>
          </div>
          <span className="font-mono-num text-[#8F95A0]">
            Est.{' '}
            <strong className="text-[#E8EAEE]">
              {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(estNotionalCents)}
            </strong>
            {eqBpCents > 0 && (
              <span className="ml-1 text-[#646A75]">
                ({privacyMode ? '··%' : `${bpPct.toFixed(1)}%`} EQ BP)
              </span>
            )}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {sizingMode === 'shares' ? (
            <>
              <button
                type="button"
                aria-label="Decrease shares"
                disabled={parsedShares <= 1}
                onClick={() => setQtyText(String(Math.max(1, Math.ceil(parsedShares) - 1)))}
                className="p-1.5 rounded bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-white disabled:opacity-40"
              >
                <Minus className="w-3 h-3" />
              </button>
              <input
                type="number"
                min="0.0001"
                step="any"
                aria-label="Share quantity"
                value={qtyText}
                onFocus={() => {
                  qtyBeforeEditRef.current = qtyText;
                }}
                onChange={(e) => setQtyText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setQtyText(qtyBeforeEditRef.current);
                    e.currentTarget.blur();
                  }
                }}
                className="flex-1 min-w-0 px-2 py-1.5 rounded bg-[#111214] border border-white/[0.1] font-mono-num text-xs text-center text-[#E8EAEE] focus:outline-none focus:border-[#26A69A]"
              />
              <button
                type="button"
                aria-label="Increase shares"
                onClick={() => setQtyText(String(Math.max(1, Math.floor(parsedShares + 1))))}
                className="p-1.5 rounded bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-white"
              >
                <Plus className="w-3 h-3" />
              </button>
              <button
                type="button"
                onClick={handleMax}
                className="px-2 py-1.5 rounded bg-[#181A1E] border border-white/[0.08] font-mono-num text-2xs font-semibold text-[#9BA1AE] hover:text-white"
              >
                Max
              </button>
            </>
          ) : (
            <div className="flex-1 flex items-center gap-1.5 px-2 py-1.5 rounded bg-[#111214] border border-white/[0.1]">
              <span className="font-mono-num text-[#8F95A0]">$</span>
              <input
                type="number"
                min="1"
                step="any"
                aria-label="Dollar amount"
                value={dollarText}
                onFocus={() => {
                  dollarBeforeEditRef.current = dollarText;
                }}
                onChange={(e) => setDollarText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setDollarText(dollarBeforeEditRef.current);
                    e.currentTarget.blur();
                  }
                }}
                className="flex-1 min-w-0 bg-transparent font-mono-num text-xs text-[#E8EAEE] focus:outline-none"
              />
              <span className="font-mono-num text-2xs text-[#8F95A0]">
                ≈ {privacyMode ? PRIVACY_MASK_QTY : estShares} sh
              </span>
            </div>
          )}
        </div>

        {/* Quick Presets (Sell % close presets when holding shares) */}
        {side === 'sell' && availableShares > 0 ? (
          <div className="grid grid-cols-4 gap-1" data-testid="equity-sell-pct-presets">
            {SELL_PCT_PRESETS.map(({ label, pct }) => {
              if (sizingMode === 'dollars' && effectiveRefPriceSub > 0) {
                const targetCents = computeMaxSellEquityNotionalCents(
                  effectiveRefPriceSub,
                  availableShares,
                  pct,
                );
                const isSelected = Math.abs(parsedNotionalCents - targetCents) <= 1;
                return (
                  <button
                    key={label}
                    type="button"
                    onClick={() => setDollarText((targetCents / 100).toFixed(2))}
                    className={`py-1 rounded font-mono-num text-2xs border transition-colors ${
                      isSelected
                        ? 'bg-[#D1594D]/20 border-[#D1594D]/50 text-[#EDA199] font-semibold'
                        : 'bg-[#181A1E] border-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]'
                    }`}
                  >
                    {label}
                  </button>
                );
              }
              const targetShares = computeSellPresetEquityShares(availableShares, pct);
              const isSelected = Math.abs(parsedShares - targetShares) < 1e-6;
              return (
                <button
                  key={label}
                  type="button"
                  onClick={() => {
                    setSizingMode('shares');
                    setQtyText(String(targetShares));
                  }}
                  className={`py-1 rounded font-mono-num text-2xs border transition-colors ${
                    isSelected
                      ? 'bg-[#D1594D]/20 border-[#D1594D]/50 text-[#EDA199] font-semibold'
                      : 'bg-[#181A1E] border-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="grid grid-cols-5 gap-1">
            {sizingMode === 'shares'
              ? SHARE_PRESETS.map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => setQtyText(String(n))}
                    className={`py-1 rounded font-mono-num text-2xs border transition-colors ${
                      parsedShares === n
                        ? 'bg-[#26A69A]/20 border-[#26A69A]/50 text-[#33B8AB]'
                        : 'bg-[#181A1E] border-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]'
                    }`}
                  >
                    {n}
                  </button>
                ))
              : [
                  ...DOLLAR_PRESETS.map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setDollarText(String(d))}
                      className={`py-1 rounded font-mono-num text-2xs border transition-colors ${
                        parsedNotionalCents === d * 100
                          ? 'bg-[#26A69A]/20 border-[#26A69A]/50 text-[#33B8AB]'
                          : 'bg-[#181A1E] border-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]'
                      }`}
                    >
                      ${d}
                    </button>
                  )),
                  <button
                    key="all"
                    type="button"
                    onClick={handleMax}
                    className="py-1 rounded font-mono-num text-2xs border bg-[#181A1E] border-white/[0.07] text-[#8F95A0] hover:text-[#E8EAEE]"
                  >
                    Max
                  </button>,
                ]}
          </div>
        )}

        {/* Est. Realized P&L Strip when Selling Held Shares */}
        {sellRealizedPnl && (
          <div
            data-testid="equity-close-pnl-preview"
            className="px-2 py-1 rounded bg-[#181A1E] border border-white/[0.07] flex items-center justify-between gap-2 font-mono-num text-2xs"
          >
            <span className="text-[#8F95A0] truncate">
              Est. Realized P&amp;L · Avg {formatSubCentsDisplay(sellRealizedPnl.avgSub)} →{' '}
              {formatSubCentsDisplay(sellRealizedPnl.exitSub)}
            </span>
            <span
              className={`font-bold shrink-0 ${
                sellRealizedPnl.pnlCents > 0
                  ? 'text-[#33B8AB]'
                  : sellRealizedPnl.pnlCents < 0
                    ? 'text-[#E06D61]'
                    : 'text-[#C6CCD5]'
              }`}
            >
              {privacyMode
                ? PRIVACY_MASK_AMOUNT
                : formatCentsDisplay(sellRealizedPnl.pnlCents, true)}{' '}
              ({sellRealizedPnl.pnlPct >= 0 ? '+' : ''}
              {sellRealizedPnl.pnlPct.toFixed(1)}%)
            </span>
          </div>
        )}
      </div>

      {/* Limit Price Controls (Limit / Stop-Limit) */}
      {(effectiveOrderType === 'limit' || effectiveOrderType === 'stop_limit') && (
        <div className="space-y-1">
          <div className="flex items-center justify-between text-2xs text-[#8F95A0]">
            <span>LIMIT PRICE</span>
            <div className="flex gap-1">
              <button
                type="button"
                onClick={() => updateLimitPrice(roundToTick(bidSub, EQUITY_MIN_TICKS, 'down'))}
                className="px-1.5 py-0.5 rounded bg-[#181A1E] border border-white/[0.08] hover:text-white"
              >
                Bid
              </button>
              <button
                type="button"
                onClick={() => updateLimitPrice(midSub)}
                className="px-1.5 py-0.5 rounded bg-[#181A1E] border border-white/[0.08] hover:text-white"
              >
                Mid
              </button>
              <button
                type="button"
                onClick={() => updateLimitPrice(roundToTick(askSub, EQUITY_MIN_TICKS, 'up'))}
                className="px-1.5 py-0.5 rounded bg-[#181A1E] border border-white/[0.08] hover:text-white"
              >
                Ask
              </button>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => updateLimitPrice(stepPriceByTicks(limitPriceSubCents, -1, EQUITY_MIN_TICKS))}
              className="p-1.5 rounded bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-white"
            >
              <Minus className="w-3 h-3" />
            </button>
            <input
              type="number"
              step="any"
              aria-label="Equity limit price"
              value={limitPriceDraft}
              onFocus={() => {
                cancelLimitOnBlurRef.current = false;
                limitBeforeEditRef.current = limitPriceSubCents;
              }}
              onChange={(e) => {
                const raw = e.target.value;
                setLimitPriceDraft(raw);
                if (raw.trim() === '') {
                  setLimitPriceSubCents(0);
                  return;
                }
                try {
                  setLimitPriceSubCents(parseDecimalToSubCents(raw));
                } catch {
                  // allow mid-edit text like "12." or "0.000"
                }
              }}
              onBlur={() => {
                if (cancelLimitOnBlurRef.current) {
                  cancelLimitOnBlurRef.current = false;
                  updateLimitPrice(limitBeforeEditRef.current);
                  return;
                }
                if (limitPriceSubCents > 0) {
                  updateLimitPrice(roundToTick(limitPriceSubCents, EQUITY_MIN_TICKS, 'nearest'));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelLimitOnBlurRef.current = true;
                  updateLimitPrice(limitBeforeEditRef.current);
                  e.currentTarget.blur();
                }
              }}
              className="flex-1 min-w-0 px-2 py-1.5 rounded bg-[#111214] border border-white/[0.1] font-mono-num text-xs text-center text-[#E8EAEE] focus:outline-none focus:border-[#26A69A]"
            />
            <button
              type="button"
              onClick={() => updateLimitPrice(stepPriceByTicks(limitPriceSubCents, 1, EQUITY_MIN_TICKS))}
              className="p-1.5 rounded bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-white"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      {/* Stop Price Controls (Stop / Stop-Limit) */}
      {(effectiveOrderType === 'stop' || effectiveOrderType === 'stop_limit') && (
        <div className="space-y-1">
          <div className="text-2xs text-[#8F95A0]">STOP TRIGGER PRICE</div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => {
                userEditedStopRef.current = true;
                updateStopPrice(stepPriceByTicks(stopPriceSubCents, -1, EQUITY_MIN_TICKS));
              }}
              className="p-1.5 rounded bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-white"
            >
              <Minus className="w-3 h-3" />
            </button>
            <input
              type="number"
              step="any"
              aria-label="Equity stop price"
              value={stopPriceDraft}
              onFocus={() => {
                cancelStopOnBlurRef.current = false;
                stopBeforeEditRef.current = stopPriceSubCents;
                userEditedStopBeforeEditRef.current = userEditedStopRef.current;
              }}
              onChange={(e) => {
                const raw = e.target.value;
                userEditedStopRef.current = true;
                setStopPriceDraft(raw);
                if (raw.trim() === '') {
                  setStopPriceSubCents(0);
                  return;
                }
                try {
                  setStopPriceSubCents(parseDecimalToSubCents(raw));
                } catch {
                  // allow mid-edit
                }
              }}
              onBlur={() => {
                if (cancelStopOnBlurRef.current) {
                  cancelStopOnBlurRef.current = false;
                  userEditedStopRef.current = userEditedStopBeforeEditRef.current;
                  updateStopPrice(stopBeforeEditRef.current);
                  return;
                }
                if (stopPriceSubCents > 0) {
                  updateStopPrice(roundToTick(stopPriceSubCents, EQUITY_MIN_TICKS, 'nearest'));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  cancelStopOnBlurRef.current = true;
                  userEditedStopRef.current = userEditedStopBeforeEditRef.current;
                  updateStopPrice(stopBeforeEditRef.current);
                  e.currentTarget.blur();
                }
              }}
              className="flex-1 min-w-0 px-2 py-1.5 rounded bg-[#111214] border border-white/[0.1] font-mono-num text-xs text-center text-[#E8EAEE] focus:outline-none focus:border-[#D4A14B]"
            />
            <button
              type="button"
              onClick={() => {
                userEditedStopRef.current = true;
                updateStopPrice(stepPriceByTicks(stopPriceSubCents, 1, EQUITY_MIN_TICKS));
              }}
              className="p-1.5 rounded bg-[#181A1E] border border-white/[0.08] text-[#9BA1AE] hover:text-white"
            >
              <Plus className="w-3 h-3" />
            </button>
          </div>
        </div>
      )}

      {/* Session & TIF Row */}
      <div className="grid grid-cols-2 gap-1.5">
        <div className="space-y-0.5">
          <label
            id="equity-ticket-session-label"
            htmlFor="equity-ticket-session"
            className="block text-2xs text-[#8F95A0]"
          >
            SESSION
          </label>
          <CockpitSelect
            id="equity-ticket-session"
            aria-labelledby="equity-ticket-session-label"
            value={marketHours}
            options={EQUITY_SESSION_OPTIONS}
            onChange={(next) => {
              userEditedMarketHoursRef.current = true;
              setMarketHours(next);
            }}
            size="sm"
            mono
            triggerClassName="w-full !h-[26px] !text-2xs"
          />
        </div>
        <div className="space-y-0.5">
          <label
            id="equity-ticket-tif-label"
            htmlFor="equity-ticket-tif"
            className="block text-2xs text-[#8F95A0]"
          >
            TIME IN FORCE
          </label>
          <CockpitSelect
            id="equity-ticket-tif"
            aria-labelledby="equity-ticket-tif-label"
            value={timeInForce}
            disabled={effectiveOrderType === 'market'}
            options={EQUITY_TIF_OPTIONS}
            onChange={setTimeInForce}
            size="sm"
            mono
            triggerClassName="w-full !h-[26px] !text-2xs"
          />
        </div>
      </div>

      {/* Collapsible Equity L2 Book */}
      <div className="rounded border border-white/[0.07] bg-[#111214]">
        <button
          type="button"
          onClick={() => setShowL2((v) => !v)}
          className="w-full px-2 py-1.5 flex items-center justify-between text-2xs font-semibold text-[#9BA1AE] hover:text-[#E8EAEE]"
        >
          <span className="inline-flex items-center gap-1">
            <Layers className="w-3 h-3 text-[#26A69A]" />
            {sym} L2 Order Book
          </span>
          {showL2 ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
        </button>
        {showL2 && (
          <div className="px-2 pb-2 font-mono-num text-2xs border-t border-white/[0.06] pt-1.5">
            {l2Loading && !activeL2Book ? (
              <div className="text-center py-2 text-[#8F95A0]">Loading {sym} L2 book…</div>
            ) : !activeL2Book ||
              (activeL2Book.bids.length === 0 && activeL2Book.asks.length === 0) ? (
              <div className="text-center py-2 text-[#8F95A0]">
                No Level 2 depth available for {sym}
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-0.5">
                  <div className="text-[#26A69A] font-semibold">BIDS</div>
                  {activeL2Book.bids.slice(0, 5).map((lvl, idx) => (
                    <button
                      key={`b-${idx}`}
                      type="button"
                      onClick={() => {
                        setSizingMode('shares');
                        setOrderType('limit');
                        updateLimitPrice(lvl.priceSubCents);
                      }}
                      className="w-full flex justify-between hover:bg-white/[0.05] px-1 rounded"
                    >
                      <span className="text-[#33B8AB]">{formatSubCentsDisplay(lvl.priceSubCents)}</span>
                      <span className="text-[#8F95A0]">{lvl.quantity}</span>
                    </button>
                  ))}
                </div>
                <div className="space-y-0.5">
                  <div className="text-[#D1594D] font-semibold">ASKS</div>
                  {activeL2Book.asks.slice(0, 5).map((lvl, idx) => (
                    <button
                      key={`a-${idx}`}
                      type="button"
                      onClick={() => {
                        setSizingMode('shares');
                        setOrderType('limit');
                        updateLimitPrice(lvl.priceSubCents);
                      }}
                      className="w-full flex justify-between hover:bg-white/[0.05] px-1 rounded"
                    >
                      <span className="text-[#E06D61]">{formatSubCentsDisplay(lvl.priceSubCents)}</span>
                      <span className="text-[#8F95A0]">{lvl.quantity}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Preview Guardrail Warnings / Blocks */}
      {blockingChecks.length > 0 && (
        <div className="rounded border border-[#D1594D]/40 bg-[#D1594D]/10 px-2.5 py-2 space-y-1.5 text-compact text-[#F2B8B3]">
          {blockingChecks.slice(0, 2).map((c) => (
            <div key={c.code} className="flex items-start gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#E06D61]" />
              <span>{privacyMode ? sanitizeGuardrailMessage(c.code, c.message, true) : c.message}</span>
            </div>
          ))}
          {needsCollarAck && (
            <label className="flex items-center gap-1.5 text-2xs text-[#E8EAEE] cursor-pointer">
              <input
                type="checkbox"
                checked={ackCollarOverride}
                onChange={(e) => setAckCollarOverride(e.target.checked)}
              />
              Override 5% equity collar
            </label>
          )}
        </div>
      )}
      {blockingChecks.length === 0 && warningChecks.length > 0 && (
        <div
          role="status"
          className="rounded border border-[#D4A14B]/35 bg-[#D4A14B]/10 px-2.5 py-1.5 space-y-1 text-compact text-[#E6C27D]"
        >
          {warningChecks.slice(0, 2).map((c) => (
            <div key={c.code} className="flex items-start gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-[#D4A14B]" />
              <span>{privacyMode ? sanitizeGuardrailMessage(c.code, c.message, true) : c.message}</span>
            </div>
          ))}
        </div>
      )}

      {/* Footer Gate Banner (Primary Account / READ-ONLY / Quotes FROZEN / Unsupported) */}
      {footerGate.state === 'FROZEN' && footerGate.bannerMessage && (
        <div
          role="status"
          data-testid="equity-ticket-frozen-banner"
          className="px-2.5 py-1.5 rounded-[4px] bg-[#D1594D]/12 border border-[#D1594D]/35 text-compact text-[#EDA199] flex items-start gap-1.5"
        >
          <ShieldAlert className="w-3.5 h-3.5 text-[#D1594D] shrink-0 mt-0.5" />
          <span className="leading-snug">{footerGate.bannerMessage}</span>
        </div>
      )}
      {footerGate.state !== 'READY' &&
        footerGate.state !== 'FROZEN' &&
        footerGate.bannerMessage && (
          <div className="flex items-center justify-between gap-2 rounded border border-white/[0.08] bg-[#141517] px-2.5 py-1.5">
            <span className="text-compact text-[#8F95A0] inline-flex items-center gap-1.5">
              <AlertTriangle className="w-3.5 h-3.5 text-[#D4A14B]" />
              {footerGate.bannerMessage}
            </span>
            {footerGate.showEnableLiveAction && (
              <button
                type="button"
                onClick={handleEnableLiveClick}
                className={`px-2.5 py-1 rounded font-semibold text-2xs transition-colors ${
                  confirmEnableLive
                    ? 'bg-[#D4A14B] text-[#111214] font-bold'
                    : 'bg-[#26A69A] text-[#0B1211] hover:bg-[#33B8AB]'
                }`}
              >
                {confirmEnableLive ? 'Confirm LIVE?' : 'Enable LIVE'}
              </button>
            )}
          </div>
        )}

      {/* Primary Submit */}
      <HoldConfirmButton
        key={equitySubmitKey}
        label={
          kbdConfirmWaiting ? (
            <span className="inline-flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
              <span>⌘↵ Confirm {submitLabel}</span>
            </span>
          ) : (
            submitLabel
          )
        }
        tone={side === 'buy' ? 'emerald' : 'crimson'}
        mode={safetyMode}
        requireHoldEvenWhenOneClick={
          side === 'buy' && (orderType === 'market' || sizingMode === 'dollars')
        }
        holdDurationMs={
          side === 'buy' && (orderType === 'market' || sizingMode === 'dollars') ? 220 : 160
        }
        disabled={submitDisabled}
        disabledTitle={
          footerGate.disabledTitle ??
          (missingRequiredPrice ? 'Enter a valid limit/stop price before submitting' : undefined)
        }
        onExecute={() => handleSubmit()}
        dataTestId="equity-ticket-submit"
        className="w-full py-2.5 rounded font-display font-bold text-xs tracking-wide"
      />
    </div>
  );
    },
  ),
  (prev, next) => {
    for (const k of Object.keys(prev) as Array<keyof EquityTicketProps>) {
      if (k === 'snapshot') continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    for (const k of Object.keys(next) as Array<keyof EquityTicketProps>) {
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
      ps.equityCapabilities === ns.equityCapabilities &&
      ps.isSimServer === ns.isSimServer &&
      ps.policy === ns.policy &&
      ps.portfolio === ns.portfolio &&
      ps.transportState === ns.transportState &&
      Math.floor((ps.serverNowMs ?? 0) / 60_000) === Math.floor((ns.serverNowMs ?? 0) / 60_000)
    );
  },
);
EquityTicket.displayName = 'EquityTicket';
