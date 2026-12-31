import React, { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  computeDte,
  computeEstimatedShortCollateralCents,
  computeMidSubCents,
  computeNotionalCents,
  computeSideFavorableMidSubCents,
  computeSpreadBps,
  CONTRACT_LOCKING_STATES,
  formatCentsDisplay,
  getTickForPrice,
  isTightOneTickSpread,
  parseDecimalToSubCents,
  resolveOptionSessionRouting,
  roundToTick,
  stepPriceByTicks,
  SUBCENTS_PER_DOLLAR,
  WORKING_ORDER_STATE_SET,
  type BrokerOrder,
  type CockpitSnapshot,
  type EquityPriceBookSnapshot,
  type GuardEvaluation,
  type OptionAction,
  type OptionContractQuote,
  type OptionPosition,
  type OrderExecutionType,
  type SingleLegOrderIntent,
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
  Star,
  X,
  Zap,
} from 'lucide-react';
import { cockpitApi } from '../api/client';
import {
  PRIVACY_MASK_AMOUNT,
  PRIVACY_MASK_QTY,
  sanitizeGuardrailMessage,
  usePrivacyMode,
} from '../state/privacyMode';
import { type ExecutionSafetyMode } from '../hooks/useHoldAction';
import { estimateOptionPopPct } from '../lib/chartsAndAnalytics';
import {
  formatDteBadge,
  formatExpNumeric,
  formatIntEnUs,
  formatStrikeCompact,
  formatSubCentsPlain,
  generateUuidV4,
  getActionMeta,
  GTH_MARK_BADGE_LABEL,
} from '../utils/format';
import { HoldConfirmButton, type HoldButtonTone } from './HoldConfirmButton';
import { PayoffChart } from './PayoffChart';
import { SpreadGauge } from './SpreadGauge';
import { TickerLogo } from './TickerLogo';

export interface QuickTicketHandle {
  pegBid: () => void;
  pegMid: () => void;
  pegAsk: () => void;
  stepTick: (delta: -1 | 1) => void;
  adjustQty: (delta: -1 | 1) => void;
  triggerPrimarySubmit: () => void;
  cancelPendingConfirm: () => boolean;
}

export interface QuickTicketProps {
  snapshot: CockpitSnapshot | null;
  quote: OptionContractQuote | null;
  siblingQuote: OptionContractQuote | null;
  underlyingPriceSubCents: number;
  position: OptionPosition | null;
  action: OptionAction;
  orderType: OrderExecutionType;
  limitPriceSubCents: number;
  quantity: number;
  safetyMode: ExecutionSafetyMode;
  isFrozenQuotes: boolean;
  isLiveMode: boolean;
  onChangeAction: (action: OptionAction) => void;
  onChangeOrderType: (type: OrderExecutionType) => void;
  onChangeLimitPrice: (priceSubCents: number) => void;
  onChangeQuantity: (qty: number) => void;
  onFlipCallPut?: (target: 'call' | 'put') => void;
  onSubmitOrder: (refId: string, intent: SingleLegOrderIntent) => Promise<boolean>;
  onWalkOrder?: (
    order: BrokerOrder,
    newLimitSubCents: number,
    ackCollarOverride?: boolean,
  ) => Promise<void>;
  onCancelOrder?: (brokerOrderId: string) => Promise<void>;
  onToggleTradingMode: (nextMode: 'READ_ONLY' | 'LIVE') => Promise<void>;
  onCloseBlade?: () => void;
  smartFastPace?: boolean;
  smartFallbackToMarket?: boolean;
  onChangeSmartFastPace?: (next: boolean) => void;
  onChangeSmartFallbackToMarket?: (next: boolean) => void;
  previewRefreshNonce?: number;
}

const DETERMINISTIC_PREVIEW_BLOCK_CODES: ReadonlySet<string> = new Set([
  'READ_ONLY_MODE',
  'AGENTIC_TRADING_DISABLED',
  'MARKET_CLOSED',
  'PRE_MARKET_MARKET_ORDER_BLOCKED',
  'EXTENDED_HOURS_MARKET_ORDER_BLOCKED',
  'CONTRACT_EXPIRED',
  'SHORT_OPTIONS_DISABLED',
  'NO_LONG_POSITION_TO_CLOSE',
  'EXCEEDS_AVAILABLE_LONG_QTY',
  'NO_SHORT_POSITION_TO_CLOSE',
  'EXCEEDS_AVAILABLE_SHORT_QTY',
  'CONFLICTING_OPEN_SIDE_EXISTING_LONG',
  'CONFLICTING_OPEN_SIDE_EXISTING_SHORT',
  'INSUFFICIENT_OPTIONS_BUYING_POWER',
  'MAX_ORDER_NOTIONAL_EXCEEDED',
  'MAX_DAILY_OPEN_NOTIONAL_EXCEEDED',
  'MAX_CONTRACTS_EXCEEDED',
]);

const SHARED_SECONDARY_PREVIEW_BLOCK_CODES: ReadonlySet<string> = new Set([
  'READ_ONLY_MODE',
  'SCHEMA_MISMATCH',
  'TRANSPORT_NOT_READY',
  'ACCOUNT_NOT_FOUND',
  'AGENTIC_TRADING_DISABLED',
  'MARKET_CLOSED',
  'CONTRACT_EXPIRED',
  'CONTRACT_LOCKED',
  'QUOTE_UNAVAILABLE',
  'QUOTE_FROZEN',
  'CROSSED_QUOTE',
  'STALE_OVERNIGHT_RTH_QUOTE',
  'PORTFOLIO_UNAVAILABLE',
  'SHORT_OPTIONS_DISABLED',
  'NO_LONG_POSITION_TO_CLOSE',
  'EXCEEDS_AVAILABLE_LONG_QTY',
  'NO_SHORT_POSITION_TO_CLOSE',
  'EXCEEDS_AVAILABLE_SHORT_QTY',
  'CONFLICTING_OPEN_SIDE_EXISTING_LONG',
  'CONFLICTING_OPEN_SIDE_EXISTING_SHORT',
  'MAX_DAILY_OPEN_NOTIONAL_EXCEEDED',
  'INSUFFICIENT_OPTIONS_BUYING_POWER',
  'MAX_CONTRACTS_EXCEEDED',
]);

export const SMART_FAST_PACE_STORAGE_KEY = 'rh_cockpit_smart_fast_pace_v1';
export const SMART_FALLBACK_MKT_STORAGE_KEY = 'rh_cockpit_smart_fallback_mkt_v1';

function readBoolStorage(key: string): boolean {
  try {
    return window.localStorage.getItem(key)?.trim().toLowerCase() === 'true';
  } catch {
    return false;
  }
}

function writeBoolStorage(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? 'true' : 'false');
  } catch {
    // ignore storage errors
  }
}

const ACTION_TONES: Record<OptionAction, HoldButtonTone> = {
  BTO: 'emerald',
  STC: 'crimson',
  STO: 'crimson',
  BTC: 'emerald',
};

function formatIvPercent(iv: number | null | undefined): string {
  if (iv == null || !Number.isFinite(iv) || iv <= 0) return '—';
  // Broker/MCP impliedVolatility is always a decimal fraction (e.g. 0.35 = 35%, 3.5 = 350%)
  return `${Math.round(iv * 100)}%`;
}

function formatCompactPerContractDollars(dollars: number): string {
  if (!Number.isFinite(dollars) || dollars <= 0) return '0';
  const rounded = Math.round(dollars * 100) / 100;
  return Math.abs(rounded - Math.round(rounded)) < 0.005
    ? String(Math.round(rounded))
    : rounded.toFixed(2);
}

export const QuickTicket = React.memo(
  React.forwardRef<QuickTicketHandle, QuickTicketProps>(
    (
      {
        snapshot,
        quote,
        siblingQuote,
        underlyingPriceSubCents,
        position,
        action,
        orderType,
        limitPriceSubCents,
        quantity,
        safetyMode,
        isFrozenQuotes,
        isLiveMode,
        onChangeAction,
        onChangeOrderType,
        onChangeLimitPrice,
        onChangeQuantity,
        onFlipCallPut,
        onSubmitOrder,
        onWalkOrder,
        onCancelOrder,
        onToggleTradingMode,
        onCloseBlade,
        smartFastPace: controlledSmartFastPace,
        smartFallbackToMarket: controlledSmartFallbackToMarket,
        onChangeSmartFastPace,
        onChangeSmartFallbackToMarket,
        previewRefreshNonce = 0,
      },
      ref,
    ) => {
      const serverNowMinuteMs = snapshot?.serverNowMs
        ? Math.floor(snapshot.serverNowMs / 60_000) * 60_000
        : 0;

      const [priceInputText, setPriceInputText] = useState(() =>
        formatSubCentsPlain(limitPriceSubCents),
      );
      const priceInputTextRef = useRef(priceInputText);
      const [isEditingPrice, setIsEditingPrice] = useState(false);
      const [qtyInputText, setQtyInputText] = useState(() => String(quantity));
      const qtyInputTextRef = useRef(qtyInputText);
      const [isEditingQty, setIsEditingQty] = useState(false);
      const [timeInForce, setTimeInForce] = useState<'gfd' | 'gtc'>('gfd');
      const [localSmartFastPace, setLocalSmartFastPace] = useState<boolean>(() =>
        readBoolStorage(SMART_FAST_PACE_STORAGE_KEY),
      );
      const [localSmartFallbackToMarket, setLocalSmartFallbackToMarket] = useState<boolean>(() =>
        readBoolStorage(SMART_FALLBACK_MKT_STORAGE_KEY),
      );
      const smartFastPace = controlledSmartFastPace ?? localSmartFastPace;
      const smartFallbackToMarket = controlledSmartFallbackToMarket ?? localSmartFallbackToMarket;

      const handleToggleSmartFastPace = useCallback(() => {
        const next = !smartFastPace;
        if (onChangeSmartFastPace) {
          onChangeSmartFastPace(next);
        } else {
          setLocalSmartFastPace(next);
          writeBoolStorage(SMART_FAST_PACE_STORAGE_KEY, next);
        }
      }, [smartFastPace, onChangeSmartFastPace]);

      const handleToggleSmartFallbackToMarket = useCallback(() => {
        const next = !smartFallbackToMarket;
        if (onChangeSmartFallbackToMarket) {
          onChangeSmartFallbackToMarket(next);
        } else {
          setLocalSmartFallbackToMarket(next);
          writeBoolStorage(SMART_FALLBACK_MKT_STORAGE_KEY, next);
        }
      }, [smartFallbackToMarket, onChangeSmartFallbackToMarket]);
      const [payoffExpanded, setPayoffExpanded] = useState(true);
      const privacyMode = usePrivacyMode();
      const [l2Expanded, setL2Expanded] = useState(false);
      const [l2Book, setL2Book] = useState<EquityPriceBookSnapshot | null>(null);
      const [l2Loading, setL2Loading] = useState(false);
      const [starPending, setStarPending] = useState(false);
      const [localStarredOverride, setLocalStarredOverride] = useState<Record<string, boolean>>({});
      const [submitting, setSubmitting] = useState(false);
      const [preview, setPreview] = useState<GuardEvaluation | null>(null);
      const previewScopeKeyRef = useRef<string>('');
      const [confirmEnableLive, setConfirmEnableLive] = useState(false);
      const [hasScrollBelow, setHasScrollBelow] = useState(false);

      // Synchronous submission mutex (prevents same-frame double-submit)
      const submittingRef = useRef(false);
      // Per-logical-order RFC 4122 UUIDv4 refIds (primary + secondary MKT/SMART override)
      const refIdRef = useRef<string>(generateUuidV4());
      const secondaryRefIdRef = useRef<string>(generateUuidV4());
      const priceInputRef = useRef<HTMLInputElement | null>(null);
      const qtyInputRef = useRef<HTMLInputElement | null>(null);
      const cancelPriceOnBlurRef = useRef(false);
      const cancelQtyOnBlurRef = useRef(false);
      const qtyBeforeEditRef = useRef<number>(quantity);
      const userEditedLimitRef = useRef<string | null>(null);
      const ticketBodyScrollRef = useRef<HTMLDivElement | null>(null);

      // Keyboard 2-step state for Cmd/Ctrl+Enter in SAFE mode (no 1Hz nowMs polling!)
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

      useEffect(() => {
        if (isLiveMode) setConfirmEnableLive(false);
      }, [isLiveMode]);

      // On-demand Level 2 Order Book fetch (ONLY when L2 drawer is expanded — 0 background polling!)
      const activeQuoteSymbol = quote?.symbol ?? null;
      useEffect(() => {
        if (!l2Expanded || !activeQuoteSymbol) {
          setL2Loading(false);
          return;
        }
        const controller = new AbortController();
        setL2Book((prev) =>
          prev && prev.symbol.toUpperCase() === activeQuoteSymbol.toUpperCase() ? prev : null,
        );
        setL2Loading(true);
        cockpitApi
          .getEquityPriceBook(activeQuoteSymbol, controller.signal)
          .then((book) => {
            if (!controller.signal.aborted) {
              setL2Book(book);
            }
          })
          .catch(() => {
            if (!controller.signal.aborted) setL2Book(null);
          })
          .finally(() => {
            if (!controller.signal.aborted) setL2Loading(false);
          });
        return () => controller.abort();
      }, [l2Expanded, activeQuoteSymbol]);

      // Track whether scrollable ticket body has overflow below the fold (shows subtle bottom fade cue)
      const updateTicketBodyScrollCue = useCallback(() => {
        const el = ticketBodyScrollRef.current;
        if (!el) {
          setHasScrollBelow(false);
          return;
        }
        const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
        setHasScrollBelow(remaining > 18);
      }, []);

      // Smoothly reveal all 5 Level 2 depth rows when expanded AND after async L2 data hydrates!
      useEffect(() => {
        if (!l2Expanded || l2Loading) return;
        const raf = window.requestAnimationFrame(() => {
          const el = ticketBodyScrollRef.current;
          if (!el) return;
          if (typeof el.scrollTo === 'function') {
            el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          } else {
            el.scrollTop = el.scrollHeight;
          }
          updateTicketBodyScrollCue();
        });
        return () => window.cancelAnimationFrame(raf);
      }, [l2Expanded, l2Loading, l2Book?.asOfMs, updateTicketBodyScrollCue]);

      useEffect(() => {
        updateTicketBodyScrollCue();
        const el = ticketBodyScrollRef.current;
        if (!el) return;
        const onScroll = () => updateTicketBodyScrollCue();
        el.addEventListener('scroll', onScroll, { passive: true });
        const ro =
          typeof ResizeObserver !== 'undefined'
            ? new ResizeObserver(() => updateTicketBodyScrollCue())
            : null;
        ro?.observe(el);
        return () => {
          el.removeEventListener('scroll', onScroll);
          ro?.disconnect();
        };
      }, [
        updateTicketBodyScrollCue,
        quote?.optionId,
        action,
        orderType,
        payoffExpanded,
        l2Expanded,
        l2Loading,
        l2Book?.asOfMs,
      ]);

      // Clear local star overrides whenever authoritative snapshot watchlist syncs or account changes
      useEffect(() => {
        setLocalStarredOverride({});
      }, [snapshot?.optionWatchlistIds, snapshot?.activeAccountNumber]);

      const isContractStarred = Boolean(
        quote &&
          (localStarredOverride[quote.optionId] !== undefined
            ? localStarredOverride[quote.optionId]
            : snapshot?.optionWatchlistIds?.includes(quote.optionId)),
      );

      const handleToggleStarContract = useCallback(async () => {
        if (!quote || starPending) return;
        const optId = quote.optionId;
        const nextStar = !isContractStarred;
        const posType: 'long' | 'short' = action === 'STO' || action === 'BTC' ? 'short' : 'long';
        let failed = false;
        let serverMatchesCurrentSnap = false;
        setStarPending(true);
        setLocalStarredOverride((prev) => ({ ...prev, [optId]: nextStar }));
        try {
          const res = nextStar
            ? await cockpitApi.starOption(optId, posType)
            : await cockpitApi.unstarOption(optId, posType);
          const snapHas = Boolean(snapshot?.optionWatchlistIds?.includes(optId));
          const serverHas = res.optionWatchlistIds.includes(optId);
          serverMatchesCurrentSnap = serverHas === snapHas;
        } catch {
          failed = true;
        } finally {
          setStarPending(false);
          if (failed || serverMatchesCurrentSnap) {
            setLocalStarredOverride((prev) => {
              if (!(optId in prev)) return prev;
              const next = { ...prev };
              delete next[optId];
              return next;
            });
          }
        }
      }, [quote, starPending, isContractStarred, action, snapshot?.optionWatchlistIds]);

      useEffect(() => {
        if (!confirmEnableLive) return;
        const t = setTimeout(() => setConfirmEnableLive(false), 6_000);
        return () => clearTimeout(t);
      }, [confirmEnableLive]);

      // Sync input text when limitPriceSubCents updates externally
      useEffect(() => {
        if (!isEditingPrice) {
          const next = formatSubCentsPlain(limitPriceSubCents);
          priceInputTextRef.current = next;
          setPriceInputText(next);
        }
      }, [limitPriceSubCents, isEditingPrice]);

      // Sync qty input draft when quantity updates externally (presets, +/-, close clamps)
      useEffect(() => {
        if (!isEditingQty) {
          const next = String(quantity);
          qtyInputTextRef.current = next;
          setQtyInputText(next);
        }
      }, [quantity, isEditingQty]);

      // Reset editing flag if switching away from pinned limit mode
      useEffect(() => {
        if (orderType !== 'limit') {
          setIsEditingPrice(false);
        }
      }, [orderType]);

      const smartMaxSteps = smartFastPace ? 2 : 3;
      const pinnedLimitForKey = orderType === 'limit' ? limitPriceSubCents : 0;

      const policy = snapshot?.policy;
      const effectiveCaps = snapshot?.effectiveCaps;
      const allowMarketOrders = policy?.allowMarketOrders ?? true;
      const activeAccountNumber = snapshot?.activeAccountNumber ?? '';
      const activeAccount = activeAccountNumber
        ? (snapshot?.accounts.find((a) => a.accountNumber === activeAccountNumber) ?? null)
        : null;
      const isAccountTradable = Boolean(activeAccount?.agenticAllowed);
      const optBpCents = snapshot?.portfolio?.optionsBuyingPowerCents ?? 0;
      const isSim = snapshot?.isSimServer ?? false;

      const heldLongQty = position && position.positionType === 'long' ? position.availableQty : 0;
      const heldShortQty = position && position.positionType === 'short' ? position.availableQty : 0;

      const canStc = heldLongQty > 0;
      const canBtc = heldShortQty > 0;
      const canSto = policy?.allowShortOptions ?? true;

      const isCloseAction = action === 'STC' || action === 'BTC';
      const isBuySide = action === 'BTO' || action === 'BTC';

      const dte = quote
        ? computeDte(quote.expirationDate, serverNowMinuteMs || Date.now())
        : 1;
      const is0Dte = dte <= 0;
      const quoteSessionNowMs = serverNowMinuteMs || Date.now();
      const quoteRouting = quote
        ? resolveOptionSessionRouting({
            nowMs: quoteSessionNowMs,
            symbol: quote.symbol,
            expirationDate: quote.expirationDate,
            settleOnOpen: quote.settleOnOpen ?? position?.settleOnOpen,
            overnightMarkOnly: quote.overnightMarkOnly,
            overnightStaleRth: quote.overnightStaleRth,
            markSubCents: quote.markSubCents,
          })
        : null;
      const quoteMarketSession = quoteRouting?.session ?? null;
      const isQuoteAllHoursQueued = Boolean(quoteRouting?.isAllHoursQueued);
      const hasGthLiveMark = Boolean(quoteRouting?.hasGthLiveMark);
      const isLiveGthSession = Boolean(quoteRouting?.isLiveGth);
      const isQuoteExtendedOrAllHours = Boolean(quoteRouting?.isExtendedOrAllHours);
      const effectiveTimeInForce: 'gfd' | 'gtc' = orderType === 'market' ? 'gfd' : timeInForce;
      const effectiveMarketHours: 'regular_hours' | 'regular_curb_hours' =
        quoteRouting?.marketHours ?? 'regular_hours';
      const isMktFallbackDisabledOutsideRth = Boolean(quoteRouting?.marketOrdersBlocked);
      const effectiveSmartFallbackToMarket =
        smartFallbackToMarket && allowMarketOrders && !isMktFallbackDisabledOutsideRth;

      // Clear any armed keyboard confirm if safety mode or LIVE routing shifts
      useEffect(() => {
        clearKbdConfirm();
      }, [safetyMode, isLiveMode, clearKbdConfirm]);

      // Regenerate refIds & clear keyboard confirm when logical order or active account changes (stable across idle ticks!)
      useEffect(() => {
        refIdRef.current = generateUuidV4();
        secondaryRefIdRef.current = generateUuidV4();
        clearKbdConfirm();
      }, [
        activeAccountNumber,
        quote?.optionId,
        action,
        orderType,
        quantity,
        pinnedLimitForKey,
        effectiveTimeInForce,
        effectiveMarketHours,
        smartMaxSteps,
        smartFastPace,
        effectiveSmartFallbackToMarket,
        clearKbdConfirm,
      ]);

      const sideFavorableMidSubCents = quote
        ? computeSideFavorableMidSubCents(
            isBuySide ? 'buy' : 'sell',
            quote.bidSubCents,
            quote.askSubCents,
            quote.minTicks,
            quote.markSubCents,
          )
        : 0;
      const liveMidSubCents = sideFavorableMidSubCents;
      const liveMarkSubCents = quote
        ? quote.markSubCents > 0
          ? quote.markSubCents
          : liveMidSubCents
        : 0;
      const safeBidSubCents =
        quote && quote.bidSubCents > 0
          ? roundToTick(quote.bidSubCents, quote.minTicks, 'down')
          : 0;
      const safeAskSubCents =
        quote && quote.askSubCents > 0
          ? roundToTick(quote.askSubCents, quote.minTicks, 'up')
          : 0;
      const safeMarkSubCents =
        quote && quote.markSubCents > 0
          ? roundToTick(quote.markSubCents, quote.minTicks, 'nearest')
          : 0;
      const liveTouchSubCents = quote
        ? isBuySide
          ? safeAskSubCents > 0
            ? safeAskSubCents
            : safeMarkSubCents
          : safeBidSubCents > 0
            ? safeBidSubCents
            : safeMarkSubCents
        : 0;
      const hasBothSidesNbbo = Boolean(safeBidSubCents > 0 && safeAskSubCents > 0);
      const limitTickSubCents = quote
        ? getTickForPrice(Math.max(100, limitPriceSubCents), quote.minTicks)
        : 100;
      const isTightSpread = Boolean(
        quote &&
          (safeBidSubCents <= 0 ||
            safeAskSubCents <= 0 ||
            isTightOneTickSpread(quote.bidSubCents, quote.askSubCents, quote.minTicks)),
      );
      const smartStartSubCents = hasGthLiveMark
        ? safeMarkSubCents
        : isTightSpread
          ? liveTouchSubCents
          : sideFavorableMidSubCents;
      const smartImprovementSubCents =
        !isTightSpread && quote && hasBothSidesNbbo
          ? isBuySide
            ? Math.max(0, safeAskSubCents - sideFavorableMidSubCents)
            : Math.max(0, sideFavorableMidSubCents - safeBidSubCents)
          : 0;
      const smartImprovementPerContractDollars =
        quote && smartImprovementSubCents > 0
          ? (smartImprovementSubCents * quote.multiplier) / SUBCENTS_PER_DOLLAR
          : 0;
      const effectiveDisplayPriceSubCents =
        orderType === 'market'
          ? liveTouchSubCents
          : orderType === 'smart_chase'
            ? smartStartSubCents
            : limitPriceSubCents;

      const driftSubCents = quote ? limitPriceSubCents - liveMidSubCents : 0;
      const isCrossedQuote = Boolean(
        quote &&
          quote.bidSubCents > 0 &&
          quote.askSubCents > 0 &&
          quote.bidSubCents > quote.askSubCents,
      );
      const spreadBps = quote ? computeSpreadBps(quote.bidSubCents, quote.askSubCents) : 0;
      const isWideSpread =
        !quote?.overnightStaleRth &&
        !isCrossedQuote &&
        (Boolean(quote?.overnightMarkOnly) || spreadBps >= (policy?.spreadWarningBps ?? 500));
      const showWideSpreadWarning = !isCloseAction && isWideSpread;

      // Match server guardrail worst-case sizing (SMART walks to touch, MKT fills at touch)
      const sizingPriceSubCents =
        orderType === 'limit'
          ? limitPriceSubCents
          : liveTouchSubCents > 0
            ? liveTouchSubCents
            : effectiveDisplayPriceSubCents;

      const notionalCents = quote
        ? computeNotionalCents(effectiveDisplayPriceSubCents, quantity, quote.multiplier)
        : 0;
      const sizingNotionalCents = quote
        ? computeNotionalCents(sizingPriceSubCents, quantity, quote.multiplier)
        : 0;
      const collateralCents =
        quote && action === 'STO'
          ? computeEstimatedShortCollateralCents({
              optionType: quote.optionType,
              strikeSubCents: quote.strikeSubCents,
              limitPriceSubCents: sizingPriceSubCents,
              quantity,
              multiplier: quote.multiplier,
            })
          : 0;

      const bpImpactCents =
        action === 'STO' ? collateralCents : action === 'BTO' ? sizingNotionalCents : 0;
      const secondarySizingPriceSubCents =
        liveTouchSubCents > 0 ? liveTouchSubCents : effectiveDisplayPriceSubCents;
      const secondaryBpImpactCents =
        !quote
          ? 0
          : action === 'STO'
            ? computeEstimatedShortCollateralCents({
                optionType: quote.optionType,
                strikeSubCents: quote.strikeSubCents,
                limitPriceSubCents: secondarySizingPriceSubCents,
                quantity,
                multiplier: quote.multiplier,
              })
            : action === 'BTO'
              ? computeNotionalCents(secondarySizingPriceSubCents, quantity, quote.multiplier)
              : 0;
      const pctOfOptBp =
        optBpCents > 0 && bpImpactCents > 0 ? (bpImpactCents / optBpCents) * 100 : 0;

      // Summary payoff telemetry for collapsible Payoff header (`Payoff · POP 33% · BE $600.34`)
      const payoffSummary = useMemo(() => {
        if (!quote) return null;
        const strikeDollars = quote.strikeSubCents / SUBCENTS_PER_DOLLAR;
        const premiumDollars = Math.max(0.01, effectiveDisplayPriceSubCents / SUBCENTS_PER_DOLLAR);
        const spotDollars =
          underlyingPriceSubCents > 0
            ? underlyingPriceSubCents / SUBCENTS_PER_DOLLAR
            : strikeDollars;
        const breakeven =
          quote.optionType === 'call'
            ? Number((strikeDollars + premiumDollars).toFixed(2))
            : Number(Math.max(0, strikeDollars - premiumDollars).toFixed(2));
        const popPct = estimateOptionPopPct({
          optionType: quote.optionType,
          action,
          spotDollars,
          breakevenDollars: breakeven,
          delta: quote.delta,
          iv: quote.impliedVolatility,
          dte,
        });
        return { breakeven, popPct };
      }, [quote, effectiveDisplayPriceSubCents, underlyingPriceSubCents, action, dte]);

      // Estimated realized P&L preview when closing an existing long (STC) or short (BTC) position
      const closePnlPreview = useMemo(() => {
        if (
          !quote ||
          (action !== 'STC' && action !== 'BTC') ||
          !position ||
          position.averageCostPerShareSubCents <= 0 ||
          effectiveDisplayPriceSubCents <= 0
        ) {
          return null;
        }
        const avgSubCents = position.averageCostPerShareSubCents;
        const exitSubCents = effectiveDisplayPriceSubCents;
        const perSharePnlSubCents =
          action === 'STC' ? exitSubCents - avgSubCents : avgSubCents - exitSubCents;
        const closeQty = Math.max(1, quantity);
        const mult = Math.max(1, quote.multiplier);
        const pnlDollars = (perSharePnlSubCents * closeQty * mult) / SUBCENTS_PER_DOLLAR;
        const pnlPct = (perSharePnlSubCents / avgSubCents) * 100;
        return {
          avgSubCents,
          exitSubCents,
          closeQty,
          pnlDollars,
          pnlPct,
        };
      }, [quote, action, position, effectiveDisplayPriceSubCents, quantity]);

      // Max contracts allowed under effective cap & buying power (uses touch sizing in SMART/MKT to match server guardrails!)
      const maxOpenContracts = useMemo(() => {
        if (!quote || sizingPriceSubCents <= 0) return 1;
        const perContractCostCents =
          action === 'STO'
            ? Math.max(
                100,
                computeEstimatedShortCollateralCents({
                  optionType: quote.optionType,
                  strikeSubCents: quote.strikeSubCents,
                  limitPriceSubCents: sizingPriceSubCents,
                  quantity: 1,
                  multiplier: quote.multiplier,
                }),
              )
            : Math.max(
                100,
                computeNotionalCents(sizingPriceSubCents, 1, quote.multiplier),
              );

        const capCents = Math.min(
          effectiveCaps?.maxOrderNotionalCents ?? Infinity,
          optBpCents > 0 ? optBpCents : Infinity,
        );
        let maxN = Number.isFinite(capCents) ? Math.floor(capCents / perContractCostCents) : 25;
        if (effectiveCaps?.maxContractsPerOrder != null) {
          maxN = Math.min(maxN, effectiveCaps.maxContractsPerOrder);
        }
        return Math.max(1, Math.min(500, maxN));
      }, [
        quote?.optionType,
        quote?.strikeSubCents,
        quote?.multiplier,
        sizingPriceSubCents,
        action,
        effectiveCaps?.maxOrderNotionalCents,
        effectiveCaps?.maxContractsPerOrder,
        optBpCents,
      ]);

      // Primitive extraction for currentIntent — kills the 40/min idle /orders/preview storm!
      const qOptionId = quote?.optionId ?? '';
      const qSymbol = quote?.symbol ?? '';
      const qStrikeSubCents = quote?.strikeSubCents ?? 0;
      const qExpirationDate = quote?.expirationDate ?? '';
      const qOptionType = quote?.optionType ?? 'call';

      // Reset manual limit-price preservation flag whenever the selected contract changes
      useEffect(() => {
        if (userEditedLimitRef.current !== qOptionId) {
          userEditedLimitRef.current = null;
        }
      }, [qOptionId]);

      const contractWorkingOrders = useMemo(() => {
        if (!qOptionId || !snapshot?.brokerOrders) return [];
        return snapshot.brokerOrders.filter(
          (o) =>
            (!activeAccountNumber || o.accountNumber === activeAccountNumber) &&
            !o.isMultiLeg &&
            WORKING_ORDER_STATE_SET.has(o.state.toLowerCase()) &&
            o.remainingQuantity > 0 &&
            o.legs[0]?.optionId === qOptionId,
        );
      }, [qOptionId, snapshot?.brokerOrders, activeAccountNumber]);

      const currentIntent: SingleLegOrderIntent | null = useMemo(() => {
        if (!qOptionId || !activeAccountNumber || quantity <= 0 || qStrikeSubCents <= 0) {
          return null;
        }
        if (orderType === 'limit' && pinnedLimitForKey <= 0) return null;
        return {
          accountNumber: activeAccountNumber,
          optionId: qOptionId,
          symbol: qSymbol,
          strikeSubCents: qStrikeSubCents,
          expirationDate: qExpirationDate,
          optionType: qOptionType,
          action,
          orderType,
          quantity,
          limitPriceSubCents: pinnedLimitForKey,
          timeInForce: effectiveTimeInForce,
          marketHours: effectiveMarketHours,
          skipBrokerReview: true,
          ack0dte: true,
          ackWideSpread: true,
          ackCollarOverride: false,
          smartMaxSteps,
          smartFastPace,
          smartFallbackToMarket: effectiveSmartFallbackToMarket,
        };
      }, [
        qOptionId,
        qSymbol,
        qStrikeSubCents,
        qExpirationDate,
        qOptionType,
        activeAccountNumber,
        orderType,
        pinnedLimitForKey,
        effectiveTimeInForce,
        effectiveMarketHours,
        quantity,
        action,
        smartMaxSteps,
        smartFastPace,
        effectiveSmartFallbackToMarket,
      ]);

      const hasContractLock = useMemo(() => {
        if (!qOptionId || !snapshot?.localOrders) return false;
        return snapshot.localOrders.some(
          (o) =>
            o.optionId === qOptionId &&
            (!activeAccountNumber || o.accountNumber === activeAccountNumber) &&
            CONTRACT_LOCKING_STATES.has(o.state),
        );
      }, [qOptionId, snapshot?.localOrders, activeAccountNumber]);

      const hasManualInterventionLock = useMemo(() => {
        if (!qOptionId || !snapshot?.localOrders) return false;
        return snapshot.localOrders.some(
          (o) =>
            o.optionId === qOptionId &&
            (!activeAccountNumber || o.accountNumber === activeAccountNumber) &&
            o.state === 'NEEDS_MANUAL_INTERVENTION',
        );
      }, [qOptionId, snapshot?.localOrders, activeAccountNumber]);

      const bpPreviewState = !snapshot?.portfolio
        ? 'BP_NONE'
        : (action === 'BTO' || action === 'STO') && bpImpactCents > optBpCents
          ? 'BP_LOW'
          : 'BP_OK';

      const previewEnvKey = [
        isLiveMode ? 'LIVE' : 'RO',
        isAccountTradable ? 'TRADABLE' : 'ACCT_RO',
        isFrozenQuotes ? 'FROZEN' : 'FRESH',
        snapshot?.transportState ?? 'NONE',
        snapshot?.marketSession ?? 'NONE',
        snapshot?.marketSessionLabel ?? '',
        quoteMarketSession?.state ?? 'NONE',
        isQuoteAllHoursQueued ? 'ALLHRS' : 'STD',
        effectiveTimeInForce,
        effectiveMarketHours,
        policy?.mode ?? 'NONE',
        policy?.allowShortOptions ?? true,
        policy?.allowMarketOrders ?? true,
        policy?.spreadWarningBps ?? 500,
        effectiveCaps?.maxOrderNotionalCents ?? 0,
        effectiveCaps?.maxContractsPerOrder ?? -1,
        bpPreviewState,
        snapshot?.dailyOpenNotionalUsedCents ?? 0,
        heldLongQty,
        heldShortQty,
        position?.quantity ?? 0,
        is0Dte ? '0DTE' : 'NDTE',
        isWideSpread ? 'WIDE' : 'TIGHT',
        quote?.overnightStaleRth ? 'STALE_RTH' : quote?.overnightMarkOnly ? 'GTH_MARK' : 'NBBO',
        isCrossedQuote ? 'CROSSED' : 'UNCROSSED',
        safeBidSubCents > 0 ? 'B1' : 'B0',
        safeAskSubCents > 0 ? 'A1' : 'A0',
        hasContractLock ? 'LOCK' : 'OPEN',
        previewRefreshNonce,
      ].join('|');

      const [blockedRetryNonce, setBlockedRetryNonce] = useState(0);

      // Slow retry ONLY while a server preview returned a transient block (never polls on deterministic blocks or when allowed!)
      useEffect(() => {
        if (!preview || preview.allowed) return;
        const blockingChecks = preview.checks.filter((c) => c.severity === 'BLOCK' && !c.allowed);
        const hasDeterministicBlock = blockingChecks.some((c) =>
          DETERMINISTIC_PREVIEW_BLOCK_CODES.has(c.code),
        );
        if (hasDeterministicBlock) return;
        const t = setTimeout(() => setBlockedRetryNonce((n) => n + 1), 5_000);
        return () => clearTimeout(t);
      }, [preview]);

      // Fast debounced local server guardrail preview (<1ms local check, zero idle storm, stale-while-revalidate = zero flashing!)
      useEffect(() => {
        if (!currentIntent || submitting || hasContractLock) {
          if (!currentIntent || (hasContractLock && !submitting)) {
            previewScopeKeyRef.current = '';
            setPreview(null);
          }
          return;
        }
        const scopeKey = `${currentIntent.accountNumber}:${currentIntent.optionId}:${currentIntent.action}:${currentIntent.orderType}`;
        if (previewScopeKeyRef.current !== scopeKey) {
          previewScopeKeyRef.current = scopeKey;
          setPreview(null);
        }
        const controller = new AbortController();
        const timer = setTimeout(() => {
          void cockpitApi
            .previewOrder(currentIntent, controller.signal)
            .then((ev) => {
              if (!controller.signal.aborted) {
                setPreview(ev);
              }
            })
            .catch(() => {
              if (!controller.signal.aborted) {
                setPreview(null);
              }
            });
        }, 80);
        return () => {
          clearTimeout(timer);
          controller.abort();
        };
      }, [currentIntent, previewEnvKey, blockedRetryNonce, submitting, hasContractLock]);

      const TRANSIENT_CONTRACT_LOCK_REASON = 'Order in flight — waiting for broker sync';

      // Local fast guard reasons
      const blockReason = useMemo(() => {
        if (!quote) return 'Select an option contract from the ladder';
        if (!isAccountTradable) {
          return 'Primary account is read-only — switch to Agentic account to trade';
        }
        if (!isLiveMode) return 'READ-ONLY mode active — enable LIVE to route orders';
        if (isFrozenQuotes) return 'Quotes FROZEN — refresh telemetry before submitting';
        if (quote.overnightStaleRth) {
          return 'Overnight GTH quote stale (awaiting live 24/5 mark) — execution blocked';
        }
        if (isCrossedQuote) {
          return 'Crossed quote detected (bid exceeds ask) — wait for NBBO to normalize';
        }
        if (hasManualInterventionLock) {
          return 'Order needs manual sync — press R or check Working/Activity';
        }
        if (hasContractLock) return TRANSIENT_CONTRACT_LOCK_REASON;
        if (action === 'STC' && !canStc) return 'No available LONG contracts to sell';
        if (action === 'BTC' && !canBtc) return 'No available SHORT contracts to cover';
        if (action === 'STO' && !canSto) return 'Short Options (STO) disabled in Risk Settings';
        if (orderType === 'market') {
          if (policy && !policy.allowMarketOrders) {
            return 'Market orders disabled in Risk Settings';
          }
          if (
            isMktFallbackDisabledOutsideRth ||
            preview?.checks.some((c) => c.code === 'PRE_MARKET_QUEUED')
          ) {
            return 'GTH / All-Hours: Market orders disabled outside 9:30–16:15 ET — use SMART or LMT';
          }
          if (isBuySide && quote.askSubCents <= 0) {
            return 'Cannot market buy with $0.00 ask — use LIMIT';
          }
          if (!isBuySide && quote.bidSubCents <= 0) {
            return 'Cannot market sell with $0.00 bid — use LIMIT';
          }
        }
        if (orderType === 'smart_chase' && !hasGthLiveMark) {
          if (quote.bidSubCents <= 0 && quote.askSubCents <= 0) {
            return 'No live NBBO quote — use LIMIT';
          }
          if (isBuySide && quote.askSubCents <= 0) {
            return 'No live ask quote for SMART buy — use LIMIT';
          }
          if (!isBuySide && quote.bidSubCents <= 0) {
            return 'No live bid quote for SMART sell — use LIMIT';
          }
        }
        if (
          (action === 'BTO' || action === 'STO') &&
          effectiveCaps?.maxContractsPerOrder != null &&
          quantity > effectiveCaps.maxContractsPerOrder
        ) {
          return `Exceeds max contracts per order (${privacyMode ? PRIVACY_MASK_QTY : effectiveCaps.maxContractsPerOrder})`;
        }
        if (
          (action === 'BTO' || action === 'STO') &&
          snapshot?.portfolio &&
          bpImpactCents > optBpCents
        ) {
          const bpDisp = privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(optBpCents);
          return action === 'STO'
            ? `Estimated collateral ${privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(collateralCents)} exceeds options buying power ${bpDisp}.`
            : `Order notional ${privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(sizingNotionalCents)} exceeds options buying power ${bpDisp}.`;
        }
        if (
          (action === 'BTO' || action === 'STO') &&
          effectiveCaps &&
          bpImpactCents > effectiveCaps.maxOrderNotionalCents
        ) {
          return `Exceeds order cap (${privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(effectiveCaps.maxOrderNotionalCents)})`;
        }
        if (preview && !preview.allowed) {
          const blocker = preview.checks.find((c) => c.severity === 'BLOCK' && !c.allowed);
          if (blocker) return sanitizeGuardrailMessage(blocker.code, blocker.message, privacyMode);
        }
        return null;
      }, [
        quote,
        isAccountTradable,
        isLiveMode,
        isFrozenQuotes,
        isCrossedQuote,
        hasManualInterventionLock,
        hasContractLock,
        action,
        orderType,
        quantity,
        policy,
        isBuySide,
        isMktFallbackDisabledOutsideRth,
        hasGthLiveMark,
        canStc,
        canBtc,
        canSto,
        effectiveCaps,
        snapshot?.portfolio,
        optBpCents,
        collateralCents,
        sizingNotionalCents,
        bpImpactCents,
        preview,
        privacyMode,
      ]);

      // Secondary action button block check (⚡ MKT or ⚡ SMART)
      const secondaryOrderType: 'market' | 'smart_chase' =
        orderType === 'market' ? 'smart_chase' : 'market';
      const secondaryBlockReason = useMemo(() => {
        if (!quote) return 'Select a contract';
        if (!isAccountTradable) return 'Primary account is read-only — switch to Agentic account';
        if (!isLiveMode) return 'READ-ONLY mode active';
        if (isFrozenQuotes) return 'Quotes FROZEN';
        if (quote.overnightStaleRth) {
          return 'Overnight GTH quote stale (awaiting live 24/5 mark)';
        }
        if (isCrossedQuote) {
          return 'Crossed quote detected (bid exceeds ask)';
        }
        if (hasManualInterventionLock) return 'Order needs manual sync';
        if (hasContractLock) return 'Order in flight';
        if (action === 'STC' && !canStc) return 'No available LONG contracts';
        if (action === 'BTC' && !canBtc) return 'No available SHORT contracts';
        if (action === 'STO' && !canSto) return 'Short Options disabled';
        if (secondaryOrderType === 'market') {
          if (policy && !policy.allowMarketOrders) return 'Market orders disabled in Risk Settings';
          if (
            isMktFallbackDisabledOutsideRth ||
            preview?.checks.some((c) => c.code === 'PRE_MARKET_QUEUED')
          ) {
            return 'GTH / All-Hours: Market orders disabled outside 9:30–16:15 ET — use SMART or LMT';
          }
          if (isBuySide && quote.askSubCents <= 0) return 'Cannot market buy with $0.00 ask';
          if (!isBuySide && quote.bidSubCents <= 0) return 'Cannot market sell with $0.00 bid';
        } else if (!hasGthLiveMark) {
          if (quote.bidSubCents <= 0 && quote.askSubCents <= 0) return 'No live NBBO quote';
          if (isBuySide && quote.askSubCents <= 0) return 'No live ask quote for SMART buy';
          if (!isBuySide && quote.bidSubCents <= 0) return 'No live bid quote for SMART sell';
        }
        if (
          (action === 'BTO' || action === 'STO') &&
          effectiveCaps?.maxContractsPerOrder != null &&
          quantity > effectiveCaps.maxContractsPerOrder
        ) {
          return `Exceeds max contracts per order (${privacyMode ? PRIVACY_MASK_QTY : effectiveCaps.maxContractsPerOrder})`;
        }
        if (
          (action === 'BTO' || action === 'STO') &&
          snapshot?.portfolio &&
          secondaryBpImpactCents > optBpCents
        ) {
          const bpDisp = privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(optBpCents);
          const impactDisp = privacyMode
            ? PRIVACY_MASK_AMOUNT
            : formatCentsDisplay(secondaryBpImpactCents);
          return action === 'STO'
            ? `Estimated collateral ${impactDisp} exceeds options buying power ${bpDisp}.`
            : `Order notional ${impactDisp} exceeds options buying power ${bpDisp}.`;
        }
        if (
          (action === 'BTO' || action === 'STO') &&
          effectiveCaps &&
          secondaryBpImpactCents > effectiveCaps.maxOrderNotionalCents
        ) {
          return `Exceeds order cap (${privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(effectiveCaps.maxOrderNotionalCents)})`;
        }
        if (preview && !preview.allowed) {
          const sharedBlocker = preview.checks.find(
            (c) =>
              c.severity === 'BLOCK' &&
              !c.allowed &&
              SHARED_SECONDARY_PREVIEW_BLOCK_CODES.has(c.code),
          );
          if (sharedBlocker) {
            return sanitizeGuardrailMessage(sharedBlocker.code, sharedBlocker.message, privacyMode);
          }
        }
        return null;
      }, [
        quote,
        isAccountTradable,
        isLiveMode,
        isFrozenQuotes,
        isCrossedQuote,
        hasManualInterventionLock,
        hasContractLock,
        action,
        quantity,
        secondaryOrderType,
        policy,
        isBuySide,
        canStc,
        canBtc,
        canSto,
        effectiveCaps,
        snapshot?.portfolio,
        optBpCents,
        secondaryBpImpactCents,
        isMktFallbackDisabledOutsideRth,
        hasGthLiveMark,
        preview,
        privacyMode,
      ]);

      const flushManualPrice = useCallback((rawOverride?: string): number => {
        setIsEditingPrice(false);
        if (!quote) return limitPriceSubCents;
        const candidate = (
          rawOverride ??
          priceInputRef.current?.value ??
          priceInputTextRef.current
        ).trim();
        try {
          const parsed = parseDecimalToSubCents(candidate);
          if (parsed > 0) {
            const snapped = roundToTick(parsed, quote.minTicks, 'nearest');
            userEditedLimitRef.current = quote.optionId;
            const formatted = formatSubCentsPlain(snapped);
            priceInputTextRef.current = formatted;
            onChangeLimitPrice(snapped);
            setPriceInputText(formatted);
            return snapped;
          }
        } catch {
          // revert to previous valid price
        }
        const fallback = formatSubCentsPlain(limitPriceSubCents);
        priceInputTextRef.current = fallback;
        setPriceInputText(fallback);
        return limitPriceSubCents;
      }, [quote, limitPriceSubCents, onChangeLimitPrice]);

      const flushManualQty = useCallback((rawOverride?: string): number => {
        setIsEditingQty(false);
        const cap =
          action === 'STC'
            ? Math.max(1, heldLongQty)
            : action === 'BTC'
              ? Math.max(1, heldShortQty)
              : 500;
        const trimmed = (
          rawOverride ??
          qtyInputRef.current?.value ??
          qtyInputTextRef.current
        ).trim();
        const parsed = /^\d+$/.test(trimmed) ? Math.trunc(Number(trimmed)) : NaN;
        if (Number.isFinite(parsed) && parsed >= 1) {
          const clamped = Math.min(cap, parsed);
          const nextText = String(clamped);
          qtyInputTextRef.current = nextText;
          onChangeQuantity(clamped);
          setQtyInputText(nextText);
          return clamped;
        }
        const fallback = Math.max(1, Math.min(cap, quantity));
        const fallbackText = String(fallback);
        qtyInputTextRef.current = fallbackText;
        setQtyInputText(fallbackText);
        return fallback;
      }, [action, heldLongQty, heldShortQty, quantity, onChangeQuantity]);

      const handleExecute = useCallback(async () => {
        if (!currentIntent || submittingRef.current) return;
        if (orderType === 'limit' && isEditingPrice) {
          flushManualPrice();
          if (priceInputRef.current && document.activeElement === priceInputRef.current) {
            priceInputRef.current.blur();
          }
          return;
        }
        if (isEditingQty && qtyInputTextRef.current.trim() !== String(quantity)) {
          flushManualQty();
          if (qtyInputRef.current && document.activeElement === qtyInputRef.current) {
            qtyInputRef.current.blur();
          }
          return;
        }
        if (blockReason) return;
        submittingRef.current = true;
        setSubmitting(true);
        try {
          const submitPrice =
            orderType === 'limit' ? limitPriceSubCents : effectiveDisplayPriceSubCents;
          const submitIntent: SingleLegOrderIntent = {
            ...currentIntent,
            limitPriceSubCents: Math.max(0, submitPrice),
          };
          const ok = await onSubmitOrder(refIdRef.current, submitIntent);
          if (ok) {
            refIdRef.current = generateUuidV4();
            secondaryRefIdRef.current = generateUuidV4();
            clearKbdConfirm();
          }
        } finally {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }, [
        currentIntent,
        blockReason,
        orderType,
        isEditingPrice,
        flushManualPrice,
        isEditingQty,
        quantity,
        flushManualQty,
        limitPriceSubCents,
        effectiveDisplayPriceSubCents,
        onSubmitOrder,
        clearKbdConfirm,
      ]);

      const handleExecuteSecondary = useCallback(async () => {
        if (!currentIntent || secondaryBlockReason || submittingRef.current) return;
        if (isEditingQty && qtyInputTextRef.current.trim() !== String(quantity)) {
          flushManualQty();
          if (qtyInputRef.current && document.activeElement === qtyInputRef.current) {
            qtyInputRef.current.blur();
          }
          return;
        }
        submittingRef.current = true;
        setSubmitting(true);
        try {
          const overridePrice =
            secondaryOrderType === 'market' ? liveTouchSubCents : smartStartSubCents;
          const overrideIntent: SingleLegOrderIntent = {
            ...currentIntent,
            orderType: secondaryOrderType,
            timeInForce: secondaryOrderType === 'market' ? 'gfd' : effectiveTimeInForce,
            limitPriceSubCents: Math.max(0, overridePrice),
          };
          const ok = await onSubmitOrder(secondaryRefIdRef.current, overrideIntent);
          if (ok) {
            secondaryRefIdRef.current = generateUuidV4();
            refIdRef.current = generateUuidV4();
            clearKbdConfirm();
          }
        } finally {
          submittingRef.current = false;
          setSubmitting(false);
        }
      }, [
        currentIntent,
        secondaryBlockReason,
        isEditingQty,
        quantity,
        flushManualQty,
        secondaryOrderType,
        effectiveTimeInForce,
        liveTouchSubCents,
        smartStartSubCents,
        onSubmitOrder,
        clearKbdConfirm,
      ]);

      const pegBid = useCallback(() => {
        if (!quote || quote.bidSubCents <= 0) return;
        userEditedLimitRef.current = quote.optionId;
        onChangeOrderType('limit');
        onChangeLimitPrice(roundToTick(quote.bidSubCents, quote.minTicks, 'nearest'));
      }, [quote, onChangeOrderType, onChangeLimitPrice]);

      const pegMid = useCallback(() => {
        if (!quote) return;
        const hasNbbo = quote.bidSubCents > 0 || quote.askSubCents > 0;
        const hasLiveOvernightMark = !quote.overnightStaleRth && quote.markSubCents > 0;
        if (!hasNbbo && !hasLiveOvernightMark) return;
        userEditedLimitRef.current = quote.optionId;
        onChangeOrderType('limit');
        onChangeLimitPrice(
          computeSideFavorableMidSubCents(
            isBuySide ? 'buy' : 'sell',
            quote.bidSubCents,
            quote.askSubCents,
            quote.minTicks,
            quote.markSubCents,
          ),
        );
      }, [quote, isBuySide, onChangeOrderType, onChangeLimitPrice]);

      const pegAsk = useCallback(() => {
        if (!quote || quote.askSubCents <= 0) return;
        userEditedLimitRef.current = quote.optionId;
        onChangeOrderType('limit');
        onChangeLimitPrice(roundToTick(quote.askSubCents, quote.minTicks, 'nearest'));
      }, [quote, onChangeOrderType, onChangeLimitPrice]);

      const handleSelectPriceFromRail = useCallback(
        (priceSubCents: number) => {
          if (!quote || priceSubCents <= 0) return;
          userEditedLimitRef.current = quote.optionId;
          onChangeOrderType('limit');
          onChangeLimitPrice(roundToTick(priceSubCents, quote.minTicks, 'nearest'));
        },
        [quote, onChangeOrderType, onChangeLimitPrice],
      );

      const stepTick = useCallback(
        (delta: number) => {
          if (!quote) return;
          const basePrice =
            orderType === 'limit' ? limitPriceSubCents : effectiveDisplayPriceSubCents;
          if (basePrice <= 0) return;
          userEditedLimitRef.current = quote.optionId;
          onChangeOrderType('limit');
          onChangeLimitPrice(stepPriceByTicks(basePrice, delta, quote.minTicks));
        },
        [quote, orderType, limitPriceSubCents, effectiveDisplayPriceSubCents, onChangeOrderType, onChangeLimitPrice],
      );

      const adjustQty = useCallback(
        (delta: -1 | 1) => {
          const cap =
            action === 'STC'
              ? Math.max(1, heldLongQty)
              : action === 'BTC'
                ? Math.max(1, heldShortQty)
                : 500;
          onChangeQuantity(Math.max(1, Math.min(cap, quantity + delta)));
        },
        [action, heldLongQty, heldShortQty, quantity, onChangeQuantity],
      );

      const handleHoverWarmQuote = useCallback(() => {
        if (qOptionId && isLiveMode) {
          void cockpitApi.warmQuote(qOptionId, { source: 'hover' });
        }
      }, [qOptionId, isLiveMode]);

      const handleIntentWarmQuote = useCallback(() => {
        if (qOptionId && isLiveMode) {
          void cockpitApi.warmQuote(qOptionId, { source: 'intent' });
        }
      }, [qOptionId, isLiveMode]);

      useImperativeHandle(
        ref,
        () => ({
          pegBid,
          pegMid,
          pegAsk,
          stepTick,
          adjustQty,
          cancelPendingConfirm: () => {
            if (!kbdConfirmWaitingRef.current) return false;
            clearKbdConfirm();
            return true;
          },
          triggerPrimarySubmit: () => {
            if (submittingRef.current) return;
            if (isEditingPrice) {
              flushManualPrice();
              if (priceInputRef.current && document.activeElement === priceInputRef.current) {
                priceInputRef.current.blur();
              }
              return;
            }
            if (isEditingQty) {
              flushManualQty();
              if (qtyInputRef.current && document.activeElement === qtyInputRef.current) {
                qtyInputRef.current.blur();
              }
              return;
            }
            if (blockReason) return;
            const requireTwoStepKbd =
              safetyMode !== 'ARMED_ONE_CLICK' ||
              action === 'STO' ||
              (orderType === 'market' && !isCloseAction);
            if (requireTwoStepKbd) {
              if (kbdConfirmWaiting) {
                clearKbdConfirm();
                void handleExecute();
              } else {
                handleIntentWarmQuote();
                armKbdConfirm();
              }
            } else {
              void handleExecute();
            }
          },
        }),
        [
          pegBid,
          pegMid,
          pegAsk,
          stepTick,
          adjustQty,
          isEditingPrice,
          flushManualPrice,
          isEditingQty,
          flushManualQty,
          blockReason,
          safetyMode,
          action,
          isCloseAction,
          orderType,
          kbdConfirmWaiting,
          clearKbdConfirm,
          handleIntentWarmQuote,
          armKbdConfirm,
          handleExecute,
        ],
      );

      const handleSelectOrderType = useCallback(
        (nextType: OrderExecutionType) => {
          if (
            nextType === 'limit' &&
            orderType !== 'limit' &&
            quote &&
            userEditedLimitRef.current !== quote.optionId
          ) {
            const passiveMid = computeSideFavorableMidSubCents(
              isBuySide ? 'buy' : 'sell',
              quote.bidSubCents,
              quote.askSubCents,
              quote.minTicks,
              quote.markSubCents,
            );
            if (passiveMid > 0) {
              onChangeLimitPrice(passiveMid);
            }
          }
          onChangeOrderType(nextType);
        },
        [orderType, quote, isBuySide, onChangeLimitPrice, onChangeOrderType],
      );

      const selectActionWithClamp = useCallback(
        (nextAction: OptionAction) => {
          onChangeAction(nextAction);
          if (quote && userEditedLimitRef.current !== quote.optionId) {
            const nextIsBuy = nextAction === 'BTO' || nextAction === 'BTC';
            if (nextIsBuy !== isBuySide) {
              const passiveMid = computeSideFavorableMidSubCents(
                nextIsBuy ? 'buy' : 'sell',
                quote.bidSubCents,
                quote.askSubCents,
                quote.minTicks,
                quote.markSubCents,
              );
              if (passiveMid > 0) {
                onChangeLimitPrice(passiveMid);
              }
            }
          }
          if (nextAction === 'STC' && heldLongQty > 0 && quantity > heldLongQty) {
            onChangeQuantity(heldLongQty);
          } else if (nextAction === 'BTC' && heldShortQty > 0 && quantity > heldShortQty) {
            onChangeQuantity(heldShortQty);
          }
        },
        [
          quote,
          isBuySide,
          heldLongQty,
          heldShortQty,
          quantity,
          onChangeAction,
          onChangeLimitPrice,
          onChangeQuantity,
        ],
      );

      const handleSelectSide = useCallback(
        (side: 'buy' | 'sell') => {
          if (side === 'buy') {
            if (isBuySide) return;
            // Position-aware default: cover short if closing & short held, else open long
            selectActionWithClamp(isCloseAction && canBtc ? 'BTC' : 'BTO');
          } else {
            if (!isBuySide) return;
            // Position-aware default: sell to close if long held, else sell to open short
            if (canStc) {
              selectActionWithClamp('STC');
            } else if (canSto) {
              selectActionWithClamp('STO');
            }
          }
        },
        [isBuySide, isCloseAction, canBtc, canStc, canSto, selectActionWithClamp],
      );

      const handleInlineEnableLive = () => {
        if (isSim || confirmEnableLive) {
          setConfirmEnableLive(false);
          void onToggleTradingMode('LIVE');
        } else {
          setConfirmEnableLive(true);
        }
      };

      const actionMeta = getActionMeta(action);

      if (!quote) {
        return (
          <section
            aria-label="Order Execution Blade"
            data-quick-ticket="true"
            className="h-full w-full flex flex-col cockpit-panel !border-0 !rounded-none !shadow-none bg-[#141517] overflow-hidden"
          >
            <div className="shrink-0 px-3.5 py-2.5 bg-[#181A1E] border-b border-white/[0.075] flex items-center justify-between">
              <span className="font-display text-sm font-bold text-[#E8EAEE] tracking-tight">
                Order Blade
              </span>
              {onCloseBlade && (
                <button
                  type="button"
                  onClick={onCloseBlade}
                  aria-label="Close order blade"
                  className="h-6 w-6 rounded-[4px] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.07] inline-flex items-center justify-center transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            <div className="flex-1 flex flex-col items-center justify-center px-5 text-center">
              <div className="font-display text-xs font-semibold text-[#E8EAEE]">
                Order Blade Ready
              </div>
              <p className="text-data text-[#858C98] mt-1.5 leading-relaxed">
                Click any <span className="text-[#33B8AB] font-medium">Bid</span> or{' '}
                <span className="text-[#DE6E62] font-medium">Ask</span> in the Option Chain to load
                live NBBO, payoff &amp; instant execution controls.
              </p>
            </div>
          </section>
        );
      }

      const heroContractName = `${quote.symbol} ${formatStrikeCompact(quote.strikeSubCents)}${
        quote.optionType === 'call' ? 'C' : 'P'
      }`;
      const expNumeric = formatExpNumeric(quote.expirationDate);
      const availableCloseQty = action === 'STC' ? heldLongQty : heldShortQty;

      const siblingPrice = siblingQuote
        ? siblingQuote.markSubCents > 0
          ? siblingQuote.markSubCents
          : computeMidSubCents(
              siblingQuote.bidSubCents,
              siblingQuote.askSubCents,
              siblingQuote.minTicks,
            )
        : 0;
      const callPrice = quote.optionType === 'call' ? liveMarkSubCents : siblingPrice;
      const putPrice = quote.optionType === 'put' ? liveMarkSubCents : siblingPrice;

      const primaryDisabled = Boolean(blockReason) || submitting;
      const secondaryDisabled = Boolean(secondaryBlockReason) || submitting;
      const sellDisabled = !canStc && !canSto;
      const isTransientContractLockBlock = blockReason === TRANSIENT_CONTRACT_LOCK_REASON;

      // Single prioritized inline gate row in the pinned bottom footer (never 3 stacked cards!)
      const activeFooterGate:
        | 'readonly'
        | 'block'
        | 'wideSpreadWarn'
        | null = !isLiveMode
        ? 'readonly'
        : blockReason && !isTransientContractLockBlock
          ? 'block'
          : showWideSpreadWarning
            ? 'wideSpreadWarn'
            : null;

      return (
        <section
          aria-label="Order Execution Blade"
          data-quick-ticket="true"
          className="h-full w-full flex flex-col cockpit-panel !border-0 !rounded-none !shadow-none bg-[#141517] overflow-hidden"
        >
          {/* 1. Blade Header: Hero Contract + Mark + Call|Put Flip + Delta/IV */}
          <div className="shrink-0 px-3 pt-2.5 pb-2.5 bg-[#181A1E] border-b border-white/[0.075]">
            {/* Line 1: Hero Contract + Exp + DTE + Live Mark + Optional Close Button */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <TickerLogo symbol={quote.symbol} size={18} />
                <span className="font-display font-bold text-base text-[#E8EAEE] tracking-tight truncate">
                  {heroContractName}
                </span>
                <span className="font-mono-num text-data text-[#858C98] font-medium shrink-0">
                  {expNumeric}
                </span>
                {is0Dte ? (
                  <span
                    title="0DTE contract expires today"
                    className="px-1.5 py-px rounded-[4px] font-mono-num text-compact font-semibold bg-[#D4A14B]/15 text-[#E6C27D] border border-[#D4A14B]/30 shrink-0"
                  >
                    {formatDteBadge(dte)}
                  </span>
                ) : (
                  <span className="font-mono-num text-compact text-[#686F7B] font-medium shrink-0">
                    {formatDteBadge(dte)}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={starPending}
                  onClick={() => void handleToggleStarContract()}
                  aria-label={
                    isContractStarred
                      ? `Remove ${heroContractName} from Robinhood options watchlist`
                      : `Add ${heroContractName} to Robinhood options watchlist`
                  }
                  aria-pressed={isContractStarred}
                  title={
                    isContractStarred
                      ? 'Starred on your Robinhood Options Watchlist (click to remove)'
                      : 'Pin contract to your Robinhood Options Watchlist'
                  }
                  className={`h-6 w-6 rounded-[4px] inline-flex items-center justify-center transition-colors disabled:opacity-50 ${
                    isContractStarred
                      ? 'text-[#D4A14B] bg-[#D4A14B]/14 hover:bg-[#D4A14B]/22'
                      : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.07]'
                  }`}
                >
                  <Star className={`w-3.5 h-3.5 ${isContractStarred ? 'fill-current' : ''}`} />
                </button>
                <span className="font-mono-num text-sm font-bold text-[#E8EAEE] tracking-tight">
                  ${formatSubCentsPlain(liveMarkSubCents)}
                </span>
                {onCloseBlade && (
                  <button
                    type="button"
                    onClick={onCloseBlade}
                    aria-label="Close order blade"
                    title="Close Order Blade"
                    className="h-6 w-6 -mr-1 rounded-[4px] text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.07] inline-flex items-center justify-center transition-colors"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Line 2: Sleek Call | Put Instant Flip + Subtle Delta / IV Readout */}
            <div className="mt-2 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <div
                role="group"
                aria-label="Contract type Call or Put"
                className="inline-flex items-center gap-0.5 bg-[#141517] border border-white/[0.075] rounded-[4px] p-0.5 font-mono-num text-data"
              >
                <button
                  type="button"
                  disabled={quote.optionType !== 'call' && (!siblingQuote || !onFlipCallPut)}
                  onClick={() => {
                    if (quote.optionType !== 'call') onFlipCallPut?.('call');
                  }}
                  title="Switch to Call at same strike (Hotkey: C)"
                  className={`h-6 px-2 rounded-[3px] inline-flex items-center gap-1 transition-colors disabled:opacity-40 ${
                    quote.optionType === 'call'
                      ? 'bg-[#163834] text-[#64CFC4] border border-[#26A69A]/35 font-semibold'
                      : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05] font-medium'
                  }`}
                >
                  <span>Call</span>
                  <span className={quote.optionType === 'call' ? 'text-[#A7E6DF]' : 'text-[#858C98]'}>
                    {callPrice > 0 ? `$${formatSubCentsPlain(callPrice)}` : '—'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={quote.optionType !== 'put' && (!siblingQuote || !onFlipCallPut)}
                  onClick={() => {
                    if (quote.optionType !== 'put') onFlipCallPut?.('put');
                  }}
                  title="Switch to Put at same strike (Hotkey: P)"
                  className={`h-6 px-2 rounded-[3px] inline-flex items-center gap-1 transition-colors disabled:opacity-40 ${
                    quote.optionType === 'put'
                      ? 'bg-[#3B1E1C] text-[#EDA199] border border-[#D1594D]/35 font-semibold'
                      : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05] font-medium'
                  }`}
                >
                  <span>Put</span>
                  <span className={quote.optionType === 'put' ? 'text-[#F2BCB6]' : 'text-[#858C98]'}>
                    {putPrice > 0 ? `$${formatSubCentsPlain(putPrice)}` : '—'}
                  </span>
                </button>
              </div>

              <div className="font-mono-num text-compact text-[#858C98] flex items-center gap-1.5 shrink-0">
                <span>
                  Δ{' '}
                  <strong className="text-[#C6CCD5] font-semibold">
                    {quote.delta != null ? quote.delta.toFixed(2) : '—'}
                  </strong>
                </span>
                <span className="text-white/15">·</span>
                <span>
                  IV{' '}
                  <strong className="text-[#C6CCD5] font-semibold">
                    {formatIvPercent(quote.impliedVolatility)}
                  </strong>
                </span>
              </div>
            </div>
          </div>

          {/* 2. Buy | Sell Segmented Switch + Position-Aware Open | Close Toggle */}
          <div className="shrink-0 px-3.5 pt-3 space-y-2">
            {/* Full-Width Buy | Sell Bar */}
            <div
              role="group"
              aria-label="Order side Buy or Sell"
              className="grid grid-cols-2 gap-1 bg-[#181A1E] p-0.5 rounded-[5px] border border-white/[0.075]"
            >
              <button
                type="button"
                data-testid="side-btn-buy"
                aria-pressed={isBuySide}
                onClick={() => handleSelectSide('buy')}
                className={`h-7 rounded-[4px] font-display text-xs font-semibold tracking-tight transition-colors ${
                  isBuySide
                    ? 'bg-[#1E7E74] text-[#F0FAF9] border border-[#26A69A]/50'
                    : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.04]'
                }`}
              >
                Buy
              </button>
              <button
                type="button"
                data-testid="side-btn-sell"
                aria-pressed={!isBuySide}
                disabled={sellDisabled}
                onClick={() => handleSelectSide('sell')}
                title={
                  sellDisabled
                    ? 'No long position to sell and Short Options (STO) disabled in Risk Settings'
                    : 'Sell contract (Close long or Open short)'
                }
                className={`h-7 rounded-[4px] font-display text-xs font-semibold tracking-tight transition-colors disabled:opacity-30 disabled:cursor-not-allowed ${
                  !isBuySide
                    ? 'bg-[#9A3D34] text-[#FAF0EF] border border-[#D1594D]/50'
                    : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.04]'
                }`}
              >
                Sell
              </button>
            </div>

            {/* Position-Aware Open | Close Sub-Selector + Exact Live Leg Badge */}
            <div className="flex items-center gap-1.5">
              <div
                role="group"
                aria-label="Position effect Open or Close"
                className="flex-1 grid grid-cols-2 gap-1 bg-[#181A1E] p-0.5 rounded-[4px] border border-white/[0.075]"
              >
                {isBuySide ? (
                  <>
                    <button
                      type="button"
                      data-testid="action-btn-BTO"
                      aria-pressed={action === 'BTO'}
                      onClick={() => selectActionWithClamp('BTO')}
                      title="Buy to Open (Long Entry)"
                      className={`h-6 px-2 rounded-[3px] font-mono-num text-data font-semibold transition-colors whitespace-nowrap ${
                        action === 'BTO'
                          ? 'bg-white/[0.11] text-[#E8EAEE] font-bold'
                          : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.04]'
                      }`}
                    >
                      Open (BTO)
                    </button>
                    <button
                      type="button"
                      data-testid="action-btn-BTC"
                      aria-pressed={action === 'BTC'}
                      disabled={!canBtc}
                      onClick={() => selectActionWithClamp('BTC')}
                      title={
                        canBtc
                          ? `Buy to Cover (${privacyMode ? PRIVACY_MASK_QTY : heldShortQty} short avail)`
                          : 'No short position to cover'
                      }
                      className={`h-6 px-2 rounded-[3px] font-mono-num text-data font-semibold transition-colors whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed ${
                        action === 'BTC'
                          ? 'bg-white/[0.11] text-[#E8EAEE] font-bold'
                          : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.04]'
                      }`}
                    >
                      Close (BTC){canBtc ? ` · ${privacyMode ? PRIVACY_MASK_QTY : heldShortQty}` : ''}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      data-testid="action-btn-STC"
                      aria-pressed={action === 'STC'}
                      disabled={!canStc}
                      onClick={() => selectActionWithClamp('STC')}
                      title={
                        canStc
                          ? `Sell to Close (${privacyMode ? PRIVACY_MASK_QTY : heldLongQty} long avail)`
                          : 'No long position to close'
                      }
                      className={`h-6 px-2 rounded-[3px] font-mono-num text-data font-semibold transition-colors whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed ${
                        action === 'STC'
                          ? 'bg-white/[0.11] text-[#E8EAEE] font-bold'
                          : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.04]'
                      }`}
                    >
                      Close (STC){canStc ? ` · ${privacyMode ? PRIVACY_MASK_QTY : heldLongQty}` : ''}
                    </button>
                    <button
                      type="button"
                      data-testid="action-btn-STO"
                      aria-pressed={action === 'STO'}
                      disabled={!canSto}
                      onClick={() => selectActionWithClamp('STO')}
                      title={
                        canSto
                          ? 'Sell to Open (Short Option Entry — requires collateral)'
                          : 'Short options disabled in Risk Settings'
                      }
                      className={`h-6 px-2 rounded-[3px] font-mono-num text-data font-semibold transition-colors whitespace-nowrap disabled:opacity-30 disabled:cursor-not-allowed ${
                        action === 'STO'
                          ? 'bg-[#D1594D]/22 text-[#F2BCB6] font-bold'
                          : 'text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.04]'
                      }`}
                    >
                      Open Short (STO)
                    </button>
                  </>
                )}
              </div>

              <span
                className={`h-7 px-2 rounded-[4px] font-mono-num text-compact font-bold inline-flex items-center justify-center shrink-0 ${
                  action === 'STO'
                    ? 'bg-[#3B1E1C] border border-[#D1594D]/45 text-[#F2BCB6]'
                    : isBuySide
                      ? 'bg-[#26A69A]/14 border border-[#26A69A]/35 text-[#64CFC4]'
                      : 'bg-[#D1594D]/14 border border-[#D1594D]/35 text-[#EDA199]'
                }`}
              >
                {action}
              </span>
            </div>
          </div>

          {/* 3. Execution Mode Strip (SMART ⚡ | LMT | MKT) + Compact TIF & Session Pill */}
          <div className="shrink-0 px-3 pt-2.5 pb-2 border-b border-white/[0.075] space-y-1.5">
            <div
              role="group"
              aria-label="Order execution mode"
              className="grid grid-cols-3 gap-0.5 bg-[#181A1E] p-0.5 rounded-[4px] border border-white/[0.075]"
            >
              {(
                [
                  {
                    id: 'smart_chase',
                    label: 'SMART ⚡',
                    tip: hasGthLiveMark
                      ? `GTH SMART Auto-Walk: anchored on live ${GTH_MARK_BADGE_LABEL} mark (collar-bounded) · Hotkey: S`
                      : 'Best-Price Auto-Walk: starts at MID and walks smoothly to touch (Hotkey: S)',
                  },
                  { id: 'limit', label: 'Limit', tip: 'Exact pinned limit price (Hotkey: L)' },
                  {
                    id: 'market',
                    label: 'Market',
                    tip: isQuoteExtendedOrAllHours
                      ? 'Market orders disabled outside RTH (9:30–16:15 ET) — use SMART or Limit'
                      : 'Instant market order at NBBO (Hotkey: K)',
                  },
                ] as const
              ).map((m) => {
                const active = orderType === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    data-testid={`order-type-${m.id}`}
                    data-active={active ? 'true' : 'false'}
                    aria-pressed={active}
                    title={m.tip}
                    onClick={() => handleSelectOrderType(m.id)}
                    className={`h-6 rounded-[3px] font-mono-num text-data font-bold whitespace-nowrap transition-colors ${
                      active
                        ? 'bg-[#E8EAEE] text-[#141517]'
                        : 'bg-transparent text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
                    }`}
                  >
                    {m.label}
                  </button>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 min-w-0">
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="font-mono-num text-2xs uppercase tracking-wider font-semibold text-[#858C98] shrink-0">
                  TIF
                </span>
                <div
                  role="group"
                  aria-label="Time in force"
                  className="inline-flex items-center gap-0.5 bg-[#181A1E] p-0.5 rounded-[4px] border border-white/[0.075]"
                >
                  {(
                    [
                      { id: 'gfd', label: 'Day', tip: 'Good for Day / current session (GFD)' },
                      {
                        id: 'gtc',
                        label: 'GTC',
                        tip:
                          orderType === 'market'
                            ? 'GTC unavailable for Market orders (Day only)'
                            : 'Good til Canceled (GTC)',
                      },
                    ] as const
                  ).map((opt) => {
                    const active = effectiveTimeInForce === opt.id;
                    const disabled = orderType === 'market' && opt.id === 'gtc';
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        data-testid={`tif-${opt.id}`}
                        aria-pressed={active}
                        disabled={disabled}
                        title={opt.tip}
                        onClick={() => setTimeInForce(opt.id)}
                        className={`h-5 px-2 rounded-[3px] font-mono-num text-2xs font-bold whitespace-nowrap transition-colors disabled:opacity-35 disabled:cursor-not-allowed ${
                          active
                            ? 'bg-[#E8EAEE] text-[#141517]'
                            : 'bg-transparent text-[#858C98] hover:text-[#E8EAEE] hover:bg-white/[0.05]'
                        }`}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <span
                data-testid="ticket-session-pill"
                title={
                  isLiveGthSession
                    ? 'Routing via Cboe GTH / Curb extended session (regular_curb_hours)'
                    : isQuoteAllHoursQueued
                      ? 'Routing via All-Hours index session (queued for next GTH / RTH open)'
                      : 'Routing via Regular Trading Hours (regular_hours)'
                }
                className={`h-5 px-1.5 rounded-[4px] border font-mono-num text-2xs font-bold inline-flex items-center whitespace-nowrap shrink-0 ${
                  isLiveGthSession
                    ? 'bg-[#26A69A]/14 border-[#26A69A]/35 text-[#64CFC4]'
                    : isQuoteAllHoursQueued
                      ? 'bg-[#D4A14B]/14 border-[#D4A14B]/35 text-[#E6C27D]'
                      : 'bg-white/[0.04] border-white/[0.08] text-[#858C98]'
                }`}
              >
                {isLiveGthSession
                  ? 'GTH EXT'
                  : isQuoteAllHoursQueued
                    ? 'ALL-HRS'
                    : 'RTH'}
              </span>
            </div>
          </div>

          {/* 4. Scrollable Middle Body: Hazard Banner + Interactive NBBO Rail + Price + Qty + Payoff */}
          <div className="relative flex-1 min-h-0 flex flex-col">
            <div
              ref={ticketBodyScrollRef}
              className="flex-1 min-h-0 overflow-y-auto cockpit-scroll px-3.5 py-3 space-y-3"
            >
            {/* Unmistakable STO Short Margin Hazard Banner */}
            {action === 'STO' && (
              <div className="hazard-banner-sto rounded-[6px] bg-[#3B1E1C]/60 border border-[#D1594D]/40 px-3 py-2 space-y-1 text-data">
                <div className="font-display font-bold tracking-wide text-[#EDA199] flex items-center gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-[#D1594D] shrink-0" />
                  <span>▼ SELL TO OPEN (SHORT)</span>
                </div>
                <div className="font-mono-num text-[#C6CCD5] flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <span className="whitespace-nowrap">
                    Credit{' '}
                    <strong className="text-[#E8EAEE]">
                      {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(notionalCents)}
                    </strong>
                  </span>
                  <span className="whitespace-nowrap">
                    Est. Collateral{' '}
                    <strong className="text-[#E6C27D]">
                      {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(collateralCents)}
                    </strong>
                  </span>
                </div>
              </div>
            )}

            {/* Interactive Visual Bid–Mid–Ask Price Rail */}
            <SpreadGauge
              bidSubCents={quote.bidSubCents}
              askSubCents={quote.askSubCents}
              midSubCents={liveMidSubCents}
              limitPriceSubCents={effectiveDisplayPriceSubCents}
              bidSize={quote.bidSize}
              askSize={quote.askSize}
              overnightMarkOnly={quote.overnightMarkOnly}
              overnightStaleRth={quote.overnightStaleRth}
              action={action}
              orderType={orderType}
              spreadWarningBps={policy?.spreadWarningBps ?? 500}
              interactive
              onPegBid={pegBid}
              onPegMid={pegMid}
              onPegAsk={pegAsk}
              onSelectPrice={handleSelectPriceFromRail}
            />

            {/* Compact Limit / Smart Price Control (omitted in Market mode) */}
            {orderType === 'smart_chase' && (
              <div className="px-2.5 py-1.5 rounded-[4px] bg-[#181A1E] border border-white/[0.075] space-y-1.5 text-data font-mono-num">
                {/* Full-width Best-Price headline (never truncated at 1280×800 or 1440×900!) */}
                <div className="flex items-center justify-between gap-1.5 leading-snug">
                  <div className="min-w-0">
                    {quote.overnightStaleRth ? (
                      <span className="text-[#E6C27D]">
                        Stale RTH Quote · Execution blocked (awaiting 24/5 mark)
                      </span>
                    ) : quote.overnightMarkOnly ? (
                      <span className="text-[#C6CCD5]">
                        {GTH_MARK_BADGE_LABEL} Mark · Start{' '}
                        <strong className="text-[#E8EAEE]">
                          ${formatSubCentsPlain(effectiveDisplayPriceSubCents)}
                        </strong>
                      </span>
                    ) : isTightSpread ? (
                      <span className="text-[#C6CCD5]">
                        Tight 1-tick · Instant{' '}
                        <strong className="text-[#E8EAEE]">
                          ${formatSubCentsPlain(liveTouchSubCents)}
                        </strong>
                      </span>
                    ) : (
                      <span className="text-[#9AA1AC]">
                        Start{' '}
                        <strong className="text-[#E8EAEE]">
                          ${formatSubCentsPlain(sideFavorableMidSubCents)}
                        </strong>
                        {smartImprovementPerContractDollars > 0 && (
                          <span className="ml-1 text-[#33B8AB] font-semibold">
                            (Up to {isBuySide ? '' : '+'}$
                            {formatCompactPerContractDollars(smartImprovementPerContractDollars)}/ct
                            {' vs '}
                            {isBuySide ? 'Ask' : 'Bid'})
                          </span>
                        )}
                      </span>
                    )}
                  </div>
                </div>
                {/* Second subline: Live NBBO Chase + Touch alongside pace pill & MKT fallback toggle */}
                <div className="flex flex-wrap items-center justify-between gap-x-1.5 gap-y-1 text-compact text-[#858C98]">
                  <div className="flex items-center gap-1 min-w-0">
                    <span className="truncate">
                      {quote.overnightStaleRth
                        ? 'Stale RTH · Execution paused'
                        : quote.overnightMarkOnly
                          ? 'GTH Auto-Walk · Collar-bounded'
                          : isTightSpread
                            ? 'Instant Touch · Collar'
                            : 'Live NBBO Chase'}
                    </span>
                    {!isTightSpread && !quote.overnightMarkOnly && (
                      <span className="shrink-0">
                        · →{' '}
                        <strong className="text-[#C6CCD5]">
                          ${formatSubCentsPlain(liveTouchSubCents)}
                        </strong>
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0 ml-auto">
                    <button
                      type="button"
                      aria-pressed={smartFastPace}
                      onClick={handleToggleSmartFastPace}
                      title="SMART walk speed: Auto adapts dwell to spread & latency; Fast walks more aggressively"
                      className={`h-5 px-1.5 rounded-[4px] text-compact font-semibold whitespace-nowrap transition-colors ${
                        smartFastPace
                          ? 'bg-[#E8EAEE] text-[#141517] font-bold'
                          : 'bg-[#1E2025] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930]'
                      }`}
                    >
                      {smartFastPace ? 'Pace: Fast' : 'Pace: Auto'}
                    </button>
                    <button
                      type="button"
                      disabled={!allowMarketOrders || isMktFallbackDisabledOutsideRth}
                      aria-pressed={effectiveSmartFallbackToMarket}
                      onClick={handleToggleSmartFallbackToMarket}
                      title={
                        !allowMarketOrders
                          ? 'Market orders are disabled in Risk Settings'
                          : isMktFallbackDisabledOutsideRth
                            ? 'Market fallback is disabled outside RTH (GTH / All-Hours)'
                            : 'If final SMART limit step does not fill, automatically fall back to a Market order'
                      }
                      className={`h-5 px-1.5 rounded-[4px] text-compact font-semibold whitespace-nowrap transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${
                        effectiveSmartFallbackToMarket
                          ? 'bg-[#D4A14B]/18 text-[#E6C27D] border border-[#D4A14B]/35'
                          : 'bg-[#1E2025] text-[#858C98] hover:text-[#E8EAEE] hover:bg-[#262930]'
                      }`}
                    >
                      MKT Fallback
                    </button>
                  </div>
                </div>
              </div>
            )}

            {orderType === 'limit' && (
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => stepTick(-1)}
                    aria-label="Decrease 1 tick"
                    title={`Decrease 1 valid tick ($${formatSubCentsPlain(limitTickSubCents)}) · Hotkey: -`}
                    className="h-8 w-8 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.08] text-[#C6CCD5] hover:text-[#E8EAEE] inline-flex items-center justify-center transition-colors shrink-0"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>

                  <div className="relative flex-1">
                    <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#686F7B] font-mono-num text-xs">
                      $
                    </span>
                    <input
                      ref={priceInputRef}
                      type="text"
                      inputMode="decimal"
                      value={priceInputText}
                      onFocus={() => {
                        cancelPriceOnBlurRef.current = false;
                        setIsEditingPrice(true);
                      }}
                      onChange={(e) => {
                        priceInputTextRef.current = e.target.value;
                        setPriceInputText(e.target.value);
                      }}
                      onBlur={(e) => {
                        if (cancelPriceOnBlurRef.current) {
                          cancelPriceOnBlurRef.current = false;
                          setIsEditingPrice(false);
                          const reset = formatSubCentsPlain(limitPriceSubCents);
                          priceInputTextRef.current = reset;
                          setPriceInputText(reset);
                          return;
                        }
                        flushManualPrice(e.currentTarget.value);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          e.preventDefault();
                          cancelPriceOnBlurRef.current = true;
                          setIsEditingPrice(false);
                          const reset = formatSubCentsPlain(limitPriceSubCents);
                          priceInputTextRef.current = reset;
                          setPriceInputText(reset);
                          e.currentTarget.blur();
                          return;
                        }
                        if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
                          flushManualPrice(e.currentTarget.value);
                          e.currentTarget.blur();
                        }
                      }}
                      aria-label="Pinned limit price"
                      className="w-full h-8 pl-6 pr-2.5 rounded-[4px] bg-[#181A1E] border border-white/[0.11] focus:border-[#26A69A]/55 font-mono-num text-sm font-bold text-[#E8EAEE] text-center focus:outline-none"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => stepTick(1)}
                    aria-label="Increase 1 tick"
                    title={`Increase 1 valid tick ($${formatSubCentsPlain(limitTickSubCents)}) · Hotkey: =`}
                    className="h-8 w-8 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.08] text-[#C6CCD5] hover:text-[#E8EAEE] inline-flex items-center justify-center transition-colors shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                  </button>
                </div>

                {/* 1-Click Quick Limit Price Pills (-5t / Bid / Mid / Ask / +5t) */}
                <div
                  role="group"
                  aria-label="Quick limit price presets"
                  data-testid="quick-limit-price-pills"
                  className="grid grid-cols-5 gap-1"
                >
                  <button
                    type="button"
                    onClick={() => stepTick(-5)}
                    disabled={effectiveDisplayPriceSubCents <= 0}
                    title="Decrease limit price by 5 ticks"
                    className="h-5 rounded-[3px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.07] font-mono-num text-2xs font-semibold text-[#9AA1AC] hover:text-[#E8EAEE] transition-colors disabled:opacity-35"
                  >
                    -5t
                  </button>
                  <button
                    type="button"
                    onClick={pegBid}
                    disabled={safeBidSubCents <= 0}
                    title="Peg limit to Bid (Hotkey: B)"
                    className={`h-5 rounded-[3px] border font-mono-num text-2xs font-semibold transition-colors disabled:opacity-35 ${
                      safeBidSubCents > 0 && limitPriceSubCents === safeBidSubCents
                        ? 'bg-[#26A69A]/18 border-[#26A69A]/45 text-[#64CFC4]'
                        : 'bg-[#1E2025] hover:bg-[#262930] border-white/[0.07] text-[#33B8AB]'
                    }`}
                  >
                    Bid
                  </button>
                  <button
                    type="button"
                    onClick={pegMid}
                    disabled={liveMidSubCents <= 0}
                    title="Peg limit to Mid (Hotkey: M)"
                    className={`h-5 rounded-[3px] border font-mono-num text-2xs font-semibold transition-colors disabled:opacity-35 ${
                      liveMidSubCents > 0 && limitPriceSubCents === liveMidSubCents
                        ? 'bg-[#E8EAEE] border-[#E8EAEE] text-[#141517] font-bold'
                        : 'bg-[#1E2025] hover:bg-[#262930] border-white/[0.07] text-[#C6CCD5] hover:text-[#E8EAEE]'
                    }`}
                  >
                    Mid
                  </button>
                  <button
                    type="button"
                    onClick={pegAsk}
                    disabled={safeAskSubCents <= 0}
                    title="Peg limit to Ask (Hotkey: A)"
                    className={`h-5 rounded-[3px] border font-mono-num text-2xs font-semibold transition-colors disabled:opacity-35 ${
                      safeAskSubCents > 0 && limitPriceSubCents === safeAskSubCents
                        ? 'bg-[#D1594D]/18 border-[#D1594D]/45 text-[#EDA199]'
                        : 'bg-[#1E2025] hover:bg-[#262930] border-white/[0.07] text-[#DE6E62]'
                    }`}
                  >
                    Ask
                  </button>
                  <button
                    type="button"
                    onClick={() => stepTick(5)}
                    disabled={effectiveDisplayPriceSubCents <= 0}
                    title="Increase limit price by 5 ticks"
                    className="h-5 rounded-[3px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.07] font-mono-num text-2xs font-semibold text-[#9AA1AC] hover:text-[#E8EAEE] transition-colors disabled:opacity-35"
                  >
                    +5t
                  </button>
                </div>

                <div className="flex items-center justify-between font-mono-num text-compact">
                  <span className="text-[#686F7B]">
                    Tick ${formatSubCentsPlain(limitTickSubCents)}
                  </span>
                  {driftSubCents !== 0 && (
                    <span
                      className={
                        Math.abs(driftSubCents) >= 500 ? 'text-[#E6C27D]' : 'text-[#686F7B]'
                      }
                    >
                      {driftSubCents > 0 ? '+' : '-'}$
                      {(Math.abs(driftSubCents) / SUBCENTS_PER_DOLLAR).toFixed(2)} vs mid
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Tactile Quantity Block */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2 text-data">
                <span className="uppercase tracking-wider text-[#858C98] font-semibold text-compact">
                  Contracts
                </span>
                <div className="flex items-center gap-1.5 font-mono-num text-data">
                  <span className="text-[#9AA1AC]">
                    {action === 'STO' || action === 'STC' ? 'Est. Credit' : 'Est. Cost'}{' '}
                    <strong className="text-[#E8EAEE]">
                      {privacyMode ? PRIVACY_MASK_AMOUNT : formatCentsDisplay(notionalCents)}
                    </strong>
                  </span>
                  {pctOfOptBp > 0 && (
                    <span
                      data-testid="quickticket-bp-pct"
                      className={`px-1 py-px rounded-[4px] text-compact font-semibold ${
                        pctOfOptBp > (policy?.maxPctOfOptionsBp ?? 50)
                          ? 'bg-[#D1594D]/16 text-[#EDA199]'
                          : 'bg-white/[0.06] text-[#9AA1AC]'
                      }`}
                    >
                      {privacyMode ? `${PRIVACY_MASK_QTY}% BP` : `${pctOfOptBp.toFixed(1)}% BP`}
                    </span>
                  )}
                </div>
              </div>

              {/* Qty Stepper + Max Pill */}
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => adjustQty(-1)}
                  aria-label="Decrease quantity"
                  className="h-7 w-7 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.08] text-[#C6CCD5] hover:text-[#E8EAEE] inline-flex items-center justify-center transition-colors shrink-0"
                >
                  <Minus className="w-3 h-3" />
                </button>
                <input
                  ref={qtyInputRef}
                  type="text"
                  inputMode="numeric"
                  value={privacyMode && !isEditingQty ? PRIVACY_MASK_QTY : qtyInputText}
                  onFocus={() => {
                    cancelQtyOnBlurRef.current = false;
                    qtyBeforeEditRef.current = quantity;
                    setIsEditingQty(true);
                  }}
                  onChange={(e) => {
                    const digits = e.target.value.replace(/[^0-9]/g, '');
                    qtyInputTextRef.current = digits;
                    setQtyInputText(digits);
                    if (digits.length > 0) {
                      const raw = Math.trunc(Number(digits));
                      if (raw >= 1) {
                        const cap = isCloseAction ? Math.max(1, availableCloseQty) : 500;
                        onChangeQuantity(Math.min(cap, raw));
                      }
                    }
                  }}
                  onBlur={(e) => {
                    if (cancelQtyOnBlurRef.current) {
                      cancelQtyOnBlurRef.current = false;
                      setIsEditingQty(false);
                      const reset = String(qtyBeforeEditRef.current);
                      qtyInputTextRef.current = reset;
                      onChangeQuantity(qtyBeforeEditRef.current);
                      setQtyInputText(reset);
                      return;
                    }
                    flushManualQty(e.currentTarget.value);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelQtyOnBlurRef.current = true;
                      setIsEditingQty(false);
                      const reset = String(qtyBeforeEditRef.current);
                      qtyInputTextRef.current = reset;
                      onChangeQuantity(qtyBeforeEditRef.current);
                      setQtyInputText(reset);
                      e.currentTarget.blur();
                      return;
                    }
                    if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
                      flushManualQty(e.currentTarget.value);
                      e.currentTarget.blur();
                    }
                  }}
                  aria-label="Contract quantity"
                  className="flex-1 min-w-0 h-7 px-2 rounded-[4px] bg-[#181A1E] border border-white/[0.1] focus:border-[#26A69A]/50 font-mono-num text-xs font-bold text-[#E8EAEE] text-center focus:outline-none"
                />
                <button
                  type="button"
                  onClick={() => adjustQty(1)}
                  aria-label="Increase quantity"
                  className="h-7 w-7 rounded-[4px] bg-[#1E2025] hover:bg-[#262930] border border-white/[0.08] text-[#C6CCD5] hover:text-[#E8EAEE] inline-flex items-center justify-center transition-colors shrink-0"
                >
                  <Plus className="w-3 h-3" />
                </button>
                {!isCloseAction && (
                  <button
                    type="button"
                    onClick={() => onChangeQuantity(maxOpenContracts)}
                    title="Maximum contracts fitting inside effective order cap & options buying power"
                    className={`h-7 px-2 rounded-[4px] font-mono-num text-compact transition-colors shrink-0 ${
                      quantity === maxOpenContracts
                        ? 'bg-[#E8EAEE] text-[#141517] font-bold'
                        : 'bg-[#1E2025] border border-white/[0.08] text-[#E6C27D] hover:bg-[#262930] font-semibold'
                    }`}
                  >
                    Max {privacyMode ? PRIVACY_MASK_QTY : maxOpenContracts}
                  </button>
                )}
              </div>

              {/* Bold Monochrome Quantity Presets (deduplicated by computed qty in Close mode) */}
              {isCloseAction ? (
                availableCloseQty <= 0 ? (
                  <div className="h-6 rounded-[4px] bg-[#1E2025]/60 border border-white/[0.05] px-2 flex items-center justify-center font-mono-num text-compact text-[#7D8492]">
                    0 contracts available to close
                  </div>
                ) : (
                (() => {
                  const allVal = Math.max(1, availableCloseQty);
                  const allLabel = `All ${privacyMode ? PRIVACY_MASK_QTY : availableCloseQty}`;
                  const closeChips: Array<{ key: string; label: string; val: number }> = [];
                  if (availableCloseQty <= 1) {
                    closeChips.push({ key: 'all', label: allLabel, val: allVal });
                  } else {
                    const seenVals = new Set<number>();
                    const candidates = [
                      { key: '1', label: '1', val: 1 },
                      { key: '25', label: '25%', val: Math.floor(availableCloseQty * 0.25) },
                      { key: '50', label: '50%', val: Math.floor(availableCloseQty * 0.5) },
                    ];
                    for (const c of candidates) {
                      if (c.val >= 1 && c.val < allVal && !seenVals.has(c.val)) {
                        seenVals.add(c.val);
                        closeChips.push(c);
                      }
                    }
                    closeChips.push({ key: 'all', label: allLabel, val: allVal });
                  }
                  return (
                    <div
                      className="grid gap-1"
                      style={{
                        gridTemplateColumns: `repeat(${closeChips.length}, minmax(0, 1fr))`,
                      }}
                    >
                      {closeChips.map((chip) => (
                        <button
                          key={chip.key}
                          type="button"
                          onClick={() => onChangeQuantity(chip.val)}
                          className={`h-6 rounded-[4px] font-mono-num text-compact transition-colors ${
                            quantity === chip.val
                              ? 'bg-[#E8EAEE] text-[#141517] font-bold'
                              : 'bg-[#1E2025] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930] font-medium'
                          }`}
                        >
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  );
                })()
                )
              ) : (
                <div className="grid grid-cols-5 gap-1">
                  {[1, 2, 5, 10, 25].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => onChangeQuantity(n)}
                      className={`h-6 rounded-[4px] font-mono-num text-compact transition-colors ${
                        quantity === n
                          ? 'bg-[#E8EAEE] text-[#141517] font-bold'
                          : 'bg-[#1E2025] text-[#9AA1AC] hover:text-[#E8EAEE] hover:bg-[#262930] font-medium'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Collapsible Live Payoff & 5×5 Heatmap Section */}
            <div className="rounded-[6px] bg-[#111214] border border-white/[0.075] overflow-hidden">
              <button
                type="button"
                data-testid="payoff-collapse-btn"
                aria-expanded={payoffExpanded}
                onClick={() => setPayoffExpanded((v) => !v)}
                className="w-full px-3 py-2 flex items-center justify-between gap-2 text-compact hover:bg-white/[0.025] transition-colors"
              >
                <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 min-w-0 font-mono-num text-left">
                  {closePnlPreview ? (
                    <>
                      <span className="font-sans uppercase tracking-wider text-[#9AA1AC] font-semibold text-compact shrink-0">
                        Close P&amp;L
                      </span>
                      <span className="text-white/20">·</span>
                      <span
                        className={`font-semibold shrink-0 ${
                          closePnlPreview.pnlDollars > 0
                            ? 'text-[#33B8AB]'
                            : closePnlPreview.pnlDollars < 0
                              ? 'text-[#DE6E62]'
                              : 'text-[#C6CCD5]'
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : `${closePnlPreview.pnlDollars >= 0 ? '+' : '-'}$${Math.abs(closePnlPreview.pnlDollars).toFixed(2)}`}{' '}
                        ({closePnlPreview.pnlPct >= 0 ? '+' : ''}
                        {closePnlPreview.pnlPct.toFixed(1)}%)
                      </span>
                      <span className="text-white/20">·</span>
                      <span className="text-[#9AA1AC] whitespace-nowrap">
                        Avg{' '}
                        <strong className="text-[#E8EAEE]">
                          ${formatSubCentsPlain(closePnlPreview.avgSubCents)}
                        </strong>
                      </span>
                    </>
                  ) : (
                    <>
                      <span className="font-sans uppercase tracking-wider text-[#9AA1AC] font-semibold text-compact">
                        Payoff
                      </span>
                      {payoffSummary?.popPct != null && (
                        <>
                          <span className="text-white/20">·</span>
                          <span
                            title="Estimated Probability of Profit at expiration"
                            className={`font-semibold shrink-0 ${
                              payoffSummary.popPct >= 50
                                ? 'text-[#33B8AB]'
                                : payoffSummary.popPct >= 35
                                  ? 'text-[#C6CCD5]'
                                  : 'text-[#DE6E62]'
                            }`}
                          >
                            POP {payoffSummary.popPct}%
                          </span>
                        </>
                      )}
                      {payoffSummary && (
                        <>
                          <span className="text-white/20">·</span>
                          <span
                            title="Underlying breakeven price at expiration"
                            className="text-[#9AA1AC] whitespace-nowrap"
                          >
                            Breakeven{' '}
                            <strong className="text-[#E8EAEE]">
                              ${payoffSummary.breakeven.toFixed(2)}
                            </strong>
                          </span>
                        </>
                      )}
                    </>
                  )}
                </div>
                {payoffExpanded ? (
                  <ChevronUp className="w-3.5 h-3.5 text-[#858C98] shrink-0" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-[#858C98] shrink-0" />
                )}
              </button>

              {payoffExpanded && (
                <div className="border-t border-white/[0.06] [&>div]:border-0 [&>div]:rounded-none">
                  {closePnlPreview && (
                    <div
                      data-testid="close-pnl-preview"
                      className="px-3 py-1.5 bg-[#181A1E] border-b border-white/[0.06] flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5 text-compact font-mono-num"
                    >
                      <span className="text-[#9AA1AC] flex flex-wrap items-center gap-x-1">
                        <span className="whitespace-nowrap">
                          Est. Realized ({privacyMode ? PRIVACY_MASK_QTY : closePnlPreview.closeQty}×)
                        </span>
                        <span className="text-white/20">·</span>
                        <span className="whitespace-nowrap">
                          Avg ${formatSubCentsPlain(closePnlPreview.avgSubCents)} → $
                          {formatSubCentsPlain(closePnlPreview.exitSubCents)}
                        </span>
                      </span>
                      <span
                        className={`font-bold shrink-0 ${
                          closePnlPreview.pnlDollars > 0
                            ? 'text-[#33B8AB]'
                            : closePnlPreview.pnlDollars < 0
                              ? 'text-[#DE6E62]'
                              : 'text-[#C6CCD5]'
                        }`}
                      >
                        {privacyMode
                          ? PRIVACY_MASK_AMOUNT
                          : `${closePnlPreview.pnlDollars >= 0 ? '+' : '-'}$${Math.abs(closePnlPreview.pnlDollars).toFixed(2)}`}{' '}
                        ({closePnlPreview.pnlPct >= 0 ? '+' : ''}
                        {closePnlPreview.pnlPct.toFixed(1)}%)
                      </span>
                    </div>
                  )}
                  <PayoffChart
                    optionType={quote.optionType}
                    action={action}
                    strikeSubCents={quote.strikeSubCents}
                    limitPriceSubCents={effectiveDisplayPriceSubCents}
                    underlyingPriceSubCents={underlyingPriceSubCents}
                    quantity={quantity}
                    compactMetrics
                    multiplier={quote.multiplier}
                    iv={quote.impliedVolatility}
                    delta={quote.delta}
                    dte={dte}
                  />
                </div>
              )}
            </div>

            {/* On-Demand Robinhood Level 2 Underlying Order Book Drawer (Zero Background Polling!) */}
            <div className="rounded-[6px] bg-[#111214] border border-white/[0.075] overflow-hidden">
              <button
                type="button"
                data-testid="l2-collapse-btn"
                aria-expanded={l2Expanded}
                onClick={() => setL2Expanded((v) => !v)}
                className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-compact hover:bg-white/[0.025] transition-colors"
              >
                <span className="inline-flex items-center gap-1.5 font-sans uppercase tracking-wider text-[#9AA1AC] font-semibold text-compact">
                  <Layers className="w-3 h-3 text-[#858C98]" />
                  <span>{quote.symbol} Level 2 Book</span>
                </span>
                {l2Expanded ? (
                  <ChevronUp className="w-3.5 h-3.5 text-[#858C98] shrink-0" />
                ) : (
                  <ChevronDown className="w-3.5 h-3.5 text-[#858C98] shrink-0" />
                )}
              </button>

              {l2Expanded && (
                <div className="border-t border-white/[0.06] px-2.5 py-2 font-mono-num text-compact">
                  {l2Loading && !l2Book ? (
                    <div className="text-center py-2 text-[#858C98]">Loading Level 2 book…</div>
                  ) : !l2Book || (l2Book.bids.length === 0 && l2Book.asks.length === 0) ? (
                    <div className="text-center py-2 text-[#858C98]">No Level 2 depth available</div>
                  ) : (
                    (() => {
                      const bids = l2Book.bids.slice(0, 5);
                      const asks = l2Book.asks.slice(0, 5);
                      const maxQty = Math.max(
                        1,
                        ...bids.map((b) => b.quantity),
                        ...asks.map((a) => a.quantity),
                      );
                      const rows = Math.max(bids.length, asks.length);
                      return (
                        <div className="space-y-0.5">
                          <div className="grid grid-cols-2 gap-2 text-2xs uppercase text-[#858C98] pb-0.5">
                            <div className="flex justify-between">
                              <span>Bid Size</span>
                              <span>Bid</span>
                            </div>
                            <div className="flex justify-between">
                              <span>Ask</span>
                              <span>Ask Size</span>
                            </div>
                          </div>
                          {Array.from({ length: rows }).map((_, i) => {
                            const b = bids[i];
                            const a = asks[i];
                            return (
                              <div key={i} className="grid grid-cols-2 gap-2">
                                <div className="relative flex justify-between px-1 py-px rounded-[3px] overflow-hidden">
                                  {b && (
                                    <span
                                      aria-hidden="true"
                                      style={{
                                        width: `${Math.min(100, (b.quantity / maxQty) * 100)}%`,
                                        backgroundColor: 'rgba(38, 166, 154, 0.22)',
                                      }}
                                      className="pointer-events-none absolute inset-y-0 right-0"
                                    />
                                  )}
                                  <span className="relative text-[#9AA1AC]">
                                    {b ? formatIntEnUs(b.quantity) : '—'}
                                  </span>
                                  <span className="relative text-[#33B8AB] font-semibold">
                                    {b ? `$${formatSubCentsPlain(b.priceSubCents)}` : '—'}
                                  </span>
                                </div>
                                <div className="relative flex justify-between px-1 py-px rounded-[3px] overflow-hidden">
                                  {a && (
                                    <span
                                      aria-hidden="true"
                                      style={{
                                        width: `${Math.min(100, (a.quantity / maxQty) * 100)}%`,
                                        backgroundColor: 'rgba(209, 89, 77, 0.22)',
                                      }}
                                      className="pointer-events-none absolute inset-y-0 left-0"
                                    />
                                  )}
                                  <span className="relative text-[#DE6E62] font-semibold">
                                    {a ? `$${formatSubCentsPlain(a.priceSubCents)}` : '—'}
                                  </span>
                                  <span className="relative text-[#9AA1AC]">
                                    {a ? formatIntEnUs(a.quantity) : '—'}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      );
                    })()
                  )}
                </div>
              )}
            </div>
            </div>
            {hasScrollBelow && (
              <div
                aria-hidden="true"
                data-testid="ticket-scroll-fade"
                className="pointer-events-none absolute inset-x-0 bottom-0 h-8 bg-gradient-to-t from-[var(--bg-panel)] to-transparent z-10"
              />
            )}
          </div>

          {/* Active Working Order Inline Strip for Selected Contract */}
          {contractWorkingOrders.length > 0 && (
            <div
              data-testid="ticket-working-orders-strip"
              className="shrink-0 px-3 py-1.5 border-t border-[#D4A14B]/30 bg-[#1B1813] space-y-1"
            >
              {contractWorkingOrders.slice(0, 2).map((wo) => {
                const leg = wo.legs[0];
                const woSide = leg?.side ?? 'buy';
                const woAction =
                  woSide === 'buy'
                    ? leg?.positionEffect === 'close'
                      ? 'BTC'
                      : 'BTO'
                    : leg?.positionEffect === 'open'
                      ? 'STO'
                      : 'STC';
                const walkMidSub = computeSideFavorableMidSubCents(
                  woSide,
                  quote.bidSubCents,
                  quote.askSubCents,
                  quote.minTicks,
                  quote.markSubCents,
                );
                const woStateLower = wo.state.toLowerCase();
                const isWoCancelling =
                  woStateLower === 'pending_cancel' ||
                  woStateLower === 'pending_cancelled' ||
                  woStateLower === 'pending_canceled' ||
                  woStateLower === 'cancelling' ||
                  woStateLower === 'canceling';
                const canWalkMid =
                  Boolean(onWalkOrder) &&
                  isLiveMode &&
                  isAccountTradable &&
                  !isFrozenQuotes &&
                  !quote.overnightStaleRth &&
                  !isWoCancelling &&
                  !hasContractLock &&
                  walkMidSub > 0 &&
                  walkMidSub !== wo.limitPriceSubCents;
                return (
                  <div
                    key={wo.brokerOrderId}
                    className="flex items-center justify-between gap-1.5 font-mono-num text-compact"
                  >
                    <div className="flex items-center gap-1 min-w-0 truncate">
                      <span className="text-[#D4A14B] font-semibold shrink-0">Working:</span>
                      <span
                        className={`font-bold shrink-0 ${
                          woSide === 'buy' ? 'text-[#33B8AB]' : 'text-[#EDA199]'
                        }`}
                      >
                        {woAction}
                      </span>
                      <span className="text-[#E8EAEE] font-semibold shrink-0">
                        {privacyMode ? PRIVACY_MASK_QTY : `${wo.remainingQuantity}×`}
                      </span>
                      <span className="text-[#9AA1AC] truncate">
                        @ ${formatSubCentsPlain(wo.limitPriceSubCents)}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {onWalkOrder && (
                        <HoldConfirmButton
                          mode={safetyMode}
                          tone="amber"
                          size="xs"
                          holdDurationMs={160}
                          requireHoldEvenWhenOneClick={false}
                          disabled={!canWalkMid}
                          onExecute={() => onWalkOrder(wo, walkMidSub)}
                          idleTitle={
                            walkMidSub > 0
                              ? `Walk order to Mid ($${formatSubCentsPlain(walkMidSub)})`
                              : 'No live Mid quote to walk to'
                          }
                          confirmLabel={`$${formatSubCentsPlain(walkMidSub)}`}
                          executingLabel="…"
                          label="Mid"
                          className="!h-5 !px-1.5 !text-2xs font-mono-num"
                        />
                      )}
                      {onCancelOrder && (
                        <button
                          type="button"
                          disabled={!isAccountTradable || isWoCancelling}
                          onClick={() => void onCancelOrder(wo.brokerOrderId)}
                          aria-label={`Cancel working ${woAction} order`}
                          title={isWoCancelling ? 'Cancel pending…' : 'Cancel working order'}
                          className="h-5 w-5 rounded-[3px] bg-[#D1594D]/16 hover:bg-[#D1594D]/30 border border-[#D1594D]/35 text-[#EDA199] inline-flex items-center justify-center transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
              {contractWorkingOrders.length > 2 && (
                <div className="font-mono-num text-2xs text-[#9AA1AC]">
                  +{contractWorkingOrders.length - 2} more working order
                  {contractWorkingOrders.length - 2 === 1 ? '' : 's'}
                </div>
              )}
            </div>
          )}

          {/* 5. Pinned Bottom Execution Footer: Single Compact Gate Row + Hero Submit Bar */}
          <div className="shrink-0 px-3 py-2.5 border-t border-white/[0.075] bg-[#181A1E] space-y-2">
            {/* Compact Single Inline Gate / Status Row (ONLY when needed!) */}
            {activeFooterGate === 'readonly' && (
              <div className="px-2.5 py-1.5 rounded-[4px] bg-[#141517] border border-white/[0.09] flex items-center justify-between gap-2 text-data">
                <div className="flex items-center gap-1.5 min-w-0 text-[#C6CCD5]">
                  <ShieldAlert className="w-3.5 h-3.5 text-[#9AA1AC] shrink-0" />
                  <span className="truncate">
                    {isAccountTradable
                      ? 'READ-ONLY mode active'
                      : 'Primary account is read-only — switch to Agentic'}
                  </span>
                </div>
                {isAccountTradable && (
                  <button
                    type="button"
                    onClick={handleInlineEnableLive}
                    className={`h-6 px-2.5 rounded-[4px] font-mono-num text-compact font-bold inline-flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors ${
                      confirmEnableLive
                        ? 'bg-[#D4A14B] text-[#141517] hover:bg-[#DFB162]'
                        : 'bg-[#1E7E74] text-[#F0FAF9] border border-[#26A69A]/50 hover:bg-[#249186]'
                    }`}
                  >
                    <Zap className="w-3 h-3" />
                    <span>{confirmEnableLive ? 'Confirm LIVE' : 'Enable LIVE'}</span>
                  </button>
                )}
              </div>
            )}

            {activeFooterGate === 'wideSpreadWarn' && (
              <div
                role="status"
                className="flex items-center gap-2 px-2.5 py-1.5 rounded-[4px] bg-[#D4A14B]/10 border border-[#D4A14B]/35 text-data text-[#E6C27D]"
              >
                <AlertTriangle className="w-3.5 h-3.5 text-[#D4A14B] shrink-0" />
                <span className="leading-snug">
                  <strong className="text-[#E6C27D]">
                    {quote?.overnightMarkOnly
                      ? 'GTH Overnight (NBBO paused):'
                      : `Wide Spread (${(spreadBps / 100).toFixed(1)}%):`}
                  </strong>{' '}
                  {orderType === 'market'
                    ? 'Market order may slip on wide spread.'
                    : `Check limit price ($${formatSubCentsPlain(effectiveDisplayPriceSubCents)}).`}
                </span>
              </div>
            )}

            {activeFooterGate === 'block' && blockReason && (
              <div className="px-2.5 py-1.5 rounded-[4px] bg-[#D1594D]/12 border border-[#D1594D]/35 text-data text-[#EDA199] flex items-start gap-1.5">
                <ShieldAlert className="w-3.5 h-3.5 text-[#D1594D] shrink-0 mt-0.5" />
                <span className="leading-snug">{blockReason}</span>
              </div>
            )}

            {activeFooterGate !== 'block' &&
              (isQuoteExtendedOrAllHours ||
                preview?.checks.some((c) => c.code === 'PRE_MARKET_QUEUED')) && (
                <div className="px-2.5 py-1.5 rounded-[4px] bg-[#D4A14B]/10 border border-[#D4A14B]/35 text-data text-[#E6C27D] flex items-start gap-1.5">
                  <Clock className="w-3.5 h-3.5 text-[#D4A14B] shrink-0 mt-0.5" />
                  <span className="leading-snug">
                    {isLiveGthSession
                      ? 'Cboe GTH/Curb Live · Limit & SMART active (Market orders off)'
                      : 'All-Hours Index Routing · Limit & SMART queued for GTH/RTH (Market off)'}
                  </span>
                </div>
              )}

            {/* Hero Full-Width Execution Bar: Primary CTA + Compact ⚡ MKT Override */}
            {(() => {
              const qtyDisplay = privacyMode ? PRIVACY_MASK_QTY : String(quantity);
              return (
            <div className="h-10 flex items-center gap-1.5" onMouseEnter={handleHoverWarmQuote}>
              <HoldConfirmButton
                key={`primary:${activeAccountNumber}:${qOptionId}:${action}:${orderType}:${quantity}:${pinnedLimitForKey}:${effectiveTimeInForce}:${effectiveMarketHours}`}
                mode={safetyMode}
                tone={ACTION_TONES[action]}
                size="lg"
                requireHoldEvenWhenOneClick={
                  action === 'STO' || (orderType === 'market' && !isCloseAction)
                }
                holdDurationMs={
                  action === 'STO' || (orderType === 'market' && !isCloseAction) ? 220 : 160
                }
                disabled={primaryDisabled}
                disabledTitle={blockReason ?? undefined}
                liveShimmer={false}
                isLiveAccent={isLiveMode}
                executingLabel="Routing…"
                className={`flex-1 !shrink min-w-0 !h-10 !px-2 !rounded-[6px] font-display font-bold !tracking-tight !text-data !shadow-none ${
                  isLiveMode && !primaryDisabled
                    ? isBuySide
                      ? '!bg-[#1E7E74] hover:!bg-[#249186] !border-[#26A69A]/55 !text-[#F0FAF9]'
                      : '!bg-[#9A3D34] hover:!bg-[#AD453B] !border-[#D1594D]/55 !text-[#FAF0EF]'
                    : ''
                }`}
                dataTestId="ticket-submit-btn"
                label={
                  submitting ? (
                    <span className="truncate">Routing…</span>
                  ) : isTransientContractLockBlock ? (
                    <span className="truncate">Working…</span>
                  ) : kbdConfirmWaiting ? (
                    <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                      <CheckCircle2 className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        ⌘↵ Confirm {action} {qtyDisplay}× {quote.symbol}
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 min-w-0 max-w-full">
                      {(safetyMode !== 'SAFE' || orderType !== 'limit') && (
                        <Zap className="w-3 h-3 shrink-0" />
                      )}
                      <span className="truncate tabular-nums">
                        {orderType === 'market'
                          ? 'MKT '
                          : orderType === 'smart_chase'
                            ? 'SMART '
                            : ''}
                        {actionMeta.verb.toUpperCase()} {qtyDisplay}× {quote.symbol}{' '}
                        {orderType === 'market'
                          ? `~$${formatSubCentsPlain(liveTouchSubCents)}`
                          : orderType === 'smart_chase'
                            ? `$${formatSubCentsPlain(smartStartSubCents)}`
                            : `@ $${formatSubCentsPlain(limitPriceSubCents)}`}
                      </span>
                    </span>
                  )
                }
                confirmLabel={`CONFIRM ${action} ${qtyDisplay}× ${quote.symbol}`}
                onWarmStart={handleIntentWarmQuote}
                onExecute={() => handleExecute()}
              />

              {/* Compact Secondary Override Capsule (⚡ MKT or ⚡ SMART) — fixed width prevents horizontal layout shift on SAFE confirm */}
              {orderType !== 'market' ? (
                <HoldConfirmButton
                  key={`secondary-mkt:${activeAccountNumber}:${qOptionId}:${action}:${orderType}:${quantity}:${effectiveTimeInForce}:${effectiveMarketHours}`}
                  mode={safetyMode}
                  tone="slate"
                  size="lg"
                  requireHoldEvenWhenOneClick={!isCloseAction}
                  holdDurationMs={220}
                  disabled={secondaryDisabled}
                  disabledTitle={secondaryBlockReason ?? undefined}
                  idleTitle={`Override with an immediate Market ${actionMeta.verb.toLowerCase()} order for ${qtyDisplay}× ${quote.symbol}`}
                  executingLabel="MKT…"
                  dataTestId="ticket-mkt-btn"
                  className="w-[70px] shrink-0 !h-10 !px-1.5 !rounded-[6px] font-mono-num font-bold !text-data"
                  label={
                    <span className="inline-flex items-center gap-1">
                      <Zap
                        className={`w-3 h-3 shrink-0 ${
                          secondaryDisabled ? 'text-[#686F7B]' : 'text-[#D4A14B]'
                        }`}
                      />
                      <span>MKT</span>
                    </span>
                  }
                  confirmLabel="MKT"
                  onWarmStart={handleIntentWarmQuote}
                  onExecute={handleExecuteSecondary}
                />
              ) : (
                <HoldConfirmButton
                  key={`secondary-smart:${activeAccountNumber}:${qOptionId}:${action}:${orderType}:${quantity}:${effectiveTimeInForce}:${effectiveMarketHours}`}
                  mode={safetyMode}
                  tone="slate"
                  size="lg"
                  requireHoldEvenWhenOneClick={action === 'STO'}
                  holdDurationMs={action === 'STO' ? 220 : 160}
                  disabled={secondaryDisabled}
                  disabledTitle={secondaryBlockReason ?? undefined}
                  idleTitle={`Override with a SMART Auto-Walk ${actionMeta.verb.toLowerCase()} order for ${qtyDisplay}× ${quote.symbol}`}
                  executingLabel="SMART…"
                  dataTestId="ticket-mkt-btn"
                  className="w-[84px] shrink-0 !h-10 !px-1.5 !rounded-[6px] font-mono-num font-bold !text-data"
                  label={
                    <span className="inline-flex items-center gap-1">
                      <Zap
                        className={`w-3 h-3 shrink-0 ${
                          secondaryDisabled ? 'text-[#686F7B]' : 'text-[#D4A14B]'
                        }`}
                      />
                      <span>SMART</span>
                    </span>
                  }
                  confirmLabel="SMART"
                  onWarmStart={handleIntentWarmQuote}
                  onExecute={handleExecuteSecondary}
                />
              )}
            </div>
              );
            })()}
          </div>
        </section>
      );
    },
  ),
  (prev, next) => {
    for (const k of Object.keys(prev) as Array<keyof QuickTicketProps>) {
      if (k === 'snapshot') continue;
      if (!Object.is(prev[k], next[k])) return false;
    }
    for (const k of Object.keys(next) as Array<keyof QuickTicketProps>) {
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
      ps.dailyOpenNotionalUsedCents === ns.dailyOpenNotionalUsedCents &&
      ps.effectiveCaps === ns.effectiveCaps &&
      ps.isSimServer === ns.isSimServer &&
      ps.localOrders === ns.localOrders &&
      ps.marketSession === ns.marketSession &&
      ps.marketSessionLabel === ns.marketSessionLabel &&
      ps.optionWatchlistIds === ns.optionWatchlistIds &&
      ps.policy === ns.policy &&
      ps.portfolio === ns.portfolio &&
      ps.transportState === ns.transportState &&
      Math.floor((ps.serverNowMs ?? 0) / 60_000) === Math.floor((ns.serverNowMs ?? 0) / 60_000)
    );
  },
);
QuickTicket.displayName = 'QuickTicket';
